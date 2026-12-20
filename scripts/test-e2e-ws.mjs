// End-to-end check of a cloud ASR path through the real server: connect to
// /ws like the browser does, send the config frame, stream 16 kHz mono PCM at
// realtime, and print every transcript/session event, then each sentence with
// its translation and when (audio seconds) the source and translation closed.
//
// Usage: node scripts/test-e2e-ws.mjs [16k-mono .wav or .raw]   (server must be running)
// Env: ASR=gemini (default) | gemini-translate | ...   TR=none (default) | gemini-live | ...
//      TARGET="Chinese (Simplified)"   SRC=auto   PORT=1222   QUIET=1 (only the summary)
//      Local ASR: DEVICE=cpu (default) | a GPU name   CHUNK=2 (--stream-chunk-sec)

import { readFileSync } from "node:fs";
import WebSocket from "ws";

const PATH = process.argv[2] ?? "/tmp/test16k.wav";
const raw = readFileSync(PATH);
const pcm = PATH.endsWith(".raw") ? raw : raw.subarray(44); // 16k mono s16le payload
const quiet = Boolean(process.env.QUIET);
console.log(`streaming ${(pcm.length / 32000).toFixed(1)}s of audio at realtime`);

const ws = new WebSocket(`ws://127.0.0.1:${process.env.PORT ?? 1222}/ws`);
const sents = new Map();
const sent = (sid) => {
  if (!sents.has(sid)) sents.set(sid, { src: "", dst: "", srcAt: null, dstAt: null });
  return sents.get(sid);
};
let off = 0;
const at = () => +(off / 32000).toFixed(1);
const errors = [];

ws.on("open", () => {
  ws.send(
    JSON.stringify({
      type: "config",
      asr_backend: process.env.ASR ?? "gemini",
      translate_backend: process.env.TR ?? "none",
      source_lang: process.env.SRC ?? "auto",
      target_lang: process.env.TARGET ?? "Chinese (Simplified)",
      scene: "",
      glossary: "",
      qwen_device: process.env.DEVICE ?? "cpu",
      qwen_chunk_sec: Number(process.env.CHUNK ?? 2),
    }),
  );
  // 100 ms frames, realtime pacing — same shape as the browser worklet feed.
  const FRAME = 3200;
  const t0 = Date.now();
  const tick = () => {
    if (off >= pcm.length) {
      // Leave time for the trailing sentence flush before hanging up.
      setTimeout(() => ws.close(), 8000);
      return;
    }
    ws.send(pcm.subarray(off, off + FRAME));
    off += FRAME;
    setTimeout(tick, Math.max(0, t0 + (off / 32000) * 1000 - Date.now()));
  };
  tick();
});

ws.on("message", (d) => {
  const m = JSON.parse(d.toString());
  if (m.type === "transcript") {
    sent(m.sid).src += m.text;
    if (!quiet) process.stdout.write(m.text.replace(/\n/g, " "));
  } else if (m.type === "transcript_replace") {
    sent(m.sid).src = m.text;
  } else if (m.type === "transcript_done") {
    sent(m.sid).srcAt = at();
  } else if (m.type === "translation_revision") {
    const s = sent(m.sid);
    s.rev = m.rev;
    s.pending = "";
  } else if (m.type === "translation") {
    const s = sent(m.sid);
    if (m.rev === s.rev) s.pending += m.text;
  } else if (m.type === "translation_done") {
    const s = sent(m.sid);
    if (m.rev === s.rev && m.ok !== false) s.dst = s.pending;
    if (m.final) s.dstAt = at();
  } else if (m.type === "error") {
    errors.push(m.message);
    console.log(`\n[error] ${m.message}`);
  } else if (m.type !== "audio_stats" && !quiet) {
    console.log(`\n[evt @${at()}s] ${JSON.stringify(m).slice(0, 200)}`);
  }
});

ws.on("close", (code, reason) => {
  console.log(`\n\n===== SENTENCES (closed ${code} ${reason}) =====`);
  for (const [sid, s] of [...sents].sort((a, b) => a[0] - b[0])) {
    console.log(`#${sid} src@${s.srcAt ?? "-"} tr@${s.dstAt ?? "-"}\n  ${s.src}\n  ${s.dst}`);
  }
  const done = [...sents.values()].filter((s) => s.srcAt != null);
  const lag = done.filter((s) => s.dstAt != null).map((s) => s.dstAt - s.srcAt).sort((a, b) => a - b);
  console.log(
    `\nsentences ${done.length}, translated ${done.filter((s) => s.dst).length}, ` +
      `empty ${done.filter((s) => s.dstAt != null && !s.dst).length}, ` +
      `tr after src p50 ${lag[Math.floor(lag.length / 2)] ?? "-"}s max ${lag.at(-1) ?? "-"}s, errors ${errors.length}`,
  );
  process.exit(0);
});
ws.on("error", (e) => {
  console.error("ws error:", e.message);
  process.exit(1);
});
