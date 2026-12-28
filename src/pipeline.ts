// The per-session pipeline — a faithful port of the Pipeline dataclass in
// server.py. Same data flow:
//
//   onAudio ── audioQueue ──► asrWorker ── sentenceQueue ──► translatorWorker
//                                │                               │
//                                └── transcript / translation events ──► client WS
//
// plus idleFlushLoop (0.5s tick). The landmines called out in AGENTS.md are
// preserved verbatim: the leading-space lstrip in onTranscriptChunk, the length
// cut that always consumes (nextSentence), the qwen `--skip-silence` / `--past-text yes` flags
// (and no --repeat-penalty), the silent->speech pre-buffer replay, the Gemini
// transcribe-live VAD-off + positional interim consumption, the 6-char
// hold-back in PairedStreamParser (in prompts.ts), and the atomic-swap `ok`
// flag on translation_done.

import { appendFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { once } from "node:events";
import { statSync } from "node:fs";
import type { Writable } from "node:stream";
import { WebSocket } from "ws";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { GoogleGenAI, Modality, ThinkingLevel, type LiveServerMessage, type Session } from "@google/genai";

import {
  AUDIO_GATE_HANG_CHUNKS,
  AUDIO_GATE_LEVEL_HALF_SEC,
  AUDIO_GATE_LEVEL_SHARE,
  AUDIO_GATE_MIN_PEAK,
  AUDIO_GATE_PEAK,
  AUDIO_PREBUFFER_CHUNKS,
  DASHSCOPE_VAD_THRESHOLD,
  GEMINI_INTERIM_FLUSH_SEC,
  GEMINI_INTERIM_HOLDBACK_CHARS,
  HISTORY_PAIRS,
  LIVE_TR_DRAIN_SEC,
  LIVE_TR_QUIET_PEAK,
  LIVE_TR_ROTATE_FORCE_SEC,
  LIVE_TR_WINDOW_SEC,
  LIVE_TR_SENTENCE_MAX_CHARS,
  PARTIAL_HARD_FLOOR_SEC,
  PARTIAL_MIN_NEW_BYTES,
  PARTIAL_SETTLE_SEC,
  TRACE_FILE,
  QWEN_BIN,
  SENTENCE_IDLE_FLUSH_SEC,
  SENTENCE_MAX_CHARS,
  SOFT_CUT_THRESHOLD,
  SOURCE_LANG_ISO,
  VOXTRAL_BIN,
  VOXTRAL_INTERVAL_SEC,
  VOXTRAL_MODEL_DIR,
  anthropicLeastThinking,
  qwenModel,
  qwenModelDir,
  qwenModelReady,
  resolveBin,
  warmupQwenGpus,
  warmupQwenModel,
  resolveRel,
  which,
  resolveConfig,
  type RuntimeConfig,
  type TranslateBackend,
} from "./config.js";
import {
  PairedStreamParser,
  buildPairedTranslationSystemInstruction,
  buildTranslationPrompt,
  buildTranslationSystemInstruction,
  extractRetryDelay,
  nextSentence,
  stripSentenceStart,
  splitTail,
} from "./prompts.js";
import { acquireEngine, detectLang, mtLangCode, mtModelReady, mtRoute, polishOutput, releaseEngine, routeKey, type MtEngine } from "./mt.js";
import type { MtModel } from "./mt-models.js";
import { AbortError, AsyncQueue, chunkPeak, log, monotonic, sleep } from "./util.js";

// ---------- small process/stream helpers ----------

// Sentinel for the Gemini recv loop's flush-tick race (see runOneAsrSession).
const RECV_TICK = Symbol("recv-tick");

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

// Path.exists() — true for a file OR directory (matches the Python checks).
function pathExists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

// Promise-wrapped ws.send that resolves once the frame is flushed to the socket
// (or rejects on send error). Awaiting it gives real backpressure — the audio
// input queue backs up when the upstream is slow, so queue_lag reflects reality
// instead of always reading 0.
function wsSendAsync(ws: WebSocket, data: string | Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.send(data, (err) => (err ? reject(err) : resolve()));
  });
}

// 500ms windowed peak for the UI level meter. Emits at most once per ~12 chunks
// (~500ms): the loudest peak in the window plus a chunks/sec estimate.
class AudioMeter {
  private windowPeak = 0;
  private windowCount = 0;
  add(peak: number): { peak: number; chunksPerSec: number } | null {
    if (peak > this.windowPeak) this.windowPeak = peak;
    this.windowCount += 1;
    if (this.windowCount >= 12) {
      const out = { peak: this.windowPeak, chunksPerSec: Math.trunc(this.windowCount / 0.5) };
      this.windowPeak = 0;
      this.windowCount = 0;
      return out;
    }
    return null;
  }
}

// The closing turns shared by the Claude and OpenAI translate paths. A
// partial is a line still being recognized: its end may be cut off or wrong.
// The line's last draft goes in as an earlier turn; without it every update
// rewords the line from its start. (Told about the draft in the same turn,
// Haiku took "earlier part" for the previous sentence and commented on it.)
type PartialDraft = { sid: number; src: string; out: string };
type ChatTurn = { role: "user" | "assistant"; content: string };
function closingTurns(text: string, isPartial: boolean, draft: PartialDraft | null): ChatTurn[] {
  if (!isPartial) return [{ role: "user", content: `Translate: ${text}` }];
  const ask = (line: string): string =>
    "PARTIAL utterance from live speech recognition — the speaker is still mid-sentence, more text will arrive, " +
    "and the end may be cut off or misrecognized. Translate what is given so far as it stands; " +
    `output only the translation, never a comment or a question:\n${line}`;
  if (!draft) return [{ role: "user", content: ask(text) }];
  return [
    { role: "user", content: ask(draft.src) },
    { role: "assistant", content: draft.out },
    {
      role: "user",
      content: `The same utterance, further along. Translate all of it, keeping your wording wherever it still fits; output only the translation:\n${text}`,
    },
  ];
}

// Await stdin backpressure (the analogue of `await proc.stdin.drain()`). Rejects
// on EPIPE/broken pipe, which callers catch and treat as "return".
async function drainStdin(s: Writable): Promise<void> {
  if (s.writableNeedDrain) await once(s, "drain");
}

// A C program block-buffers stdout when piped; wrap it with stdbuf for line
// buffering, or run it as is if stdbuf is missing. Not on Windows: an MSYS
// stdbuf on PATH works by LD_PRELOAD, which does nothing to a native .exe.
function withLineBuffering(cmd: string[]): string[] {
  return process.platform !== "win32" && which("stdbuf") !== null ? ["stdbuf", "-oL", ...cmd] : cmd;
}

// Wait for a child to exit, SIGKILL after `ms`.
function waitExit(proc: ChildProcess, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }
    const t = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      resolve();
    }, ms);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

// Resolve on 'open', reject on pre-open 'error'. maxPayload 2**24 like Python's
// websockets.connect(max_size=...); handshakeTimeout mirrors its default open
// timeout so a black-hole endpoint can't hang the ASR worker forever.
function connectWs(url: string, headers: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, maxPayload: 1 << 24, handshakeTimeout: 10000 });
    const onOpen = () => {
      cleanup();
      resolve(ws);
    };
    const onErr = (e: Error) => {
      cleanup();
      reject(e);
    };
    const cleanup = () => {
      ws.removeListener("open", onOpen);
      ws.removeListener("error", onErr);
    };
    ws.on("open", onOpen);
    ws.on("error", onErr);
  });
}

