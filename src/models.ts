// Managed model downloads: the speech models from Hugging Face (HF_ENDPOINT)
// into quickasr's model cache, and the translation models (MT_ENDPOINT) into
// DATA_DIR/models/. Each file streams
// into <name>.part and is renamed into place only after its size (and sha256,
// where published) checks out. Speech models resume with a Range request; the
// small zstd translation files start over. Job state is in memory; the UI
// polls GET /api/models while a download runs.

import { createHash, type Hash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

import { DATA_DIR, QWEN_MODELS, QWEN_MODELS_DIR, qwenDefaultDevice, qwenDevices, qwenLegacyDirs, qwenLegacyInUse, qwenLegacyUnused, qwenManagedDir, qwenModel, qwenModelDir, qwenModelReady, qwenModelWarming, qwenUnavailable, resolveConfig, warmupQwenModel, type QwenModel } from "./config.js";
import { mtModelById, mtModelDir, mtModelId, mtModelReady, mtRoute } from "./mt.js";
import { MT_MODELS, MT_RECORDS_URL, type MtModel } from "./mt-models.js";
import { log } from "./util.js";

// Headroom kept free on the disk beyond the bytes still to download.
const DISK_MARGIN_BYTES = 200 * 1024 * 1024;

interface DownloadFile {
  name: string;
  size: number;
  sha256?: string;
  url: string;
  record?: string;
}

interface Download {
  id: string;
  label: string;
  dir: string;
  files: DownloadFile[];
  zstd: boolean;
  ready: () => boolean;
}

function qwenDownload(id: string): Download | null {
  const m = qwenModel(id);
  if (!m || m.envDir) return null;
  return {
    id: m.id,
    label: `${m.repo}@${m.revision.slice(0, 8)}`,
    dir: qwenManagedDir(m),
    files: m.files.map((f) => ({ ...f, url: `${resolveConfig().mirrors.hf}/${m.repo}/resolve/${m.revision}/${f.name}` })),
    zstd: false,
    ready: () => qwenModelReady(m),
  };
}

function mtDownload(m: MtModel): Download {
  const mirror = resolveConfig().mirrors.mt;
  return {
    id: mtModelId(m),
    label: `firefox-translations ${m.from}-${m.to} ${m.version}`,
    dir: mtModelDir(m),
    files: m.files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256, url: `${mirror}/${f.path}`, record: f.record })),
    zstd: true,
    ready: () => mtModelReady(m),
  };
}

function findDownload(id: string): Download | null {
  const mt = mtModelById(id);
  return mt ? mtDownload(mt) : qwenDownload(id);
}

interface Job {
  abort: AbortController;
  done: number;
}
const jobs = new Map<string, Job>();
const lastError = new Map<string, string>();
// Of those, the ones the page explains itself: the server can't be reached, or
// the connection broke off. host: who was asked.
type NetError = { kind: "connect" | "interrupted"; host: string };
const lastNetError = new Map<string, NetError>();

// fetch() only says "fetch failed" or "terminated"; the reason is in the cause.
function netError(e: unknown, url: string): (NetError & { detail: string }) | null {
  if (!(e instanceof TypeError) || !/^(fetch failed|terminated)$/.test(e.message)) return null;
  const cause = e.cause as { code?: unknown; message?: unknown } | undefined;
  return {
    kind: e.message === "terminated" ? "interrupted" : "connect",
    host: new URL(url).host,
    detail: [e.message, cause?.code, cause?.message].filter(Boolean).join(": "),
  };
}

function fileSize(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

function totalSize(d: { files: Array<{ size: number }> }): number {
  return d.files.reduce((n, f) => n + f.size, 0);
}

// Bytes already on disk: finished files plus any resumable .part.
function bytesOnDisk(d: Download): number {
  return d.files.reduce((n, f) => {
    const done = fileSize(join(d.dir, f.name));
    if (done === f.size) return n + done;
    return n + (d.zstd ? 0 : Math.min(fileSize(join(d.dir, `${f.name}.part`)), f.size));
  }, 0);
}

export type ModelState = "absent" | "downloading" | "ready" | "error" | "missing";

function managedState(d: Download): { state: ModelState; done: number; error?: string; net_error?: NetError } {
  const job = jobs.get(d.id);
  let state: ModelState;
  if (job) state = "downloading";
  else if (d.ready()) state = "ready";
  else if (lastError.has(d.id)) state = "error";
  else state = "absent";
  return { state, done: job ? job.done : bytesOnDisk(d), error: lastError.get(d.id), net_error: lastNetError.get(d.id) };
}

// A model from an earlier livesub that is still in use: ready, at the size it
// takes on disk, with the state of the GGUF download that would replace it
// where that is worth it.
function legacyEntry(m: QwenModel, d: Download) {
  const old = qwenLegacyInUse(m);
  if (!old) return null;
  const size = old.files.reduce((n, f) => n + fileSize(join(old.dir, f)), 0);
  const job = jobs.get(d.id);
  const error = lastError.get(d.id);
  const state: ModelState = job ? "downloading" : error ? "error" : "absent";
  const update = { state, size: totalSize(d), done: job ? job.done : bytesOnDisk(d), error, net_error: lastNetError.get(d.id) };
  return { size, state: "ready" as ModelState, done: size, ...(old.update || job ? { update } : {}) };
}

function dirSize(dir: string): number {
  try {
    return readdirSync(dir, { recursive: true }).reduce<number>((n, f) => {
      const st = statSync(join(dir, String(f)));
      return n + (st.isFile() ? st.size : 0);
    }, 0);
  } catch {
    return 0; // being deleted
  }
}

// Deletes an earlier livesub's files of a model that no longer uses them.
export function deleteOldFiles(id: string): string | null {
  const q = qwenModel(id);
  if (!q) return `unknown model ${JSON.stringify(id)}`;
  if (jobs.has(id)) return "download in progress; cancel it first";
  removeLegacy(q);
  return null;
}

function mtEntry(m: MtModel) {
  const d = mtDownload(m);
  return { id: d.id, from: m.from, to: m.to, size: totalSize(d), dir: d.dir, managed: true, ...managedState(d) };
}

export function listModels() {
  const unavailable = qwenUnavailable();
  return {
    available: !unavailable,
    unavailable_kind: unavailable?.kind,
    unavailable_reason: unavailable?.reason,
    asr_dir: QWEN_MODELS_DIR,
    mt_dir: join(DATA_DIR, "models"),
    // What the per-model device picker offers.
    devices: unavailable ? [] : qwenDevices(),
    models: QWEN_MODELS.map((m) => {
      const base = {
        id: m.id,
        label: m.label,
        size: totalSize(m),
        dir: qwenModelDir(m),
        device: unavailable ? "cpu" : qwenDefaultDevice(m),
        warming: qwenModelWarming(m.id),
      };
      if (m.envDir) {
        const state: ModelState = qwenModelReady(m) ? "ready" : "missing";
        return { ...base, managed: false, env: m.envName, state, done: 0 };
      }
      const d = qwenDownload(m.id)!;
      const old_size = qwenLegacyUnused(m).reduce((n, dir) => n + dirSize(dir), 0);
      return { ...base, managed: true, old_size, ...(legacyEntry(m, d) ?? managedState(d)) };
    }),
    // Only those on disk or downloading; the rest come via /api/mt-route.
    mt: MT_MODELS.map(mtEntry).filter((e) => e.state !== "absent" || e.done > 0),
  };
}

export function mtRouteModels(from: string, to: string) {
  return mtRoute(from, to)?.map(mtEntry) ?? null;
}

// quickasr's own lock on a model dir in its cache: a file with the pid of the
// process downloading there. Both write the same .part files, so livesub takes
// it too. A lock whose process is gone is taken over, as quickasr does.
const lockPath = (d: Download) => join(d.dir, ".download.lock");

function lockedByOther(d: Download): boolean {
  let pid: number;
  let age: number;
  try {
    age = Date.now() - statSync(lockPath(d)).mtimeMs;
    pid = Number.parseInt(readFileSync(lockPath(d), "utf8"), 10);
  } catch {
    return false; // no lock
  }
  if (pid === process.pid) return false; // left by a run that had our pid
  if (!(pid > 0)) return age < 10_000; // just created, the pid not written yet
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function takeLock(d: Download): string | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath(d), `${process.pid}\n`, { flag: "wx" });
      return null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return `cannot write to ${d.dir}: ${e instanceof Error ? e.message : String(e)}`;
      if (lockedByOther(d)) return LOCKED;
      rmSync(lockPath(d), { force: true });
    }
  }
  return LOCKED;
}