// live.connect doesn't settle when the server closes during setup (a bad key,
// or "1011 You exceeded your current quota" with too many concurrent sessions
// on the project, ~6 in 2026-12): race it against the close callback and a timeout so the worker
// can report and retry instead of hanging.
async function connectLive(
  gemini: GoogleGenAI,
  model: string,
  config: Record<string, unknown>,
  // Every message, then null once the session has closed.
  onMessage: (m: LiveServerMessage | null) => void,
): Promise<{ session: Session; close: () => void; closeError: () => Error | null }> {
  let opened = false;
  // An abnormal close of the open session (quota: 1011), so the worker can
  // back off instead of reopening in a tight loop.
  let closeErr: Error | null = null;
  let closing = false;
  let fail!: (e: Error) => void;
  const failP = new Promise<never>((_, rej) => (fail = rej));
  let timer: NodeJS.Timeout | undefined;
  const timeoutP = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${model}: setup timed out`)), 15000);
  });
  const connectP = gemini.live.connect({
    model,
    config,
    callbacks: {
      onopen: () => {},
      onmessage: (m: LiveServerMessage) => onMessage(m),
      onerror: (e) => {
        if (!opened) return fail(new Error(`${model}: ${e.message ?? String(e)}`));
        log.exception("gemini live: error", e);
        onMessage(null);
      },
      onclose: (e) => {
        if (!opened) return fail(new Error(`${model}: closed during setup (${e.code} ${e.reason})`));
        if (!closing && e.code !== 1000) {
          closeErr = new Error(`${model}: closed (${e.code} ${e.reason})`);
          log.warning(closeErr.message);
        }
        onMessage(null);
      },
    },
  });
  // Connected after we gave up: don't leak the session.
  let gaveUp = false;
  void connectP.then(
    (s) => {
      if (gaveUp) s.close();
    },
    () => {},
  );
  try {
    let session: Session;
    try {
      session = await Promise.race([connectP, failP, timeoutP]);
    } catch (e) {
      gaveUp = true;
      throw e;
    }
    opened = true;
    const close = () => {
      closing = true;
      try {
        session.close();
      } catch {
        /* ignore */
      }
    };
    return { session, close, closeError: () => closeErr };
  } finally {
    clearTimeout(timer);
  }
}

// Gemini Live writes Japanese and Chinese with spaces between words ("お 願い
// し ます 。"). Drop whitespace between two such characters; Korean and Latin
// keep theirs. Streaming: trailing whitespace waits for the next chunk.
const CJ_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef\u30fc]/u;
class CjSpaceJoiner {
  private prev = "";
  private ws = "";
  push(text: string): string {
    let out = "";
    for (const ch of text) {
      if (/\s/u.test(ch)) {
        this.ws += ch;
        continue;
      }
      if (this.ws && !(CJ_CHAR.test(this.prev) && CJ_CHAR.test(ch))) out += this.ws;
      this.ws = "";
      out += ch;
      this.prev = ch;
    }
    return out;
  }
}

// translationConfig.targetLanguageCode for the free-text target language
// field; null when it can't be mapped.
export function liveTranslateTarget(targetLang: string): string | null {
  const code = mtLangCode(targetLang);
  if (code === "zh-Hans") return "zh-CN";
  if (code === "zh-Hant") return "zh-TW";
  if (code) return code;
  const t = targetLang.trim();
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/iu.test(t) ? t : null;
}

// A sentence end (a run of 。！？!? or a final-looking period, with closing
// quotes) in streamed translation text.
const SENTENCE_END = /(?:[。！？!?]+|\.(?=\s|$))[」』"'”’）)]*/gu;

type WsOut = Record<string, unknown>;
type Metrics = { firstChunkAt: number | null };
type PartialHandle = { done: boolean; ac: AbortController };

export interface PipelineOpts {
  clientWs: WebSocket;
  gemini: GoogleGenAI | null;
  targetLang: string;
  sourceLang: string;
  scene: string;
  glossary: string;
  asrBackend: string;
  translateBackend: string;
  // qwen-asr --stream-chunk-sec: lower = lower latency, more CPU.
  qwenChunkSec: number;
  // quickasr --device: cpu, or a GPU from --list-devices (picked in Settings).
  qwenDevice: string;
  // Keys, model names and endpoints for this session; the current ones if absent.
  config?: RuntimeConfig;
}

// What a translation service said about a failed request: its own message
// when the SDK error carries one (Anthropic: error.error.message, OpenAI:
// error.message), the exception text otherwise.
function serviceErrorText(e: unknown): string {
  const body = (e as { error?: { message?: unknown; error?: { message?: unknown } } } | null)?.error;
  const said = body?.error?.message ?? body?.message;
  const status = (e as { status?: unknown } | null)?.status;
  const text = typeof said === "string" && said
    ? (typeof status === "number" ? `${status} ${said}` : said)
    : e instanceof Error ? e.message : String(e);
  return text.slice(0, 300);
}

export class Pipeline {
  private readonly clientWs: WebSocket;
  private readonly gemini: GoogleGenAI | null;
  private readonly targetLang: string;
  private readonly sourceLang: string;
  private readonly scene: string;
  private readonly glossary: string;
  private readonly asrBackend: string;
  private readonly cfg: RuntimeConfig;
  private readonly backendCfg: TranslateBackend | null;
  private translateErrorSent = false;
  private readonly translateBackend: string;
  private readonly qwenChunkSec: number;
  private readonly qwenDevice: string;

  private claude: Anthropic | null = null;
  private openaiClient: OpenAI | null = null;

  private readonly audioQueue = new AsyncQueue<Buffer | null>();
  private readonly sentenceQueue = new AsyncQueue<[number, string, number] | null>();
  private history: Array<[string, string]> = [];
  private sentenceBuffer = "";
  // Provisional text after the buffer in the last local ASR update.
  private liveTail = "";
  // Last live line sent for onTranscriptUpdate, to skip no-op and empty-new-line sends.
  private liveSid = -1;
  private liveText = "";
  private lastChunkTime = 0;
  private nextSid = 0;
  // Final translations run concurrently. Their results enter history (the
  // context of later translations) in sentence order: finished results wait
  // in historyPending until every earlier sid has finished.
  private finalsInFlight = 0;
  private historyNextSid = 0;
  private readonly historyPending = new Map<number, [string, string] | null>();
  private readonly dispatchedAt = new Map<number, number>();
  private stopRequested = false;
  private statsChunks = 0;
  private statsBytes = 0;
  private currentSegStart = 0;
  private currentSegFirstChunk = 0;
  private asrStartedAt = 0;
  private chunksFedToAsr = 0;
  private globalRev = 0;
  private lastPartialTime = 0;
  // The line the last partial translated; the line as last seen and since when.
  private lastPartialText = "";
  private partialSeenText = "";
  private partialSeenAt = 0;
  // Local ASR: the line changes once per audio chunk, tail included.
  private chunkedUpdates = false;
  private partialDraft: PartialDraft | null = null;
  private inFlightPartial: PartialHandle | null = null;
  private pairedPrevSid: number | null = null;
  private pairedPrevSrc = "";
  private pairedPrevDst = "";
  // Local translation; source null = detect per sentence.
  private readonly mtSource: string | null = null;
  private readonly mtTarget: string | null = null;
  private readonly mtEngines = new Map<string, MtEngine>();
  private readonly mtWarned = new Set<string>();
  private mtMemo: { text: string; out: string } | null = null;
  // gemini-live translation, routed to sids as it streams in (see
  // onLiveTranslation): per-sid text and rev, the oldest sid still taking
  // text, and finals waiting for their sid to close.
  private readonly liveTr = new Map<number, { rev: number; text: string }>();
  private liveTrSid = 0;
  private readonly liveTrWaiters = new Map<number, (text: string) => void>();
  private readonly liveTrClosed = new Map<number, string>();

  constructor(opts: PipelineOpts) {
    this.clientWs = opts.clientWs;
    this.gemini = opts.gemini;
    this.targetLang = opts.targetLang;
    this.sourceLang = opts.sourceLang;
    this.scene = opts.scene;
    this.glossary = opts.glossary;
    this.asrBackend = opts.asrBackend;
    this.translateBackend = opts.translateBackend;
    this.qwenChunkSec = opts.qwenChunkSec;
    this.qwenDevice = opts.qwenDevice;
    this.cfg = opts.config ?? resolveConfig();
    this.backendCfg = this.cfg.translate.find((b) => b.id === this.translateBackend) ?? null;
    if (this.translateBackend === "local") {
      const src = this.sourceLang.trim().toLowerCase();
      this.mtSource = src && src !== "auto" ? mtLangCode(this.sourceLang) : null;
      this.mtTarget = mtLangCode(this.targetLang);
    }
  }

  // ----- audio ingest, wired to the client websocket in server.ts -----

  onAudio(chunk: Buffer): void {
    if (TRACE_FILE) {
      try {
        // The session's audio as received (16 kHz mono s16le), to replay it.
        if (!this.traced) this.trace({ type: "_audio", file: `${TRACE_FILE}.${this.traceId}.pcm` });
        appendFileSync(`${TRACE_FILE}.${this.traceId}.pcm`, chunk);
      } catch {
        /* see trace() */
      }
    }
    this.audioQueue.put(chunk);
  }

  // Client disconnected (mirrors client_pump's finally).
  onClose(): void {
    this.stopRequested = true;
    this.audioQueue.put(null);
  }

  async run(): Promise<void> {
    // Load the engine now, not on the first sentence (~1 s).
    if (this.mtSource && this.mtTarget) {
      const route = mtRoute(this.mtSource, this.mtTarget);
      if (route?.length) this.mtEngine(route);
    }
    await this.safeSendJson({ type: "ready" });
    const asr = this.asrWorker();
    const tr = this.translatorWorker();
    const idle = this.idleFlushLoop();
    try {
      await Promise.all([asr, tr]);
    } finally {
      this.stopRequested = true;
      await idle.catch(() => {});
      for (const e of this.mtEngines.values()) releaseEngine(e);
      this.mtEngines.clear();
    }
    log.info("session closed");
  }

  // Awaits the flush (wsSendAsync), not fire-and-forget: a slow client now
  // backpressures the pipeline instead of growing ws's internal send queue
  // without bound, and async send errors resolve into the catch below rather
  // than escaping as socket 'error' events.
  private readonly traceId = Date.now().toString(36);
  private readonly traceStart = Date.now();
  private traced = false;
  private trace(obj: object): void {
    if (!TRACE_FILE) return;
    try {
      if (!this.traced) {
        this.traced = true;
        this.trace({ type: "_start", wall: this.traceStart, asr: this.asrBackend, tr: this.translateBackend });
      }
      appendFileSync(TRACE_FILE, `${JSON.stringify({ s: this.traceId, t: Date.now() - this.traceStart, ...obj })}\n`);
    } catch {
      /* a debugging aid: never in the way of captions */
    }
  }

  private async safeSendJson(obj: WsOut): Promise<void> {
    if (obj.type !== "audio_stats") this.trace(obj);
    try {
      if (this.clientWs.readyState === WebSocket.OPEN) {
        await wsSendAsync(this.clientWs, JSON.stringify(obj));
      }
    } catch {
      /* client gone; ignore */
    }
  }

  private isStatsSample(): boolean {
    const n = this.statsChunks;
    return n === 1 || n === 25 || n === 100 || n % 250 === 0;
  }

  // ----- ASR dispatch -----

  private async asrWorker(): Promise<void> {
    try {
      if (qwenModel(this.asrBackend)) {
        await this.qwenAsrWorker();
      } else if (this.asrBackend === "voxtral") {
        await this.voxtralAsrWorker();
      } else if (this.asrBackend === "openai-realtime") {
        await this.openaiRealtimeAsrWorker();
      } else if (this.asrBackend === "qwen-cloud") {
        await this.dashscopeAsrWorker();
      } else {
        // Gemini Live: sessions are time-capped; reopen on go_away, a final,
        // turn_complete, or error until the client hangs up. Back off when
        // opening fails (quota), and tell the client once it keeps failing.
        let failures = 0;
        while (!this.stopRequested) {
          const startedAt = monotonic();
          try {
            if (this.asrBackend === "gemini-translate") await this.runOneLiveTranslateSession();
            else await this.runOneAsrSession();
            failures = 0;
          } catch (e) {
            // A session that ran a while before failing isn't a failure to open.
            failures = monotonic() - startedAt > 30 ? 1 : failures + 1;
            log.exception("ASR session crashed; will reopen", e);
            if (failures === 3) await this.safeSendJson({ type: "error", message: e instanceof Error ? e.message : String(e) });
            await sleep(Math.min(8, 0.5 * 2 ** (failures - 1)));
          }
        }
      }
    } finally {
      await this.finalizePendingSentence();
      // Sentences still waiting for gemini-live text get what they have.
      while (this.liveTrSid < this.nextSid) await this.closeLiveTr(this.liveTrSid);
      this.sentenceQueue.put(null);
      log.info(`ASR worker exiting (chunks=${this.statsChunks} bytes=${this.statsBytes})`);
    }
  }

  // ----- qwen-asr backend (local subprocess) -----

  private async qwenAsrWorker(): Promise<void> {
    const binPath = resolveBin(QWEN_BIN);
    if (!isFile(binPath)) {
      await this.safeSendJson({
        type: "error",
        message:
          `quickasr binary not found (looked for ${JSON.stringify(QWEN_BIN)}). ` +
          "Build from https://github.com/nexustar/quickasr and set QWEN_ASR_BIN env var.",
      });
      return;
    }
    const model = qwenModel(this.asrBackend);
    const modelDir = model ? qwenModelDir(model) : "";
    if (!model || !qwenModelReady(model)) {
      await this.safeSendJson({
        type: "error",
        message: model?.envDir
          ? `Model dir not found (${model.envName}=${JSON.stringify(modelDir)}).`
          : `The model for ${this.asrBackend} is not downloaded — download it in Settings → Backends.`,
      });
      return;
    }
    // quickasr would exit on a language the model lacks, with the reason only in its log.
    const lang = (this.sourceLang || "").trim().toLowerCase();
    if (model.languages && lang && lang !== "auto" && !model.languages.includes(lang)) {
      await this.safeSendJson({
        type: "error",
        message: `${model.label} does not transcribe ${this.sourceLang}. Pick Auto or another speech model.`,
      });
      return;
    }

    const qwenCmd: string[] = [
      binPath,
      "-d",
      modelDir,
      "--stdin",
      "--stream",
      "--stream-max-new-tokens",
      "32",
      // Drop long silent spans before inference (see TECH_DOC landmine).
      "--skip-silence",
      // Feed previously decoded text back as conditioning (patched fork).
      "--past-text",
      "yes",
    ];
    const src = (this.sourceLang || "").trim().toLowerCase();
    if (src && src !== "auto") qwenCmd.push("--language", this.sourceLang);
    // No glossary --prompt: Qwen3-ASR (0.6B and 1.7B) copies the term list
    // into the transcript, whole lists at a time. The glossary goes to the
    // translator instead.
    // Chunk size is the user's latency / CPU trade-off (Settings slider). Too
    // small for the machine and processing falls behind, so latency grows.
    qwenCmd.push("--stream-chunk-sec", String(this.qwenChunkSec));
    // The device is the user's pick next to the slider. Always named: without it
    // quickasr picks one itself (from 0.8 on, the GPU on Apple silicon).
    qwenCmd.push("--device", this.qwenDevice);
    // Committed text and the provisional tail, one JSON object per line.
    qwenCmd.push("--stream-json");

    // Started right after launch: let the startup warmup finish preparing the
    // GPU shaders rather than do it a second time alongside it.
    if (this.qwenDevice !== "cpu") {
      await Promise.race([warmupQwenGpus(), new Promise((r) => setTimeout(r, 30000))]);
    }
    // The model's first time on this GPU (Vulkan): the audio waits in the queue,
    // and the page says why there are no captions yet.
    const warmup = warmupQwenModel(model, this.qwenDevice);
    if (warmup) {
      await this.safeSendJson({ type: "asr_session", state: "preparing" });
      let done = false;
      void warmup.then(() => { done = true; });
      while (!done && !this.stopRequested) await Promise.race([warmup, sleep(500)]);
      if (this.stopRequested) return;
    }

    const cmd = withLineBuffering(qwenCmd);
    log.info(`starting quickasr: ${cmd.join(" ")}`);
    await this.safeSendJson({ type: "asr_session", state: "open" });

    await this.runSubprocessAsr(cmd, "qwen", true);
    return;
  }

  // ----- voxtral.c backend (local subprocess) -----

  private async voxtralAsrWorker(): Promise<void> {
    const binPath = resolveBin(VOXTRAL_BIN);
    if (!isFile(binPath)) {
      await this.safeSendJson({
        type: "error",
        message:
          `voxtral binary not found (looked for ${JSON.stringify(VOXTRAL_BIN)}). ` +
          "Build from https://github.com/antirez/voxtral.c and set VOXTRAL_BIN env var.",
      });
      return;
    }
    const modelDir = resolveRel(VOXTRAL_MODEL_DIR);
    if (!pathExists(modelDir)) {
      await this.safeSendJson({
        type: "error",
        message:
          `voxtral model dir not found at ${JSON.stringify(modelDir)}. ` +
          "Run ./download_model.sh in the voxtral.c repo and set VOXTRAL_MODEL_DIR env var.",
      });
      return;
    }

    const voxCmd = [binPath, "-d", modelDir, "--stdin", "-I", `${VOXTRAL_INTERVAL_SEC}`, "--silent"];
    const cmd = withLineBuffering(voxCmd);
    log.info(`starting voxtral: ${cmd.join(" ")}`);
    await this.safeSendJson({ type: "asr_session", state: "open" });

    await this.runSubprocessAsr(cmd, "voxtral");
  }

  // Shared feed/receive loop for the local subprocess backends (qwen + voxtral):
  // audio gate, silent->speech pre-buffer replay, 500ms windowed peak for the UI
  // meter, and UTF-8 incremental decode of stdout tokens are identical.
  private async runSubprocessAsr(cmd: string[], label: string, jsonUpdates = false): Promise<void> {
    let proc: ChildProcess;
    try {
      proc = spawn(cmd[0], cmd.slice(1), { stdio: ["pipe", "pipe", jsonUpdates ? "pipe" : "ignore"] });
    } catch (e) {
      await this.safeSendJson({ type: "error", message: `failed to spawn ${label}: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    const stdin = proc.stdin as Writable;
    stdin.on("error", () => {}); // swallow EPIPE; feed checks writability

    // With --stream-json, qwen-asr logs its resets, loop recoveries,
    // language changes and decode backlog to stderr, one line each.
    if (proc.stderr) {
      const errDecoder = new StringDecoder("utf8");
      let errPending = "";
      proc.stderr.on("data", (buf: Buffer) => {
        errPending += errDecoder.write(buf);
        for (let nl = errPending.indexOf("\n"); nl >= 0; nl = errPending.indexOf("\n")) {
          const line = errPending.slice(0, nl).trim();
          errPending = errPending.slice(nl + 1);
          if (line) log.info(`${label}: ${line}`);
          // From one to the other nothing is transcribed yet (seconds for a
          // large model on a GPU): the page says so instead of "listening".
          if (line.startsWith("Loading model from")) void this.safeSendJson({ type: "asr_session", state: "loading" });
          else if (line.startsWith("Model loaded")) void this.safeSendJson({ type: "asr_session", state: "loaded" });
        }
      });
    }

    if (this.asrStartedAt === 0) this.asrStartedAt = monotonic();

    const prebuffer: Buffer[] = [];
    let prevGated = true;
    // Gate state: the source's level and the chunks left to send after speech.
    const levelDecay = 0.5 ** (0.04 / AUDIO_GATE_LEVEL_HALF_SEC);
    let level = 0;
    let hang = 0;
    const meter = new AudioMeter();
    const ac = new AbortController();

    const feed = async (): Promise<void> => {
      try {
        for (;;) {
          let chunk: Buffer | null;
          try {
            chunk = await this.audioQueue.get(ac.signal);
          } catch {
            return; // aborted at cleanup
          }
          if (chunk === null) break;
          this.statsChunks += 1;
          this.statsBytes += chunk.length;
          const peak = chunkPeak(chunk);
          level = Math.max(level * levelDecay, peak);
          const threshold = Math.max(AUDIO_GATE_MIN_PEAK, Math.min(AUDIO_GATE_PEAK, AUDIO_GATE_LEVEL_SHARE * level));
          let gated = peak < threshold;
          if (!gated) hang = AUDIO_GATE_HANG_CHUNKS;
          else if (hang > 0) {
            hang -= 1;
            gated = false;
          }
          prebuffer.push(chunk); // unsent chunks only — replayed at next onset
          if (prebuffer.length > AUDIO_PREBUFFER_CHUNKS) prebuffer.shift();
          if (!gated) this.chunksFedToAsr += 1;
          const stats = meter.add(peak);
          if (stats) await this.safeSendJson({ type: "audio_stats", peak: stats.peak, chunks_per_sec: stats.chunksPerSec });
          if (this.isStatsSample()) {
            const elapsed = monotonic() - this.asrStartedAt;
            const audioFed = this.chunksFedToAsr * 0.04;
            const rt = elapsed > 0 ? audioFed / elapsed : 0;
            const queueLag = this.audioQueue.qsize() * 0.04;
            log.info(
              `${label} perf chunks=${this.statsChunks} fed=${this.chunksFedToAsr} audio=${audioFed.toFixed(1)}s ` +
                `elapsed=${elapsed.toFixed(1)}s realtime=${rt.toFixed(2)}x queue_lag=${queueLag.toFixed(1)}s peak=${peak}`,
            );
          }
          if (gated) {
            prevGated = true;
            continue;
          }
          if (!stdin.writable) continue;
          // Speech onset: replay the pre-buffer so word-initial consonants
          // don't get clipped. The current chunk is at the end of the buffer.
          if (prevGated) {
            for (const buf of prebuffer) stdin.write(buf);
            try {
              await drainStdin(stdin);
            } catch {
              return;
            }
          } else {
            stdin.write(chunk);
            try {
              await drainStdin(stdin);
            } catch {
              return;
            }
          }
          // Everything buffered has now been sent. Without this, a gate that
          // reopens within AUDIO_PREBUFFER_CHUNKS replays audio the ASR already
          // heard and the words come out twice.
          prebuffer.length = 0;
          prevGated = false;
        }
      } finally {
        if (stdin.writable) {
          try {
            stdin.end();
          } catch {
            /* ignore */
          }
        }
      }
    };

    // stdout: incremental UTF-8 decode into a queue consumed by receive().
    const outQueue = new AsyncQueue<string | null>();
    const decoder = new StringDecoder("utf8");
    const stdout = proc.stdout!;
    stdout.on("data", (buf: Buffer) => {
      const text = decoder.write(buf);
      if (text) outQueue.put(text);
    });
    stdout.on("end", () => {
      const tail = decoder.end();
      if (tail) outQueue.put(tail);
      outQueue.put(null);
    });
    proc.on("close", () => outQueue.put(null));
    // spawn failures (ENOENT/EACCES/ENOEXEC) surface asynchronously here, NOT as
    // a throw from spawn(). Without this listener an unhandled 'error' would
    // take down the whole process (Python's asyncio only failed the session).
    proc.on("error", (e) => {
      log.exception(`${label}: subprocess error`, e);
      void this.safeSendJson({ type: "error", message: `${label} subprocess error: ${e instanceof Error ? e.message : String(e)}` });
      ac.abort();
      outQueue.put(null);
    });

    const receive = async (): Promise<void> => {
      let pending = "";
      for (;;) {
        const text = await outQueue.get();
        if (text === null) return;
        if (!jsonUpdates) {
          await this.onTranscriptText(text);
          continue;
        }
        // --stream-json: one {"commit","tail"} object per line.
        pending += text;
        for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
          const line = pending.slice(0, nl).trim();
          pending = pending.slice(nl + 1);
          if (!line) continue;
          let upd: { commit?: unknown; tail?: unknown; error?: { code?: unknown; message?: unknown } };
          try {
            upd = JSON.parse(line);
          } catch {
            log.warning(`${label}: non-JSON line: ${line.slice(0, 120)}`);
            continue;
          }
          // Its last line when it fails, before it exits (codes: quickasr's
          // docs/streaming.md). bad_audio: stopped before anything was heard.
          if (upd?.error) {
            const { code, message } = upd.error;
            log.warning(`${label} failed: ${code}: ${message}`);
            if (code === "bad_audio") continue;
            const device = code === "gpu_failed" || code === "no_device";
            await this.safeSendJson({
              type: "error",
              message: device
                ? `Local ASR on ${this.qwenDevice} failed (${message}). Pick another device for this model in Settings.`
                : `Local ASR failed: ${message}`,
            });
            continue;
          }
          // Skip objects that are not updates, so new kinds of lines can be added.
          if (!upd || typeof upd !== "object" || (!("commit" in upd) && !("tail" in upd))) continue;
          await this.onTranscriptUpdate(
            typeof upd.commit === "string" ? upd.commit : "",
            typeof upd.tail === "string" ? upd.tail : "",
          );
        }
      }
    };

    const feedP = feed().catch((e) => log.exception(`${label} feed error`, e));
    const recvP = receive().catch((e) => log.exception(`${label} recv error`, e));
    try {
      await Promise.race([feedP, recvP]);
    } finally {
      ac.abort();
      try {
        proc.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      await waitExit(proc, 2000);
      outQueue.put(null);
      await Promise.allSettled([feedP, recvP]);
    }
    log.info(`${label} subprocess exited (rc=${proc.exitCode})`);  }

  // ----- OpenAI Realtime ASR backend (gpt-realtime-whisper) -----

  private async openaiRealtimeAsrWorker(): Promise<void> {
    const apiKey = this.cfg.providers.openai.key;
    const model = this.cfg.models.openaiRealtime;
    if (!apiKey) {
      await this.safeSendJson({ type: "error", message: "OPENAI_API_KEY env var not set." });
      return;
    }
    const url = "wss://api.openai.com/v1/realtime?intent=transcription";
    const headers = { Authorization: `Bearer ${apiKey}` };

    while (!this.stopRequested) {
      let wsErr: unknown = null;
      try {
        const ws = await connectWs(url, headers);
        const msgQueue = new AsyncQueue<string | null>();
        ws.on("message", (data) => msgQueue.put(data.toString()));
        ws.on("close", () => msgQueue.put(null));
        // An abnormal close surfaces here; record it so we back off before
        // reopening. A clean server close leaves wsErr null → immediate reopen,
        // matching Python (which only sleeps 0.5s on an exception).
        ws.on("error", (e) => {
          wsErr = e;
          msgQueue.put(null);
        });

        const src = (this.sourceLang || "").trim().toLowerCase();
        const transcriptionCfg: Record<string, unknown> = { model };
        if (src && src !== "auto") transcriptionCfg.language = SOURCE_LANG_ISO[src] ?? src;
        // gpt-realtime-whisper streams deltas continuously (no turn_detection);
        // our own punctuation/length cutting handles segmentation.
        ws.send(
          JSON.stringify({
            type: "session.update",
            session: { type: "transcription", audio: { input: { format: { type: "audio/pcm", rate: 24000 }, transcription: transcriptionCfg } } },
          }),
        );
        log.info(`openai-realtime: connected, model=${model} lang=${transcriptionCfg.language ?? "auto"}`);
        await this.safeSendJson({ type: "asr_session", state: "open" });
        if (this.asrStartedAt === 0) this.asrStartedAt = monotonic();

        const ac = new AbortController();
        const meter = new AudioMeter();

        const feed = async (): Promise<void> => {
          for (;;) {
            let chunk: Buffer | null;
            try {
              chunk = await this.audioQueue.get(ac.signal);
            } catch {
              return;
            }
            if (chunk === null) {
              try {
                ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
              } catch {
                /* ignore */
              }
              return;
            }
            this.statsChunks += 1;
            this.statsBytes += chunk.length;
            this.chunksFedToAsr += 1; // no audio gate; server VAD handles it
            const peak = chunkPeak(chunk);
            const stats = meter.add(peak);
            if (stats) await this.safeSendJson({ type: "audio_stats", peak: stats.peak, chunks_per_sec: stats.chunksPerSec });
            if (this.isStatsSample()) this.perfLogCloud("openai-realtime");
            // Browser worklet emits 24kHz for this backend — no resample. Awaited
            // for backpressure (see wsSendAsync).
            await wsSendAsync(ws, JSON.stringify({ type: "input_audio_buffer.append", audio: chunk.toString("base64") }));
          }
        };

        const recv = async (): Promise<void> => {
          for (;;) {
            const raw = await msgQueue.get();
            if (raw === null) return;
            let evt: Record<string, unknown>;
            try {
              evt = JSON.parse(raw);
            } catch {
              log.warning(`openai-realtime: non-JSON frame: ${raw.slice(0, 120)}`);
              continue;
            }
            const t = (evt.type as string) ?? "";
            if (t === "conversation.item.input_audio_transcription.delta") {
              const delta = (evt.delta as string) ?? "";
              if (delta) await this.onTranscriptText(delta);
            } else if (t === "conversation.item.input_audio_transcription.completed") {
              // Server VAD says this turn ended; flush as a clean boundary.
              await this.finalizePendingSentence();
            } else if (t === "input_audio_buffer.speech_stopped") {
              // informational
            } else if (t === "error") {
              const err = (evt.error as Record<string, unknown>) ?? {};
              log.error(`openai-realtime error: ${err.type} — ${err.message}`);
              await this.safeSendJson({ type: "error", message: `OpenAI Realtime: ${err.message ?? JSON.stringify(err)}` });
            }
          }
        };

        const raceErr = await this.runCloudSession(feed, recv, ac, ws, msgQueue);
        if (this.stopRequested) return;
        const err = raceErr ?? wsErr;
        if (err) {
          log.exception("openai-realtime: session error; will reopen", err);
          await sleep(0.5);
        }
      } catch (e) {
        if (this.stopRequested) return;
        log.exception("openai-realtime: session crashed; will reopen", e);
        await sleep(0.5);
      }
    }
  }

  // ----- DashScope Qwen3-ASR-Flash-Realtime backend (cloud Qwen ASR) -----

  private async dashscopeAsrWorker(): Promise<void> {
    const { key: apiKey, base_url: baseUrl } = this.cfg.providers.dashscope;
    const model = this.cfg.models.dashscopeRealtime;
    if (!apiKey) {
      await this.safeSendJson({ type: "error", message: "DASHSCOPE_API_KEY env var not set." });
      return;
    }
    const url = `${baseUrl}?model=${model}`;
    const headers = { Authorization: `Bearer ${apiKey}`, "OpenAI-Beta": "realtime=v1" };

    while (!this.stopRequested) {
      let wsErr: unknown = null;
      try {
        const ws = await connectWs(url, headers);
        const msgQueue = new AsyncQueue<string | null>();
        ws.on("message", (data) => msgQueue.put(data.toString()));
        ws.on("close", () => msgQueue.put(null));
        // Abnormal close → back off before reopening; clean close → immediate.
        ws.on("error", (e) => {
          wsErr = e;
          msgQueue.put(null);
        });

        const src = (this.sourceLang || "").trim().toLowerCase();
        const sessionCfg: Record<string, unknown> = {
          modalities: ["text"],
          input_audio_format: "pcm",
          sample_rate: 16000,
          turn_detection: { type: "server_vad", threshold: DASHSCOPE_VAD_THRESHOLD, silence_duration_ms: 600 },
        };
        if (src && src !== "auto") sessionCfg.input_audio_transcription = { language: SOURCE_LANG_ISO[src] ?? src };
        ws.send(JSON.stringify({ type: "session.update", session: sessionCfg }));
        const lang = (sessionCfg.input_audio_transcription as { language?: string } | undefined)?.language ?? "auto";
        log.info(`dashscope: connected, model=${model} lang=${lang}`);
        await this.safeSendJson({ type: "asr_session", state: "open" });
        if (this.asrStartedAt === 0) this.asrStartedAt = monotonic();

        const ac = new AbortController();
        const meter = new AudioMeter();

        const feed = async (): Promise<void> => {
          for (;;) {
            let chunk: Buffer | null;
            try {
              chunk = await this.audioQueue.get(ac.signal);
            } catch {
              return;
            }
            if (chunk === null) {
              try {
                ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
              } catch {
                /* ignore */
              }
              return;
            }
            this.statsChunks += 1;
            this.statsBytes += chunk.length;
            this.chunksFedToAsr += 1;
            const peak = chunkPeak(chunk);
            const stats = meter.add(peak);
            if (stats) await this.safeSendJson({ type: "audio_stats", peak: stats.peak, chunks_per_sec: stats.chunksPerSec });
            if (this.isStatsSample()) this.perfLogCloud("dashscope");
            await wsSendAsync(ws, JSON.stringify({ type: "input_audio_buffer.append", audio: chunk.toString("base64") }));
          }
        };

        const recv = async (): Promise<void> => {
          // The turn's confirmed text already moved into sentenceBuffer.
          // Events carry the whole turn so far; only what follows this is new.
          let turnFed = "";
          for (;;) {
            const raw = await msgQueue.get();
            if (raw === null) return;
            let evt: Record<string, unknown>;
            try {
              evt = JSON.parse(raw);
            } catch {
              log.warning(`dashscope: non-JSON frame: ${raw.slice(0, 120)}`);
              continue;
            }
            const t = (evt.type as string) ?? "";
            if (t === "conversation.item.input_audio_transcription.text") {
              // `text` = confirmed cumulative prefix of the turn, `stash` =
              // provisional tail. Sentences are cut from the confirmed text as
              // it grows, so a long turn without a VAD pause is not one line;
              // the client shows the uncut rest plus the stash.
              const textConfirmed = (evt.text as string) ?? "";
              const stashPending = (evt.stash as string) ?? "";
              if (!textConfirmed && !stashPending) continue;
              if (this.currentSegFirstChunk === 0) this.currentSegFirstChunk = monotonic();
              if (textConfirmed.length > turnFed.length && textConfirmed.startsWith(turnFed)) {
                this.sentenceBuffer += textConfirmed.slice(turnFed.length);
                turnFed = textConfirmed;
                if (/^\s/u.test(this.sentenceBuffer)) this.sentenceBuffer = this.sentenceBuffer.replace(/^\s+/u, "");
                await this.cutSentence(true);
              }
              const live = (this.sentenceBuffer + stashPending).replace(/^\s+/u, "");
              await this.safeSendJson({ type: "transcript_replace", sid: this.nextSid, text: live });
              await this.maybeTriggerPartial();
            } else if (t === "conversation.item.input_audio_transcription.completed") {
              // VAD boundary + canonical transcript of the turn: dispatch what
              // has not been cut yet.
              const final = (evt.transcript as string) ?? "";
              const rest = final.startsWith(turnFed) ? final.slice(turnFed.length) : final.slice(Math.min(turnFed.length, final.length));
              const sentence = (this.sentenceBuffer + rest).trim();
              this.sentenceBuffer = "";
              this.lastChunkTime = 0;
              turnFed = "";
              if (sentence) {
                // Sync the client's visible src to the canonical final first.
                await this.safeSendJson({ type: "transcript_replace", sid: this.nextSid, text: sentence });
                await this.dispatchSentence(sentence);
              }
            } else if (t === "session.finished") {
              return;
            } else if (t === "error") {
              const err = (evt.error as Record<string, unknown>) ?? {};
              log.error(`dashscope error: ${err.type} — ${err.message}`);
              await this.safeSendJson({ type: "error", message: `DashScope: ${err.message ?? JSON.stringify(err)}` });
            }
          }
        };

        const raceErr = await this.runCloudSession(feed, recv, ac, ws, msgQueue);
        if (this.stopRequested) return;
        const err = raceErr ?? wsErr;
        if (err) {
          log.exception("dashscope: session error; will reopen", err);
          await sleep(0.5);
        }
      } catch (e) {
        if (this.stopRequested) return;
        log.exception("dashscope: session crashed; will reopen", e);
        await sleep(0.5);
      }
    }
  }

  private perfLogCloud(label: string): void {
    const elapsed = monotonic() - this.asrStartedAt;
    const audioFed = this.chunksFedToAsr * 0.04;
    const rt = elapsed > 0 ? audioFed / elapsed : 0;
    const queueLag = this.audioQueue.qsize() * 0.04;
    log.info(`${label} perf chunks=${this.statsChunks} audio=${audioFed.toFixed(1)}s elapsed=${elapsed.toFixed(1)}s realtime=${rt.toFixed(2)}x queue_lag=${queueLag.toFixed(1)}s`);
  }

  // Run a cloud feed/recv pair to first-completion, then tear down. Returns the
  // error that ended the race (or null on a clean completion) so the caller can
  // decide whether to back off before reopening.
  private async runCloudSession(
    feed: () => Promise<void>,
    recv: () => Promise<void>,
    ac: AbortController,
    ws: WebSocket,
    msgQueue: AsyncQueue<string | null>,
  ): Promise<unknown> {
    const feedP = feed();
    const recvP = recv();
    let raceErr: unknown = null;
    try {
      await Promise.race([feedP, recvP]);
    } catch (e) {
      raceErr = e;
    }
    ac.abort();
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    msgQueue.put(null);
    await Promise.allSettled([feedP, recvP]);
    return raceErr;
  }

  // ----- Gemini Live backend (gemini-3.5-transcribe-live) -----

  // Glossary -> customVocabulary terms for ASR token biasing. Glossary only —
  // scene stays out of the ASR path (same rule as qwen's --prompt).
  private buildGeminiVocabulary(): string[] {
    return this.glossary
      .split(/[,、;;\n]/u)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 64);
  }

  private async runOneAsrSession(): Promise<void> {
    if (!this.gemini) throw new Error("gemini client not configured");
    const msgQueue = new AsyncQueue<LiveServerMessage | null>();
    // Transcribe-live setup: automatic VAD DISABLED, one manual activity held
    // open all session — the server VAD detected 0.9s of a 50s announcement on
    // noisy audio; do not re-enable. No systemInstruction (pure ASR model) and
    // no sessionResumption (no conversational context; goAway reopens fresh).
    const transcriptionCfg: Record<string, unknown> = {};
    const src = this.sourceLang.trim().toLowerCase();
    if (src && src !== "auto") transcriptionCfg.languageCodes = [SOURCE_LANG_ISO[src] ?? src];
    const vocab = this.buildGeminiVocabulary();
    if (vocab.length) transcriptionCfg.customVocabulary = vocab;
    const { session, close, closeError } = await connectLive(
      this.gemini,
      this.cfg.models.geminiAsr,
      {
        responseModalities: [Modality.TEXT],
        inputAudioTranscription: transcriptionCfg,
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      },
      (m) => msgQueue.put(m),
    );
    log.info(`ASR session opened (transcribe-live, langs=${JSON.stringify(transcriptionCfg.languageCodes ?? "auto")} vocab=${vocab.length})`);
    await this.safeSendJson({ type: "asr_session", state: "open" });
    session.sendRealtimeInput({ activityStart: {} });

    const ac = new AbortController();
    const meter = new AudioMeter();

    const feed = async (): Promise<void> => {
      if (this.asrStartedAt === 0) this.asrStartedAt = monotonic();
      for (;;) {
        let chunk: Buffer | null;
        try {
          chunk = await this.audioQueue.get(ac.signal);
        } catch {
          return;
        }
        if (chunk === null) return;
        this.statsChunks += 1;
        this.statsBytes += chunk.length;
        this.chunksFedToAsr += 1; // no audio gate on Gemini path
        const peak = chunkPeak(chunk);
        const stats = meter.add(peak);
        if (stats) await this.safeSendJson({ type: "audio_stats", peak: stats.peak, chunks_per_sec: stats.chunksPerSec });
        if (this.isStatsSample()) this.perfLogCloud("gemini");
        // sendRealtimeInput is synchronous in the JS SDK (no backpressure hook);
        // queue_lag stays ~0 for this backend by construction.
        session.sendRealtimeInput({ audio: { data: chunk.toString("base64"), mimeType: "audio/pcm;rate=16000" } });
      }
    };

    // interimInputTranscription is a growing FULL hypothesis (replace
    // semantics), NOT an append stream. Consume it positionally, holding back
    // the tail: the model rewrites its last ~15 chars in place, and forwarding
    // them eagerly duplicates/drops words. Captions can't retract — rewrites
    // deeper than the hold-back degrade to a few wrong chars.
    let interimConsumed = 0;
    let lastInterim = "";
    let lastInterimAt = 0;
    const joiner = new CjSpaceJoiner();

    // Forward the held-back tail (idle hypothesis / session ending).
    const flushTail = async (): Promise<void> => {
      if (interimConsumed < lastInterim.length) {
        const delta = lastInterim.slice(interimConsumed);
        interimConsumed = lastInterim.length;
        await this.onTranscriptText(joiner.push(delta));
      }
    };

    const recv = async (): Promise<void> => {
      // Keep one queue read pending across timeout ticks — re-issuing get()
      // after a lost race would drop a message.
      let pending = msgQueue.get();
      for (;;) {
        const winner = await Promise.race([pending, sleep(0.5).then(() => RECV_TICK)]);
        if (winner === RECV_TICK) {
          if (lastInterimAt && monotonic() - lastInterimAt >= GEMINI_INTERIM_FLUSH_SEC) await flushTail();
          continue;
        }
        const resp = winner as LiveServerMessage | null;
        if (resp === null) {
          // Abrupt error/close: flush the held tail — the next session's fresh
          // hypothesis won't restate it.
          await flushTail();
          return;
        }
        pending = msgQueue.get();
        const goAway = resp.goAway;
        if (goAway) {
          log.info(`go_away time_left=${goAway.timeLeft}; will reopen`);
          await this.safeSendJson({ type: "asr_session", state: "go_away" });
          await flushTail();
          return;
        }
        const sc = resp.serverContent;
        if (!sc) continue;
        // The single held-open activity gets a final after about 220 s of
        // audio, and the session transcribes little after it (on a 30-min
        // broadcast 63% of the speech went missing). Its text restates the
        // interims: flush the tail and reopen; queued audio is kept.
        const fin = sc.inputTranscription?.text;
        if (fin) {
          log.info(`ASR final segment (${fin.length} chars); reopening session`);
          await this.safeSendJson({ type: "asr_session", state: "reset" });
          await flushTail();
          return;
        }
        const interim = sc.interimInputTranscription?.text;
        if (interim) {
          // The idle clock restarts only on new text: an unchanged hypothesis
          // is resent every ~0.5 s through silence, which kept the held-back
          // tail from ever flushing until the next speech.
          if (interim !== lastInterim) lastInterimAt = monotonic();
          lastInterim = interim;
          const target = interim.length - GEMINI_INTERIM_HOLDBACK_CHARS;
          if (target > interimConsumed) {
            const delta = interim.slice(interimConsumed, target);
            interimConsumed = target;
            await this.onTranscriptText(joiner.push(delta));
          }
        }
        if (sc.turnComplete) {
          log.info("ASR turn_complete (reopening session)");
          await this.safeSendJson({ type: "asr_session", state: "reset" });
          await flushTail();
          return;
        }
      }
    };

    const feedP = feed();
    const recvP = recv();
    let raceErr: unknown = null;
    try {
      await Promise.race([feedP, recvP]);
    } catch (e) {
      raceErr = e;
    }
    ac.abort();
    close();
    msgQueue.put(null);
    await Promise.allSettled([feedP, recvP]);
    if (raceErr) throw raceErr;
    const closeErr = closeError();
    if (closeErr) throw closeErr;
  }

  // ----- Gemini Live Translate backend (gemini-4-live-translate) -----

  // One session yields the source transcript (inputTranscription) and its
  // translation (outputTranscription), both appended in ~1 s pieces, the
  // translation ~0.2 s behind. The source language is detected by the model
  // (no field for it), and the spoken translation is billed but discarded.
  // A session alone ran 30 min uncut (2026-12). On go_away the next session
  // opens alongside, audio moves to it at a quiet chunk, and the old one has
  // LIVE_TR_DRAIN_SEC to deliver the text for the audio it already has, so
  // the captions don't stop. (With ~6 Live sessions on the project the
  // server cuts sessions with "1011 You exceeded your current quota" and
  // refuses new ones for 10-40 s; nothing here avoids that.)
  private async runOneLiveTranslateSession(): Promise<void> {
    if (!this.gemini) throw new Error("gemini client not configured");
    const gemini = this.gemini;
    const target = liveTranslateTarget(this.targetLang);
    if (!target) throw new Error(`no language code for ${JSON.stringify(this.targetLang)}`);
    const useTranslation = this.translateBackend === "gemini-live";
    type Conn = { id: number; session: Session; close: () => void; closeError: () => Error | null; openedAt: number };
    // Messages of every open session, tagged; null ends the run.
    const events = new AsyncQueue<{ id: number; m: LiveServerMessage | null } | null>();
    let ids = 0;
    const open = async (): Promise<Conn> => {
      const id = ++ids;
      const conn = await connectLive(
        gemini,
        this.cfg.models.geminiLiveTranslate,
        {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          translationConfig: { targetLanguageCode: target },
        },
        (m) => events.put({ id, m }),
      );
      log.info(`ASR session opened (live-translate, target=${target}, translation ${useTranslation ? "used" : "discarded"})`);
      await this.safeSendJson({ type: "asr_session", state: "open" });
      return { id, ...conn, openedAt: monotonic() };
    };
    let cur = await open();
    let next: Conn | null = null;
    let opening = false;
    let rotateAt = Infinity;
    const draining = new Set<Conn>();

    const ac = new AbortController();
    const meter = new AudioMeter();
    const feed = async (): Promise<void> => {
      if (this.asrStartedAt === 0) this.asrStartedAt = monotonic();
      for (;;) {
        let chunk: Buffer | null;
        try {
          chunk = await this.audioQueue.get(ac.signal);
        } catch {
          return;
        }
        if (chunk === null) return;
        this.statsChunks += 1;
        this.statsBytes += chunk.length;
        this.chunksFedToAsr += 1;
        const peak = chunkPeak(chunk);
        const stats = meter.add(peak);
        if (stats) await this.safeSendJson({ type: "audio_stats", peak: stats.peak, chunks_per_sec: stats.chunksPerSec });
        if (this.isStatsSample()) this.perfLogCloud("gemini");
        const now = monotonic();
        if (!next && !opening && now >= rotateAt) {
          opening = true;
          open().then(
            (c) => {
              opening = false;
              if (ac.signal.aborted) c.close();
              else next = c;
            },
            (e) => {
              opening = false;
              rotateAt = monotonic() + 15;
              log.warning(`live-translate: opening the next session failed: ${e instanceof Error ? e.message : String(e)}`);
            },
          );
        }
        if (next && (peak < LIVE_TR_QUIET_PEAK || now >= rotateAt + LIVE_TR_ROTATE_FORCE_SEC)) {
          const old = cur;
          cur = next;
          next = null;
          rotateAt = Infinity;
          log.info(`live-translate: moved to the next session after ${(now - old.openedAt).toFixed(0)} s (peak ${peak})`);
          draining.add(old);
          setTimeout(() => {
            draining.delete(old);
            old.close();
          }, LIVE_TR_DRAIN_SEC * 1000);
        }
        cur.session.sendRealtimeInput({ audio: { data: chunk.toString("base64"), mimeType: "audio/pcm;rate=16000" } });
      }
    };

    const srcJoiner = new CjSpaceJoiner();
    const trJoiner = new CjSpaceJoiner();
    const recv = async (): Promise<void> => {
      let pending = events.get();
      for (;;) {
        const winner = await Promise.race([pending, sleep(0.5).then(() => RECV_TICK)]);
        if (winner === RECV_TICK) {
          if (useTranslation) await this.sweepLiveTr();
          continue;
        }
        pending = events.get();
        const ev = winner as { id: number; m: LiveServerMessage | null } | null;
        if (ev === null) return;
        const { id, m } = ev;
        if (m === null) {
          // The current session closing ends the run (the worker reopens);
          // a drained one closing is expected, a spare one is just dropped.
          if (id === cur.id) return;
          if (next?.id === id) next = null;
          continue;
        }
        if (m.goAway) {
          log.info(`go_away time_left=${m.goAway.timeLeft}; moving to a new session`);
          await this.safeSendJson({ type: "asr_session", state: "go_away" });
          if (id === cur.id) rotateAt = monotonic();
          continue;
        }
        const sc = m.serverContent;
        if (!sc) continue;
        const src = sc.inputTranscription?.text;
        if (src) await this.onTranscriptText(srcJoiner.push(src));
        const tr = sc.outputTranscription?.text;
        if (tr && useTranslation) await this.onLiveTranslation(trJoiner.push(tr));
      }
    };

    const feedP = feed();
    const recvP = recv();
    let raceErr: unknown = null;
    try {
      await Promise.race([feedP, recvP]);
    } catch (e) {
      raceErr = e;
    }
    ac.abort();
    for (const c of [cur, next, ...draining]) c?.close();
    events.put(null);
    await Promise.allSettled([feedP, recvP]);
    if (raceErr) throw raceErr;
    const closeErr = cur.closeError();
    if (closeErr) throw closeErr;
  }

  // Route streamed translation to sentences by time. The model emits source
  // and translation in ~1 s frames; a source sentence end is followed by the
  // translation's sentence end in the same frame (69%, 0.1-0.4 s later) or
  // the next (24%). So text goes to the oldest open sentence (liveTrSid), and
  // once that sentence's source has been cut, the first sentence end in the
  // translation closes it; LIVE_TR_WINDOW_SEC after the cut it closes
  // anyway. Each close is tied to its own cut, so a miss stays local.
  // Replaying recorded sessions, 10% of sentences scored as shifted by one
  // (Han characters shared with a neighbour's translation over their own);
  // counting sentence ends to match the source's scored 22%, as it drifted
  // until a pause.
  private async onLiveTranslation(text: string): Promise<void> {
    await this.sweepLiveTr();
    let rest = text;
    while (rest) {
      const sid = this.liveTrSid;
      const ends = sid < this.nextSid ? [...rest.matchAll(SENTENCE_END)] : [];
      if (!ends.length) {
        await this.appendLiveTr(sid, rest);
        break;
      }
      const end = ends[0].index + ends[0][0].length;
      await this.appendLiveTr(sid, rest.slice(0, end));
      await this.closeLiveTr(sid);
      rest = rest.slice(end);
      await this.sweepLiveTr();
    }
  }

  private async appendLiveTr(sid: number, text: string): Promise<void> {
    let e = this.liveTr.get(sid);
    if (!e) {
      text = text.replace(/^\s+/u, "");
      if (!text) return;
      e = { rev: this.nextRev(), text: "" };
      this.liveTr.set(sid, e);
      await this.safeSendJson({ type: "translation_revision", sid, rev: e.rev });
    }
    if (!text) return;
    e.text += text;
    await this.safeSendJson({ type: "translation", sid, rev: e.rev, text });
  }

  private async closeLiveTr(sid: number): Promise<void> {
    let e = this.liveTr.get(sid);
    if (!e) {
      e = { rev: this.nextRev(), text: "" };
      await this.safeSendJson({ type: "translation_revision", sid, rev: e.rev });
    }
    this.liveTr.delete(sid);
    this.liveTrSid = sid + 1;
    await this.safeSendJson({ type: "translation_done", sid, rev: e.rev, final: true, ok: true });
    const text = e.text.trim();
    const waiter = this.liveTrWaiters.get(sid);
    if (waiter) {
      this.liveTrWaiters.delete(sid);
      waiter(text);
    } else {
      this.liveTrClosed.set(sid, text);
    }
  }

  // Close cut sentences whose window is over (see onLiveTranslation).
  private async sweepLiveTr(): Promise<void> {
    const now = monotonic();
    while (this.liveTrSid < this.nextSid && now - (this.dispatchedAt.get(this.liveTrSid) ?? 0) > LIVE_TR_WINDOW_SEC) {
      await this.closeLiveTr(this.liveTrSid);
    }
  }

  private waitLiveTr(sid: number): Promise<string> {
    const done = this.liveTrClosed.get(sid);
    if (done !== undefined) {
      this.liveTrClosed.delete(sid);
      return Promise.resolve(done);
    }
    return new Promise((resolve) => this.liveTrWaiters.set(sid, resolve));
  }

  // ----- transcript accumulation + sentence boundary detection -----

  // Entry point for ASR text of ANY size. Node pipes do not preserve the
  // subprocess's write boundaries — under load a single 'data' event can
  // deliver several KB at once. onTranscriptChunk() cuts at the LAST
  // punctuation in the buffer and dispatches once per call, so feeding a burst
  // whole would send a multi-sentence mega-segment to translation and
  // SENTENCE_MAX_CHARS could never engage. Slicing to <=256 chars per feed
  // (the Python server read 256 bytes per iteration) keeps boundaries local.
  private async onTranscriptText(text: string): Promise<void> {
    for (let i = 0; i < text.length; ) {
      let end = Math.min(i + 256, text.length);
      // Don't split a surrogate pair across slices: JSON-escaped lone
      // surrogates survive the client round-trip, but keep slices well-formed.
      if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
        end -= 1;
      }
      await this.onTranscriptChunk(text.slice(i, end));
      i = end;
    }
  }

  private async onTranscriptChunk(text: string): Promise<void> {
    const now = monotonic();
    await this.safeSendJson({ type: "transcript", sid: this.nextSid, text });
    if (this.currentSegFirstChunk === 0) this.currentSegFirstChunk = now;
    this.sentenceBuffer += text;
    // qwen-asr emits each token as " text" with a leading space, which is
    // not part of the sentence (a length cut at that space once dispatched
    // nothing and left the buffer growing: the 445-char infinite loop).
    if (this.sentenceBuffer.length > 0 && /^\s/u.test(this.sentenceBuffer)) {
      this.sentenceBuffer = this.sentenceBuffer.replace(/^\s+/u, "");
    }
    this.lastChunkTime = now;
    // No boundary yet: live partial translation (anthropic/openai backends).
    const sid = this.nextSid;
    if (!(await this.cutSentence(true))) {
      await this.maybeTriggerPartial();
      return;
    }
    // The chunk that held the boundary went to the old line; cutSentence
    // trimmed that line to the sentence, and what followed the boundary
    // starts the new one.
    const rest = this.sentenceBuffer.replace(/^\s+/u, "");
    if (this.nextSid !== sid && rest) await this.safeSendJson({ type: "transcript_replace", sid: this.nextSid, text: rest });
  }

  // Committed text plus a provisional tail (qwen --stream-json). Sentence
  // boundaries are taken from committed text only: the tail routinely ends in
  // a period that the next chunk takes back. The client shows both, replaced
  // wholesale on every update.
  private async onTranscriptUpdate(commit: string, tail: string): Promise<void> {
    const now = monotonic();
    if ((commit || tail) && this.currentSegFirstChunk === 0) this.currentSegFirstChunk = now;
    this.liveTail = tail;
    if (commit) {
      // The buffer starts a sentence: no leading space (see onTranscriptChunk)
      // and no mark left over from the sentence an idle flush closed.
      this.sentenceBuffer = stripSentenceStart(this.sentenceBuffer + commit);
      this.lastChunkTime = now;
      await this.cutSentence(true);
    }
    const live = stripSentenceStart(this.sentenceBuffer + tail);
    const sid = this.nextSid;
    this.trace({ type: "_asr", sid, committed: this.sentenceBuffer.length, commit, tail });
    if (sid === this.liveSid ? live !== this.liveText : live !== "") {
      await this.safeSendJson({ type: "transcript_replace", sid, text: live });
      this.liveSid = sid;
      this.liveText = live;
      // The idle flush counts from the last change of the line, the tail's
      // too: a tail that grows is speech going on, however late its commit.
      if (this.sentenceBuffer) this.lastChunkTime = now;
    }
    // Translate the line as shown, provisional tail included: committed text
    // trails the tail by a chunk or more, and the next update is a chunk away.
    this.chunkedUpdates = true;
    await this.maybeTriggerPartial();
  }

  // Dispatch a sentence from sentenceBuffer if a boundary is present. Returns
  // true when the caller should not go on to partial translation. syncClient
  // first overwrites the client's line with exactly the dispatched text, for
  // callers whose client line also holds text that is not part of it.
  private async cutSentence(syncClient: boolean): Promise<boolean> {
    const dispatch = async (sentence: string): Promise<void> => {
      if (syncClient) await this.safeSendJson({ type: "transcript_replace", sid: this.nextSid, text: sentence });
      await this.dispatchSentence(sentence);
    };
    // gemini-live translation closes a sentence at a sentence end in the
    // translation, so a source cut anywhere else leaves the split to the
    // time window: no clause cut, and a longer length cap.
    const liveTr = this.translateBackend === "gemini-live";
    const cut = nextSentence(
      this.sentenceBuffer,
      liveTr ? 0 : SOFT_CUT_THRESHOLD,
      liveTr ? LIVE_TR_SENTENCE_MAX_CHARS : SENTENCE_MAX_CHARS,
    );
    if (!cut) return false;
    this.sentenceBuffer = cut.rest;
    if (cut.sentence) await dispatch(cut.sentence);
    return true;
  }

  private nextRev(): number {
    this.globalRev += 1;
    return this.globalRev;
  }

  private async maybeTriggerPartial(): Promise<void> {
    const backendCfg = this.backendCfg;
    const sdk = backendCfg?.sdk;
    if (sdk !== "anthropic" && sdk !== "openai" && sdk !== "bergamot") return;
    // The open line as the viewer sees it.
    const textNow = (this.liveTail ? stripSentenceStart(this.sentenceBuffer + this.liveTail) : this.sentenceBuffer).trim();
    const now = monotonic();
    if (textNow !== this.partialSeenText) {
      this.partialSeenText = textNow;
      this.partialSeenAt = now;
    }
    const last = this.lastPartialText;
    if (!textNow || textNow === last) return;
    // Hard floor bounds API call rate; below ~400ms is imperceptible anyway.
    if (now - this.lastPartialTime < PARTIAL_HARD_FLOOR_SEC) return;
    // vsync gate: drop the trigger if the previous partial is still in flight;
    // its completion and the idle loop's tick pick the line up again.
    if (this.inFlightPartial && !this.inFlightPartial.done) return;
    // At once for a chunk's update, for a rewrite of translated text, and for
    // a phrase of new text (UTF-8 bytes, not code points: ASCII 1, CJK 3);
    // a smaller change waits until the line stands still.
    const grown = Buffer.byteLength(textNow, "utf8") - Buffer.byteLength(last, "utf8");
    const eager = this.chunkedUpdates || !textNow.startsWith(last) || grown >= PARTIAL_MIN_NEW_BYTES;
    if (!eager && now - this.partialSeenAt < PARTIAL_SETTLE_SEC) return;
    this.lastPartialTime = now;
    this.lastPartialText = textNow;
    const sid = this.nextSid;
    const rev = this.nextRev();
    const snapshot = textNow;
    const historySnapshot = [...this.history];
    const ac = new AbortController();
    const handle: PartialHandle = { done: false, ac };
    this.inFlightPartial = handle;
    void this.runPartial(sid, rev, snapshot, historySnapshot, ac.signal).finally(() => {
      handle.done = true;
      // A trigger dropped while this was in flight would otherwise wait for
      // the next ASR update or the idle loop's tick.
      if (!this.stopRequested && !ac.signal.aborted && this.inFlightPartial === handle && this.nextSid === sid) {
        void this.maybeTriggerPartial();
      }
    });
  }

  // The open line's last finished draft, for the next one to continue.
  private draftOf(sid: number): PartialDraft | null {
    return this.partialDraft?.sid === sid ? this.partialDraft : null;
  }

  private async runPartial(sid: number, rev: number, text: string, history: Array<[string, string]>, signal: AbortSignal): Promise<void> {
    try {
      const out = await this.translateStreaming(sid, rev, text, history, true, false, signal);
      if (out) this.partialDraft = { sid, src: text, out };
    } catch (e) {
      if (signal.aborted || e instanceof AbortError) return;
      log.exception(`partial translation failed sid=${sid} rev=${rev}`, e);
    }
  }

  private async finalizePendingSentence(): Promise<void> {
    const rest = this.sentenceBuffer.trim();
    // The local ASR holds a sentence's final mark back as provisional until
    // speech goes on; the sentence closed here takes it along, as displayed.
    // Provisional text after it is not part of the sentence: it moves to the
    // next line, or the viewer reads it on this line and, once committed,
    // again on the next.
    const { end, rest: next } = rest ? splitTail(this.liveTail) : { end: "", rest: "" };
    this.sentenceBuffer = "";
    this.liveTail = next;
    this.lastChunkTime = 0;
    if (!rest) return;
    const sentence = rest + end;
    if (this.liveSid === this.nextSid && this.liveText !== sentence) {
      await this.safeSendJson({ type: "transcript_replace", sid: this.nextSid, text: sentence });
    }
    await this.dispatchSentence(sentence);
    const live = stripSentenceStart(next);
    if (live) {
      await this.safeSendJson({ type: "transcript_replace", sid: this.nextSid, text: live });
      this.liveSid = this.nextSid;
      this.liveText = live;
      await this.maybeTriggerPartial();
    }
  }

  private async idleFlushLoop(): Promise<void> {
    while (!this.stopRequested) {
      await sleep(0.5);
      // A change too small to translate at once, and the speaker then paused.
      await this.maybeTriggerPartial();
      if (this.lastChunkTime === 0) continue;
      if (!this.sentenceBuffer.trim()) continue;
      const idle = monotonic() - this.lastChunkTime;
      if (idle >= SENTENCE_IDLE_FLUSH_SEC) {
        log.info(`idle flush: ${idle.toFixed(1)}s since last chunk, buffer=${JSON.stringify(this.sentenceBuffer.slice(0, 60))}`);
        await this.finalizePendingSentence();
      }
    }
  }

  private async dispatchSentence(sentence: string): Promise<void> {
    const now = monotonic();
    const sid = this.nextSid;
    this.nextSid += 1;
    const wall = this.currentSegStart ? now - this.currentSegStart : 0;
    const ttf = this.currentSegFirstChunk && this.currentSegStart ? this.currentSegFirstChunk - this.currentSegStart : 0;
    const asrSpan = this.currentSegFirstChunk ? now - this.currentSegFirstChunk : 0;
    const rateStr = wall >= 0.1 ? `${(sentence.length / wall).toFixed(1)}c/s` : "—";
    const preview = sentence.slice(0, 60) + (sentence.length > 60 ? "…" : "");
    log.info(
      `ASR seg sid=${sid} chars=${sentence.length} wall=${wall.toFixed(2)}s ttf=${ttf.toFixed(2)}s ` +
        `asr_span=${asrSpan.toFixed(2)}s rate=${rateStr} | ${JSON.stringify(preview)}`,
    );
    this.currentSegStart = now;
    this.currentSegFirstChunk = 0;
    // cancel any in-flight partial; the final translation supersedes it.
    if (this.inFlightPartial && !this.inFlightPartial.done) this.inFlightPartial.ac.abort();
    this.inFlightPartial = null;
    this.lastPartialTime = 0;
    this.lastPartialText = "";
    const rev = this.nextRev();
    await this.safeSendJson({ type: "transcript_done", sid });
    await this.safeSendJson({ type: "translation_start", sid });
    this.dispatchedAt.set(sid, now);
    this.sentenceQueue.put([sid, sentence, rev]);
  }

  // ----- translator worker -----

  private async translatorWorker(): Promise<void> {
    const running = new Set<Promise<void>>();
    try {
      for (;;) {
        const item = await this.sentenceQueue.get();
        if (item === null) return;
        const [sid, sentence, rev] = item;
        // Not queued behind the previous sentence: every final starts at once.
        const p = this.runFinal(sid, rev, sentence).finally(() => running.delete(p));
        running.add(p);
      }
    } finally {
      await Promise.allSettled([...running]);
      log.info("translator worker exiting");
    }
  }

  private async runFinal(sid: number, rev: number, sentence: string): Promise<void> {
    const dispatched = this.dispatchedAt.get(sid);
    const startAt = monotonic();
    this.finalsInFlight += 1;
    const concurrent = this.finalsInFlight;
    log.debug(
      `TR start sid=${sid} chars=${sentence.length} in_flight=${concurrent} ` +
        `wait=${dispatched !== undefined ? Math.trunc((startAt - dispatched) * 1000) : "—"}ms`,
    );
    let translated = "";
    try {
      translated = await this.translateFinal(sid, rev, sentence, concurrent > 1);
    } catch (e) {
      log.exception(`final translation failed for sid=${sid}`, e);
    } finally {
      this.finalsInFlight -= 1;
      const doneAt = monotonic();
      log.debug(
        `TR end sid=${sid} took=${Math.trunc((doneAt - startAt) * 1000)}ms ` +
          `since_dispatch=${dispatched !== undefined ? Math.trunc((doneAt - dispatched) * 1000) : "—"}ms in_flight=${this.finalsInFlight}`,
      );
      this.dispatchedAt.delete(sid);
      this.commitHistory(sid, translated ? [sentence, translated] : null);
    }
  }

  // Add a finished final to history in sentence order (see historyPending).
  private commitHistory(sid: number, pair: [string, string] | null): void {
    this.historyPending.set(sid, pair);
    while (this.historyPending.has(this.historyNextSid)) {
      const cur = this.historyPending.get(this.historyNextSid) ?? null;
      this.historyPending.delete(this.historyNextSid);
      if (cur) {
        this.history.push(cur);
        this.history = this.history.slice(-HISTORY_PAIRS);
        this.pairedPrevSid = this.historyNextSid;
        this.pairedPrevSrc = cur[0];
        this.pairedPrevDst = cur[1];
      }
      this.historyNextSid += 1;
    }
    if (this.historyPending.size > 0) {
      log.debug(`TR history waits for sid=${this.historyNextSid} (${this.historyPending.size} later done)`);
    }
  }

  private async translateFinal(sid: number, rev: number, sentence: string, concurrent: boolean): Promise<string> {
    // The gemini-translate session streams it (onLiveTranslation).
    if (this.translateBackend === "gemini-live") return await this.waitLiveTr(sid);
    // Passthrough: mirror the source as translation so the rest of the pipeline
    // (revision / translation / done events, promoteToPrev, history) is unchanged.
    if (this.translateBackend === "none") {
      await this.safeSendJson({ type: "translation_revision", sid, rev });
      await this.safeSendJson({ type: "translation", sid, rev, text: sentence });
      await this.safeSendJson({ type: "translation_done", sid, rev, final: true, ok: true });
      log.info(`TR none-passthrough sid=${sid} rev=${rev} chars=${sentence.length}`);
      return sentence;
    }

    // Paired translation — anthropic-SDK backends only, after at least one
    // prior turn, and not while another final is running: the sentence just
    // before this one may not be translated yet, so the pair would be stale.
    const backendCfg = this.backendCfg;
    const usePaired =
      backendCfg?.sdk === "anthropic" && !concurrent && this.pairedPrevSid !== null && Boolean(this.pairedPrevDst);

    let translated = "";
    if (usePaired) {
      // The most-recent pair (which IS our prev) goes in the user message body
      // to be revised; pass the older context as history. Don't double-count.
      const olderHistory = this.history.slice(0, -1);
      const result = await this.translatePairedStreaming(sid, rev, sentence, olderHistory, this.pairedPrevSrc, this.pairedPrevDst);
      translated = result.curr;
      const prevRevised = result.prevRevised;
      if (prevRevised) {
        log.info(`  prev_revised sid=${this.pairedPrevSid}:\n    before: ${JSON.stringify(this.pairedPrevDst)}\n    after:  ${JSON.stringify(prevRevised)}`);
        // Update history's last entry so downstream context sees the fix.
        const last = this.history[this.history.length - 1];
        if (last && last[0] === this.pairedPrevSrc && last[1] === this.pairedPrevDst) {
          this.history[this.history.length - 1] = [this.pairedPrevSrc, prevRevised];
        }
        await this.safeSendJson({ type: "prev_revised", sid: this.pairedPrevSid, text: prevRevised });
      }
    } else {
      translated = await this.translateStreaming(sid, rev, sentence, [...this.history], false, true);
    }
    return translated;
  }

  private async translatePairedStreaming(
    sid: number,
    rev: number,
    text: string,
    history: Array<[string, string]>,
    prevSrc: string,
    prevDst: string,
  ): Promise<{ curr: string; prevRevised: string | null }> {
    await this.safeSendJson({ type: "translation_revision", sid, rev });
    let result: { curr: string; prevRevised: string | null } = { curr: "", prevRevised: null };
    let failed = false;
    const tStart = monotonic();
    const metrics: Metrics = { firstChunkAt: null };
    try {
      result = await this.translateOneClaudePaired(sid, rev, text, history, prevSrc, prevDst, metrics);
    } catch (e) {
      failed = true;
      log.exception(`paired translate sid=${sid} rev=${rev} failed`, e);
    } finally {
      const tDone = monotonic();
      const ttftMs = metrics.firstChunkAt !== null ? Math.trunc((metrics.firstChunkAt - tStart) * 1000) : null;
      const totalMs = Math.trunc((tDone - tStart) * 1000);
      log.info(
        `TR final-paired sid=${sid} rev=${rev} in_chars=${text.length} out_chars=${result.curr.length} ` +
          `decision=${result.prevRevised ? "revise" : "keep"} ttft=${ttftMs !== null ? `${ttftMs}ms` : "—"} total=${totalMs}ms${failed ? " FAILED" : ""}`,
      );
      if (failed && !result.curr) {
        const placeholder = "[translation failed — rate limit or network]";
        await this.safeSendJson({ type: "translation", sid, rev, text: placeholder });
        result.curr = placeholder;
      }
      await this.safeSendJson({ type: "translation_done", sid, rev, final: true, ok: !failed });
    }
    return result;
  }

  // Run one translation revision (partial or final). Emits translation_revision,
  // streams text chunks, then translation_done. On abort (partial superseded) it
  // still emits translation_done (ok=true) then rethrows, matching Python's
  // CancelledError-through-finally behaviour.
  private async translateStreaming(
    sid: number,
    rev: number,
    text: string,
    history: Array<[string, string]>,
    isPartial: boolean,
    isFinal: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    await this.safeSendJson({ type: "translation_revision", sid, rev });
    let full = "";
    let failed = false;
    let aborted = false;
    const tStart = monotonic();
    const metrics: Metrics = { firstChunkAt: null };
    const backendCfg = this.backendCfg;
    const sdk = backendCfg?.sdk ?? "gemini";
    try {
      if (sdk === "anthropic") full = await this.translateOneClaude(sid, rev, text, history, isPartial, metrics, signal);
      else if (sdk === "openai") full = await this.translateOneOpenai(sid, rev, text, history, isPartial, metrics, signal);
      else if (sdk === "bergamot") full = await this.translateOneLocal(sid, rev, text, metrics, signal);
      else full = await this.translateOneGemini(sid, rev, text, history, isPartial, metrics);
    } catch (e) {
      if (signal?.aborted || e instanceof AbortError) {
        aborted = true;
      } else {
        failed = true;
        log.exception(`translate sid=${sid} rev=${rev} failed`, e);
        // Once a session, in the service's words: a model that doesn't take
        // these requests fails every sentence the same way.
        if (!this.translateErrorSent) {
          this.translateErrorSent = true;
          await this.safeSendJson({
            type: "translate_error",
            backend: this.backendCfg?.label ?? this.translateBackend,
            message: serviceErrorText(e),
          });
        }
      }
    } finally {
      const tDone = monotonic();
      const ttftMs = metrics.firstChunkAt !== null ? Math.trunc((metrics.firstChunkAt - tStart) * 1000) : null;
      const totalMs = Math.trunc((tDone - tStart) * 1000);
      const kind = isPartial ? "partial" : "final";
      log.info(
        `TR ${kind} sid=${sid} rev=${rev} backend=${this.translateBackend} in_chars=${text.length} out_chars=${full.length} ` +
          `ttft=${ttftMs !== null ? `${ttftMs}ms` : "—"} total=${totalMs}ms${failed ? " FAILED" : ""}`,
      );
      if (isFinal && failed && !full) {
        const placeholder = "[translation failed — rate limit or network]";
        await this.safeSendJson({ type: "translation", sid, rev, text: placeholder });
        full = placeholder;
      }
      // ok=False signals the inner stream raised or was cancelled (a draft cut
      // short when its sentence closed); the client uses it to avoid
      // clobbering good visible dst with an empty/half pendingDst.
      await this.safeSendJson({ type: "translation_done", sid, rev, final: isFinal, ok: !failed && !aborted });
    }
    if (aborted) throw new AbortError();
    return full;
  }

  private async translateOneGemini(
    sid: number,
    rev: number,
    text: string,
    history: Array<[string, string]>,
    isPartial: boolean,
    metrics: Metrics,
  ): Promise<string> {
    if (!this.gemini) throw new Error("gemini client not configured");
    const prompt = buildTranslationPrompt(text, history, isPartial);
    const sys = buildTranslationSystemInstruction(this.targetLang, this.sourceLang, this.scene, this.glossary);
    // thinkingLevel, not thinkingBudget: gemini-3.5-flash-lite 400s on
    // thinkingBudget: 0.
    const config = { systemInstruction: sys, thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL }, temperature: 0.2 };

    let attempts = 0;
    const maxAttempts = 2;
    for (;;) {
      attempts += 1;
      const full: string[] = [];
      try {
        const stream = await this.gemini.models.generateContentStream({ model: this.backendCfg?.model ?? this.cfg.models.geminiTranslate, contents: prompt, config });
        for await (const chunk of stream) {
          const chunkText = chunk.text;
          if (chunkText) {
            if (metrics.firstChunkAt === null) metrics.firstChunkAt = monotonic();
            full.push(chunkText);
            await this.safeSendJson({ type: "translation", sid, rev, text: chunkText });
          }
        }
        return full.join("").trim();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const is429 = msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED");
        if (is429 && attempts < maxAttempts) {
          const delay = extractRetryDelay(msg, 5.0);
          log.warning(`translate sid=${sid} hit rate limit, retrying in ${delay.toFixed(1)}s`);
          await sleep(delay);
          continue;
        }
        throw e;
      }
    }
  }

  // A sentence it can't translate (same language, no model) shows as is.
  private async translateOneLocal(sid: number, rev: number, text: string, metrics: Metrics, signal?: AbortSignal): Promise<string> {
    const to = this.mtTarget;
    if (!to) throw new Error(`no local translation model for target ${JSON.stringify(this.targetLang)}`);
    const from = this.mtSource ?? detectLang(text);
    const route = from ? mtRoute(from, to) : null;
    let out = text;
    if (route && route.length > 0 && route.every(mtModelReady)) {
      // A line that closes as its last draft read keeps that translation.
      if (this.mtMemo?.text === text) {
        out = this.mtMemo.out;
      } else {
        const engine = this.mtEngine(route);
        try {
          out = polishOutput(await engine.translate(text), to);
        } catch (e) {
          // A dead engine stays dead; the next sentence starts a new one.
          this.mtEngines.delete(engine.key);
          releaseEngine(engine);
          throw e;
        }
        this.mtMemo = { text, out };
      }
    } else if (route?.length !== 0) {
      const what = `${from ?? "unknown"}-${to}`;
      if (!this.mtWarned.has(what)) {
        this.mtWarned.add(what);
        log.warning(`local translation: no downloaded model for ${what}; showing the transcript`);
      }
    }
    if (signal?.aborted) throw new AbortError();
    metrics.firstChunkAt = monotonic();
    await this.safeSendJson({ type: "translation", sid, rev, text: out });
    return out;
  }

  private mtEngine(route: MtModel[]): MtEngine {
    const key = routeKey(route);
    let engine = this.mtEngines.get(key);
    if (!engine) {
      engine = acquireEngine(route);
      this.mtEngines.set(key, engine);
    }
    return engine;
  }

  private async translateOneClaude(
    sid: number,
    rev: number,
    text: string,
    history: Array<[string, string]>,
    isPartial: boolean,
    metrics: Metrics,
    signal?: AbortSignal,
  ): Promise<string> {
    const backendCfg = this.backendCfg;
    if (!backendCfg || backendCfg.sdk !== "anthropic") return ""; // validator should prevent this
    const model = backendCfg.model as string;
    if (this.claude === null) {
      const apiKeyEnv = backendCfg.api_key_env;
      const apiKey = backendCfg.api_key;
      if (apiKeyEnv && !apiKey) {
        await this.safeSendJson({ type: "error", message: `${apiKeyEnv} env var not set.` });
        return "";
      }
      this.claude = new Anthropic({ apiKey: apiKey || "dummy", ...(backendCfg.base_url ? { baseURL: backendCfg.base_url } : {}) });
    }

    const sys = buildTranslationSystemInstruction(this.targetLang, this.sourceLang, this.scene, this.glossary);
    const messages = this.buildClaudeMessages(history, text, isPartial, this.draftOf(sid));

    let attempts = 0;
    const maxAttempts = 2;
    for (;;) {
      attempts += 1;
      const full: string[] = [];
      try {
        // cache_control is a top-level auto-cache param (matches server.py).
        const params: Anthropic.MessageStreamParams = {
          model,
          max_tokens: 512,
          system: sys,
          messages,
          ...anthropicLeastThinking(model),
          cache_control: { type: "ephemeral" },
        };
        const stream = this.claude.messages.stream(params, signal ? { signal } : undefined);
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            const chunkText = event.delta.text;
            if (chunkText) {
              if (metrics.firstChunkAt === null) metrics.firstChunkAt = monotonic();
              full.push(chunkText);
              await this.safeSendJson({ type: "translation", sid, rev, text: chunkText });
            }
          }
        }
        return full.join("").trim();
      } catch (e) {
        if (signal?.aborted) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        if (this.isRetryable(msg) && attempts < maxAttempts) {
          log.warning(`claude sid=${sid} transient error, retrying in 3s: ${msg.slice(0, 120)}`);
          await sleep(3.0);
          continue;
        }
        throw e;
      }
    }
  }

  private async translateOneOpenai(
    sid: number,
    rev: number,
    text: string,
    history: Array<[string, string]>,
    isPartial: boolean,
    metrics: Metrics,
    signal?: AbortSignal,
  ): Promise<string> {
    const backendCfg = this.backendCfg;
    if (!backendCfg || backendCfg.sdk !== "openai") return "";
    const model = backendCfg.model as string;
    if (this.openaiClient === null) {
      const apiKeyEnv = backendCfg.api_key_env;
      const apiKey = backendCfg.api_key;
      if (apiKeyEnv && !apiKey) {
        await this.safeSendJson({ type: "error", message: `${apiKeyEnv} env var not set.` });
        return "";
      }
      this.openaiClient = new OpenAI({ apiKey: apiKey || "dummy", ...(backendCfg.base_url ? { baseURL: backendCfg.base_url } : {}) });
    }

    const sys = buildTranslationSystemInstruction(this.targetLang, this.sourceLang, this.scene, this.glossary);
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [{ role: "system", content: sys }];
    for (const [s, d] of history) {
      messages.push({ role: "user", content: `Translate: ${s}` });
      messages.push({ role: "assistant", content: d });
    }
    messages.push(...closingTurns(text, isPartial, this.draftOf(sid)));

    let attempts = 0;
    const maxAttempts = 2;
    for (;;) {
      attempts += 1;
      const full: string[] = [];
      try {
        const stream = await this.openaiClient.chat.completions.create(
          { model, messages, max_tokens: 512, stream: true },
          signal ? { signal } : undefined,
        );
        for await (const event of stream) {
          if (!event.choices || event.choices.length === 0) continue;
          const delta = event.choices[0].delta?.content || "";
          if (delta) {
            if (metrics.firstChunkAt === null) metrics.firstChunkAt = monotonic();
            full.push(delta);
            await this.safeSendJson({ type: "translation", sid, rev, text: delta });
          }
        }
        return full.join("").trim();
      } catch (e) {
        if (signal?.aborted) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        if (this.isRetryable(msg) && attempts < maxAttempts) {
          log.warning(`openai sid=${sid} transient error, retrying in 3s: ${msg.slice(0, 120)}`);
          await sleep(3.0);
          continue;
        }
        throw e;
      }
    }
  }

  private async translateOneClaudePaired(
    sid: number,
    rev: number,
    text: string,
    history: Array<[string, string]>,
    prevSrc: string,
    prevDst: string,
    metrics: Metrics,
  ): Promise<{ curr: string; prevRevised: string | null }> {
    if (this.claude === null) return { curr: "", prevRevised: null };
    const backendCfg = this.backendCfg;
    if (!backendCfg || backendCfg.sdk !== "anthropic") return { curr: "", prevRevised: null };
    const model = backendCfg.model as string;

    const sys = buildPairedTranslationSystemInstruction(this.targetLang, this.sourceLang, this.scene, this.glossary);
    const messages: Anthropic.MessageParam[] = [];
    for (const [s, d] of history) {
      messages.push({ role: "user", content: `Translate: ${s}` });
      messages.push({ role: "assistant", content: d });
    }
    messages.push({ role: "user", content: `Previous source: ${prevSrc}\nPrevious translation: ${prevDst}\nNew source: ${text}` });

    let attempts = 0;
    const maxAttempts = 2;
    let parser = new PairedStreamParser();
    for (;;) {
      attempts += 1;
      parser = new PairedStreamParser();
      try {
        const params: Anthropic.MessageStreamParams = {
          model,
          max_tokens: 512,
          system: sys,
          messages,
          ...anthropicLeastThinking(model),
          cache_control: { type: "ephemeral" },
        };
        const stream = this.claude.messages.stream(params);
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            const chunkText = event.delta.text;
            if (!chunkText) continue;
            const emit = parser.feed(chunkText);
            if (emit) {
              if (metrics.firstChunkAt === null) metrics.firstChunkAt = monotonic();
              await this.safeSendJson({ type: "translation", sid, rev, text: emit });
            }
          }
        }
        break;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (this.isRetryable(msg) && attempts < maxAttempts) {
          log.warning(`claude paired sid=${sid} transient error, retrying in 3s: ${msg.slice(0, 120)}`);
          await sleep(3.0);
          continue;
        }
        throw e;
      }
    }

    const parsed = parser.finalize();
    let curr = parsed.curr.trim();
    const prevOut = (parsed.prev ?? "").trim();
    const decision = parsed.decision ?? "";

    // Fallback when paired returned no usable CURR (garbled/fragment input):
    // retry with the simpler non-paired prompt so the user always gets output.
    if (!curr) {
      log.warning(`paired sid=${sid} returned empty CURR — falling back to non-paired. raw response head: ${JSON.stringify(parser.full.slice(0, 300))}`);
      curr = await this.translateOneClaude(sid, rev, text, history, false, metrics);
      return { curr: curr.trim(), prevRevised: null };
    }

    // Treat as a revision only when the model explicitly says revise AND the
    // text actually differs. KEEP + drifted text is a no-op (avoid flicker).
    let prevRevised: string | null = null;
    if (decision === "revise" && prevOut && prevOut !== prevDst) {
      prevRevised = prevOut;
    } else if (decision !== "revise" && prevOut && prevOut !== prevDst) {
      log.info(`paired sid=${sid} decision=keep but PREV drifted; ignoring (orig=${JSON.stringify(prevDst.slice(0, 40))} got=${JSON.stringify(prevOut.slice(0, 40))})`);
    }
    return { curr, prevRevised };
  }

  private buildClaudeMessages(history: Array<[string, string]>, text: string, isPartial: boolean, draft: PartialDraft | null): Anthropic.MessageParam[] {
    const messages: Anthropic.MessageParam[] = [];
    for (const [s, d] of history) {
      messages.push({ role: "user", content: `Translate: ${s}` });
      messages.push({ role: "assistant", content: d });
    }
    messages.push(...closingTurns(text, isPartial, draft));
    return messages;
  }

  // Same transient-error policy as the Python translate paths.
  private isRetryable(msg: string): boolean {
    const ml = msg.toLowerCase();
    return (
      msg.includes("429") ||
      ml.includes("rate_limit") ||
      ml.includes("overloaded") ||
      msg.includes("502") ||
      msg.includes("503") ||
      msg.includes("504") ||
      ml.includes("bad gateway") ||
      ml.includes("service unavailable") ||
      ml.includes("gateway timeout")
    );
  }
}