const LOCKED = "quickasr is already downloading this model; try again when it is done";

// Kick off a download in the background. Returns an error message when it
// can't start; progress and failures are reported through listModels().
export function startDownload(id: string): string | null {
  const d = findDownload(id);
  if (!d) {
    const q = qwenModel(id);
    return q?.envDir ? `${q.envName} is set; that model dir is managed outside livesub` : `unknown model ${JSON.stringify(id)}`;
  }
  if (jobs.has(id)) return null;
  const q = qwenModel(id);
  const updating = Boolean(q && qwenLegacyInUse(q)?.update);
  if (d.ready() && !updating) return null;

  try {
    mkdirSync(d.dir, { recursive: true });
  } catch (e) {
    return `cannot create ${d.dir}: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (!d.zstd) {
    const err = takeLock(d);
    if (err) return err;
  }
  const unlock = () => {
    if (!d.zstd) rmSync(lockPath(d), { force: true });
  };
  const done = bytesOnDisk(d);
  const need = totalSize(d) - done;
  try {
    const fs = statfsSync(d.dir);
    const free = fs.bavail * fs.bsize;
    if (free < need + DISK_MARGIN_BYTES) {
      unlock();
      return `not enough disk space in ${d.dir}: need ${(need / 1e9).toFixed(1)} GB, ${(free / 1e9).toFixed(1)} GB free`;
    }
  } catch {
    /* statfs unsupported here — let the write fail instead */
  }

  const job: Job = { abort: new AbortController(), done };
  jobs.set(id, job);
  lastError.delete(id);
  log.info(`model download started: ${d.label} -> ${d.dir}`);
  void (async () => {
    try {
      for (const f of d.files) await downloadFile(d, f, job);
      log.info(`model download finished: ${d.id}`);
      if (q && updating) removeLegacy(q);
      if (q) void warmupQwenModel(q);
    } catch (e) {
      if (job.abort.signal.aborted) {
        log.info(`model download cancelled: ${d.id}`);
      } else {
        const net = netError(e, d.files[0].url);
        const msg = net?.detail ?? (e instanceof Error ? e.message : String(e));
        lastError.set(id, msg);
        if (net) lastNetError.set(id, { kind: net.kind, host: net.host });
        else lastNetError.delete(id);
        log.error(`model download failed: ${d.id}: ${msg}`);
      }
    } finally {
      unlock();
      jobs.delete(id);
    }
  })();
  return null;
}

// The files an update replaced. Windows won't delete them under a running
// session: tried again until it has ended.
function removeLegacy(q: QwenModel): void {
  try {
    for (const dir of qwenLegacyUnused(q)) rmSync(dir, { recursive: true, force: true });
    log.info(`old model files deleted: ${q.id}`);
  } catch (e) {
    log.info(`old model files of ${q.id} not deleted yet: ${e instanceof Error ? e.message : String(e)}`);
    setTimeout(() => removeLegacy(q), 60_000).unref();
  }
}

async function downloadFile(d: Download, f: DownloadFile, job: Job): Promise<void> {
  const dest = join(d.dir, f.name);
  if (fileSize(dest) === f.size) return;
  const part = `${dest}.part`;
  // A compressed file can't resume mid-stream: drop what's there.
  let start = d.zstd ? 0 : fileSize(part);
  if (start > f.size) {
    rmSync(part, { force: true });
    job.done -= f.size;
    start = 0;
  }

  let hash: Hash | null = null;
  if (start < f.size || d.zstd) {
    let res = await fetch(f.url, {
      headers: start > 0 ? { Range: `bytes=${start}-` } : {},
      signal: job.abort.signal,
    });
    if (res.status === 404 && f.record) res = await fetchMovedAttachment(f, job.abort.signal);
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} fetching ${f.name}`);
    // 200 to a Range request means the server sent the whole file: start over.
    const append = start > 0 && res.status === 206;
    if (start > 0 && !append) {
      job.done -= start;
      start = 0;
    }
    if (f.sha256) hash = await hashPrefix(append ? part : null, job.abort.signal);
    const h = hash;
    const counted = job.done;
    try {
      await pipeline(
        Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>),
        d.zstd ? createZstdDecompress() : new PassThrough(),
        async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            h?.update(chunk);
            job.done += chunk.length;
            yield chunk;
          }
        },
        createWriteStream(part, { flags: append ? "a" : "w" }),
        { signal: job.abort.signal },
      );
    } catch (e) {
      if (d.zstd) {
        job.done = counted;
        rmSync(part, { force: true });
      }
      throw e;
    }
  } else if (f.sha256) {
    hash = await hashPrefix(part, job.abort.signal);
  }

  const got = fileSize(part);
  if (got !== f.size) {
    if (d.zstd) rmSync(part, { force: true });
    throw new Error(`${f.name}: got ${got} bytes, expected ${f.size}`);
  }
  if (f.sha256 && hash) {
    const digest = hash.digest("hex");
    if (digest !== f.sha256) {
      rmSync(part, { force: true });
      job.done -= f.size;
      throw new Error(`${f.name}: checksum mismatch (deleted, retry to download again)`);
    }
  }
  renameSync(part, dest);
}

// Attachment paths change when Mozilla republishes a record: look up the new
// one, valid only if the hash is unchanged.
async function fetchMovedAttachment(f: DownloadFile, signal: AbortSignal): Promise<Response> {
  const res = await fetch(`${MT_RECORDS_URL}/${f.record}`, { signal });
  if (!res.ok) throw new Error(`${f.name}: gone upstream (HTTP ${res.status}); a newer livesub may have it`);
  const rec = ((await res.json()) as { data: { decompressedHash: string; attachment: { location: string } } }).data;
  if (rec.decompressedHash !== f.sha256) throw new Error(`${f.name}: updated upstream; a newer livesub may have it`);
  log.info(`model file moved upstream: ${f.name} -> ${rec.attachment.location}`);
  return fetch(`${resolveConfig().mirrors.mt}/${rec.attachment.location}`, { signal });
}

// A sha256 primed with the bytes already in `part` (for a resumed download).
async function hashPrefix(part: string | null, signal: AbortSignal): Promise<Hash> {
  const hash = createHash("sha256");
  if (part) {
    for await (const chunk of createReadStream(part, { signal })) hash.update(chunk as Buffer);
  }
  return hash;
}

// Stop a running download; a speech model's .part files stay so the next start resumes.
export function cancelDownload(id: string): void {
  jobs.get(id)?.abort.abort();
}

export function deleteModel(id: string): string | null {
  const d = findDownload(id);
  if (!d) {
    const q = qwenModel(id);
    return q?.envDir ? `${q.envName} is set; that model dir is managed outside livesub` : `unknown model ${JSON.stringify(id)}`;
  }
  if (jobs.has(id)) return "download in progress; cancel it first";
  if (qwenModelWarming(id)) return "the GPU is being prepared for this model; try again in a moment";
  const q = qwenModel(id);
  if (q) {
    // quickasr's directory: only the model's own files.
    if (lockedByOther(d)) return LOCKED;
    for (const f of d.files) {
      rmSync(join(d.dir, f.name), { force: true });
      rmSync(join(d.dir, `${f.name}.part`), { force: true });
    }
    rmSync(lockPath(d), { force: true });
    try {
      rmdirSync(d.dir);
    } catch {
      /* not there, or holds something else */
    }
    // And earlier downloads, which would otherwise be used again.
    for (const dir of qwenLegacyDirs(q)) rmSync(dir, { recursive: true, force: true });
  } else {
    rmSync(d.dir, { recursive: true, force: true });
  }
  lastError.delete(id);
  log.info(`model deleted: ${d.id}`);
  return null;
}
