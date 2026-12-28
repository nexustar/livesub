// Configuration + backend registry — env constants read once at start, and
// the settings a session picks up when it starts (resolveConfig: API keys,
// model names, endpoints, the translate backends incl. livesub.toml).
// Two path anchors: user config (.env / livesub.toml) resolves against the
// working directory, bundled assets (static/) against the package root — see
// ROOT and PKG_DIR below.

import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv, parse as parseDotenv } from "dotenv";
import { parse as parseToml } from "smol-toml";
import { MT_BASE_URL } from "./mt-models.js";
import { log } from "./util.js";

const HERE = dirname(fileURLToPath(import.meta.url)); // .../src (dev) or .../dist (built)
// Bundled assets (static/) sit next to the code — repo root in dev, package root
// once installed (src/ and dist/ are each one level below their root).
const PKG_DIR = dirname(HERE);
// User config (.env / livesub.toml / relative model paths) resolves from the
// current working directory, so an installed `livesub` reads the .env where it's
// launched — not from inside node_modules. Overridable via LIVESUB_CONFIG_DIR.
export const ROOT = process.env.LIVESUB_CONFIG_DIR || process.cwd();
const ENV_FILE = join(ROOT, ".env");
const TOML_FILE = join(ROOT, "livesub.toml");
// The environment livesub was started with; what it sets wins over .env.
const START_ENV: Record<string, string | undefined> = { ...process.env };
loadDotenv({ path: ENV_FILE });

function env(key: string, def = ""): string {
  const v = process.env[key];
  return v === undefined ? def : v;
}

// Fail fast on a non-numeric env value, matching Python's float(os.environ[...])
// which raises at import rather than silently yielding NaN at runtime.
function envFloat(key: string, def: string): number {
  const raw = env(key, def);
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) {
    throw new Error(`env ${key} must be a number, got ${JSON.stringify(raw)}`);
  }
  return n;
}

// Resolve a possibly-relative path against ROOT (the config dir). Relative
// model/dir paths in .env are taken relative to where livesub is launched —
// the same directory .env itself is read from — not the package install dir.
export function resolveRel(p: string): string {
  if (!p) return p;
  return isAbsolute(p) ? p : join(ROOT, p);
}

// Server VAD threshold for DashScope (range 0-1, lower = catch quieter speech,
// higher = need louder audio). Alibaba documents 0.2; 0.5 is our empirical
// default — tune per environment.
export const DASHSCOPE_VAD_THRESHOLD = envFloat("DASHSCOPE_VAD_THRESHOLD", "0.5");

// ISO-639-1 codes for the source-language hint passed to cloud ASR backends
// (openai-realtime, qwen-cloud). Covers the 11 languages that
// qwen3-asr-flash-realtime supports — the smallest superset across
// hint-accepting backends. Keys are lowercased natural-language names matching
// the frontend <select> values. Unknown keys fall through (pass-through).
export const SOURCE_LANG_ISO: Record<string, string> = {
  chinese: "zh",
  english: "en",
  japanese: "ja",
  korean: "ko",
  spanish: "es",
  french: "fr",
  german: "de",
  italian: "it",
  portuguese: "pt",
  arabic: "ar",
  russian: "ru",
};

export type TranslateSdk = "anthropic" | "openai" | "gemini" | "gemini-live" | "bergamot" | "none";

// A translator backend: which SDK to talk to, what model, and where to point.
// Users add their own via livesub.toml (same schema, sdk anthropic or openai).
export interface TranslateBackend {
  id: string;
  label: string;
  sdk: TranslateSdk;
  model: string | null;
  api_key_env?: string;
  base_url?: string;
  // The key api_key_env names, as resolved; never sent to a client.
  api_key?: string;
}

// A service livesub calls: one of the built-in ones (BUILTIN_PROVIDERS), or
// one the user added (an OpenAI- or Anthropic-compatible endpoint).
export type ProviderApi = "anthropic" | "openai" | "gemini" | "dashscope";
export type BuiltinProviderId = "anthropic" | "deepseek" | "gemini" | "openai" | "dashscope";
export interface Provider {
  id: string;
  label: string;
  api: ProviderApi;
  builtin: boolean;
  // Built-in: the variable that can hold its key.
  key_env?: string;
  // The key to use: empty when there is none or the service is switched off.
  key: string;
  // The key that is set, whether or not the service is on.
  stored_key: string;
  // Off: nothing of this service is offered, its key stays.
  enabled: boolean;
  // Where the key came from: saved in the desktop app, the environment or
  // .env, or livesub.toml.
  key_source: "settings" | "env" | "file" | null;
  base_url?: string;
  // The user's choices, by model name: true adds a model to the translate
  // list, false takes a default one off it.
  models: Record<string, boolean>;
}

// What the user configures: livesub.toml ([providers.<id>], [mirrors]), and
// in the desktop app what its Services tab saved (applySettings; it wins).
export interface ProviderSettings {
  label?: string;
  api?: "openai" | "anthropic";
  base_url?: string;
  api_key?: string;
  api_key_env?: string;
  models?: Record<string, boolean>;
  enabled?: boolean;
}
export interface Settings {
  providers: Record<string, ProviderSettings>;
  mirrors: { hf?: string; mt?: string };
}

interface BuiltinProvider {
  id: BuiltinProviderId;
  label: string;
  api: ProviderApi;
  key_env: string;
  base_url?: string;
  // An older variable that overrides base_url.
  base_url_env?: string;
  // Where to get a key.
  key_url: string;
  // What a key is used for, shown in the Services tab.
  uses: string;
}

// In the order their backends are listed.
const BUILTIN_PROVIDERS: BuiltinProvider[] = [
  { id: "anthropic", label: "Anthropic", api: "anthropic", key_env: "ANTHROPIC_API_KEY", key_url: "https://console.anthropic.com/settings/keys", uses: "Translation (Claude) and web search" },
  {
    id: "deepseek",
    label: "DeepSeek",
    api: "anthropic",
    key_env: "DEEPSEEK_API_KEY",
    base_url: "https://api.deepseek.com/anthropic",
    base_url_env: "DEEPSEEK_BASE_URL",
    key_url: "https://platform.deepseek.com/api_keys",
    uses: "Translation and web search",
  },
  { id: "gemini", label: "Google Gemini", api: "gemini", key_env: "GEMINI_API_KEY", key_url: "https://aistudio.google.com/apikey", uses: "Speech-to-text, translation and web search" },
  { id: "openai", label: "OpenAI", api: "openai", key_env: "OPENAI_API_KEY", key_url: "https://platform.openai.com/api-keys", uses: "Speech-to-text (OpenAI Realtime); translation with a model you add" },
  // DashScope Qwen3-ASR-Flash-Realtime — Alibaba's cloud-hosted Qwen ASR. Two
  // regions: international (Singapore) at dashscope-intl, mainland China at
  // dashscope. International by default.
  {
    id: "dashscope",
    label: "Alibaba Cloud Model Studio",
    api: "dashscope",
    key_env: "DASHSCOPE_API_KEY",
    base_url: "wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime",
    base_url_env: "DASHSCOPE_BASE_URL",
    key_url: "https://modelstudio.console.alibabacloud.com/?tab=model#/api-key",
    uses: "Speech-to-text (Qwen ASR)",
  },
];

const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export function builtinProvider(id: string): BuiltinProvider | null {
  return BUILTIN_PROVIDERS.find((p) => p.id === id) ?? null;
}

// What a session runs on. Resolved when a session starts and for each API
// request, so a change needs no server restart; a running session keeps the
// one it started with.
export interface RuntimeConfig {
  providers: Record<BuiltinProviderId, Provider> & Record<string, Provider>;
  models: {
    geminiAsr: string;
    geminiTranslate: string;
    geminiLiveTranslate: string;
    openaiRealtime: string;
    dashscopeRealtime: string;
  };
  // Dropdown order: each service's default models, then the ones the user
  // added, local and none, then livesub.toml's [[translate]] entries.
  translate: TranslateBackend[];
  // /api/hints (scene-seed -> glossary research): one backend per search
  // engine, picked in the UI. hintsDefault (HINTS_BACKEND) names the default;
  // "auto" takes the first available, in this order.
  hints: HintsBackend[];
  hintsDefault: string;
  // Model downloads: Hugging Face (or a mirror such as https://hf-mirror.com
  // where huggingface.co is slow or blocked) and Firefox's CDN for the local
  // translation models (or a mirror of it).
  mirrors: { hf: string; mt: string };
  // Per service, the models on the translate list without the user picking
  // them (defaultModels).
  defaults: Record<string, Array<{ id: string; label: string; model: string }>>;
  // The desktop app manages the settings (its Services tab can change them).
  managed: boolean;
}

export const MIRROR_DEFAULTS = { hf: "https://huggingface.co", mt: MT_BASE_URL };

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

// Settings as written by a person or sent by the desktop app: keep what is
// well-formed, say what was dropped.
export function parseSettings(data: unknown, where: string): Settings {
  const out: Settings = { providers: {}, mirrors: {} };
  const d = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const providers = (typeof d.providers === "object" && d.providers !== null ? d.providers : {}) as Record<string, unknown>;
  for (const [id, raw] of Object.entries(providers)) {
    if (!PROVIDER_ID.test(id) || typeof raw !== "object" || raw === null) {
      log.warning(`${where}: skipping provider ${JSON.stringify(id)} (the id takes lowercase letters, digits, - and _)`);
      continue;
    }
    const e = raw as Record<string, unknown>;
    const p: ProviderSettings = {};
    const label = str(e.label);
    const base_url = str(e.base_url);
    const api_key = str(e.api_key);
    const api_key_env = str(e.api_key_env);
    if (label) p.label = label;
    if (base_url) p.base_url = base_url.replace(/\/+$/, "");
    if (api_key) p.api_key = api_key;
    if (api_key_env) p.api_key_env = api_key_env;
    if (e.api === "openai" || e.api === "anthropic") p.api = e.api;
    if (typeof e.enabled === "boolean") p.enabled = e.enabled;
    // models = ["a", "b"] (all on) or { a = true, b = false }.
    if (Array.isArray(e.models)) p.models = Object.fromEntries(e.models.filter((m) => str(m)).map((m) => [String(m).trim(), true]));
    else if (typeof e.models === "object" && e.models !== null) {
      p.models = Object.fromEntries(Object.entries(e.models).filter(([k, v]) => k.trim() && typeof v === "boolean").map(([k, v]) => [k.trim(), v as boolean]));
    }
    if (!builtinProvider(id) && !(p.api && p.base_url)) {
      log.warning(`${where}: skipping provider ${JSON.stringify(id)}: a service of your own needs api ("openai" or "anthropic") and base_url`);
      continue;
    }
    out.providers[id] = p;
  }
  const mirrors = (typeof d.mirrors === "object" && d.mirrors !== null ? d.mirrors : {}) as Record<string, unknown>;
  const hf = str(mirrors.hf);
  const mt = str(mirrors.mt);
  if (hf) out.mirrors.hf = hf;
  if (mt) out.mirrors.mt = mt;
  return out;
}

// livesub.toml (config dir, see ROOT), if present: [providers.<id>] and
// [mirrors], plus the older [[translate]] list, each entry with
// id/label/sdk/model.
function loadToml(): { settings: Settings; legacy: TranslateBackend[] } {
  const none = { settings: { providers: {}, mirrors: {} }, legacy: [] };
  if (!existsSync(TOML_FILE)) return none;
  let data: unknown;
  try {
    data = parseToml(readFileSync(TOML_FILE, "utf-8"));
  } catch (e) {
    log.error(`livesub.toml parse failed: ${e instanceof Error ? e.message : String(e)}`);
    return none;
  }
  const legacy: TranslateBackend[] = [];
  const entries = (data as { translate?: unknown }).translate;
  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const missing = (["id", "label", "sdk", "model"] as const).filter((k) => !(k in e));
    if (missing.length) {
      log.warning(`livesub.toml: skipping entry missing ${JSON.stringify(missing)}: ${JSON.stringify(e)}`);
      continue;
    }
    if (e.sdk !== "anthropic" && e.sdk !== "openai") {
      log.warning(`livesub.toml: sdk must be 'anthropic' or 'openai', got ${JSON.stringify(e.sdk)} (entry ${JSON.stringify(e.id)})`);
      continue;
    }
    legacy.push(e as unknown as TranslateBackend);
  }
  return { settings: parseSettings(data, "livesub.toml"), legacy };
}

function fileStamp(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}

// From the desktop app (applySettings), over what the files say.
let appSettings: Settings | null = null;
let appSettingsSeq = 0;
export function applySettings(data: unknown): void {
  appSettings = parseSettings(data, "settings");
  appSettingsSeq += 1;
}

let resolved: { stamp: string; config: RuntimeConfig } | null = null;

// The current settings: the start environment, then .env and livesub.toml as
// they are now (re-read only when one of the files changed), and in the
// desktop app what it saved.
export function resolveConfig(): RuntimeConfig {
  const stamp = `${fileStamp(ENV_FILE)}|${fileStamp(TOML_FILE)}|${appSettingsSeq}`;
  if (resolved?.stamp === stamp) return resolved.config;

  let file: Record<string, string> = {};
  try {
    file = parseDotenv(readFileSync(ENV_FILE));
  } catch {
    // no .env
  }
  const get = (key: string, def = ""): string => START_ENV[key] ?? file[key] ?? def;
  const toml = loadToml();
  const app = appSettings ?? { providers: {}, mirrors: {} };

  const providers = {} as RuntimeConfig["providers"];
  const ids = [...BUILTIN_PROVIDERS.map((p) => p.id as string), ...Object.keys({ ...toml.settings.providers, ...app.providers }).filter((id) => !builtinProvider(id))];
  for (const id of ids) {
    const b = builtinProvider(id);
    const t = toml.settings.providers[id] ?? {};
    const a = app.providers[id] ?? {};
    // A key saved in the app, then the environment, then livesub.toml.
    let key = "";
    let key_source: Provider["key_source"] = null;
    const envKey = b ? get(b.key_env) : "";
    const namedKey = t.api_key_env ? get(t.api_key_env) : "";
    if (a.api_key) [key, key_source] = [a.api_key, "settings"];
    else if (envKey) [key, key_source] = [envKey, "env"];
    else if (t.api_key) [key, key_source] = [t.api_key, "file"];
    else if (namedKey) [key, key_source] = [namedKey, "env"];
    // The variable a key is expected in: without a key, the service's models
    // stay off the list. One of the user's own may name none (no key needed).
    const key_env = b?.key_env ?? (t.api_key ? undefined : t.api_key_env);
    const base_url = a.base_url ?? ((b?.base_url_env && get(b.base_url_env)) || t.base_url || b?.base_url);
    const api = b?.api ?? a.api ?? t.api;
    if (!api) continue;
    const enabled = a.enabled ?? t.enabled ?? true;
    providers[id] = {
      id,
      label: b?.label ?? a.label ?? t.label ?? id,
      api,
      builtin: Boolean(b),
      ...(key_env ? { key_env } : {}),
      key: enabled ? key : "",
      stored_key: key,
      enabled,
      key_source,
      ...(base_url ? { base_url } : {}),
      models: { ...t.models, ...a.models },
    };
  }

  const models: RuntimeConfig["models"] = {
    // Dedicated Live-API ASR model, not a dialog model: no system prompt;
    // biasing goes through languageCodes/customVocabulary. The old
    // native-audio default transcribed nothing (VAD on) or garbage (VAD off)
    // on noisy audio.
    geminiAsr: get("GEMINI_ASR_MODEL", "gemini-3.5-transcribe-live"),
    geminiTranslate: get("GEMINI_TRANSLATE_MODEL", "gemini-3.1-flash-lite"),
    // Speech-to-speech translation model: one session gives both the source
    // transcript and its translation (the audio it also speaks is discarded).
    geminiLiveTranslate: get("GEMINI_LIVE_TRANSLATE_MODEL", "gemini-4-live-translate"),
    openaiRealtime: get("OPENAI_REALTIME_MODEL", "gpt-realtime-whisper"),
    dashscopeRealtime: get("DASHSCOPE_REALTIME_MODEL", "qwen3-asr-flash-realtime"),
  };

  // A built-in service needs its key; one of the user's own may have none.
  const via = (p: Provider) => ({
    ...(p.key_env ? { api_key_env: p.key_env } : {}),
    ...(p.key ? { api_key: p.key } : {}),
    ...(p.base_url ? { base_url: p.base_url } : {}),
  });
  const sdkOf = (p: Provider): TranslateSdk => (p.api === "gemini" ? "gemini" : p.api === "openai" ? "openai" : "anthropic");
  const translate: TranslateBackend[] = [];
  const added: TranslateBackend[] = [];
  const defaults = defaultModels(get("DEEPSEEK_TRANSLATE_MODEL", "deepseek-flash"), models.geminiTranslate);
  for (const p of Object.values(providers)) {
    if (p.api === "dashscope" || !p.enabled) continue;
    const own = defaults[p.id] ?? [];
    for (const d of own) {
      if (p.models[d.model] !== false) translate.push({ id: d.id, label: d.label, sdk: sdkOf(p), model: d.model, ...via(p) });
    }
    // The translation the gemini-translate ASR session produces; only offered
    // with that ASR.
    if (p.id === "gemini") translate.push({ id: "gemini-live", label: "Gemini Live Translate (built in)", sdk: "gemini-live", model: null, ...via(p) });
    for (const [name, on] of Object.entries(p.models)) {
      if (on && !own.some((d) => d.model === name)) added.push({ id: `${p.id}/${name}`, label: `${p.label} · ${name}`, sdk: sdkOf(p), model: name, ...via(p) });
    }
  }
  translate.push(
    ...added,
    // After the keyed ones: the default only without an API key.
    { id: "local", label: "Local translation", sdk: "bergamot", model: null },
    { id: "none", label: "None (transcript only)", sdk: "none", model: null },
    ...toml.legacy.map((b) => (b.api_key_env ? { ...b, api_key: get(b.api_key_env) } : b)),
  );

  const hint = (p: Provider) => ({ api_key_env: p.key_env ?? "", api_key: p.key, ...(p.base_url ? { base_url: p.base_url } : {}) });
  const config: RuntimeConfig = {
    providers,
    models,
    translate,
    hints: [
      { id: "gemini", label: "Google Search (Gemini)", sdk: "gemini", model: get("HINTS_GEMINI_MODEL", "gemini-2.5-flash"), ...hint(providers.gemini) },
      // low skips searches it needs.
      { id: "claude", label: "Claude web search", sdk: "anthropic", model: get("HINTS_CLAUDE_MODEL", "claude-sonnet-5-5"), effort: "medium", ...hint(providers.anthropic) },
      // Thinking off skips searches it needs; higher effort is slower.
      { id: "deepseek", label: "DeepSeek web search", sdk: "anthropic", model: "deepseek-flash", effort: "low", ...hint(providers.deepseek) },
    ],
    hintsDefault: get("HINTS_BACKEND", "auto").trim().toLowerCase(),
    mirrors: {
      hf: (app.mirrors.hf ?? get("HF_ENDPOINT", toml.settings.mirrors.hf ?? MIRROR_DEFAULTS.hf)).replace(/\/+$/, ""),
      mt: (app.mirrors.mt ?? get("MT_ENDPOINT", toml.settings.mirrors.mt ?? MIRROR_DEFAULTS.mt)).replace(/\/+$/, ""),
    },
    defaults,
    managed: appSettings !== null,
  };
  resolved = { stamp, config };
  return config;
}

// The models offered once a service has a key, without the user picking any:
// a short list that is known to translate well. Everything else a service has
// is opt-in (Provider.models). Ids are what a client saved as its choice.
function defaultModels(deepseekModel: string, geminiModel: string): Record<string, Array<{ id: string; label: string; model: string }>> {
  return {
    anthropic: [
      { id: "claude-haiku", label: "Claude Haiku", model: "claude-haiku-5-5" },
      { id: "claude-sonnet", label: "Claude Sonnet", model: "claude-sonnet-5-5" },
    ],
    deepseek: [{ id: "deepseek-flash", label: "DeepSeek Flash", model: deepseekModel }],
    gemini: [{ id: "gemini", label: "Gemini", model: geminiModel }],
  };
}

// Available iff (a) no api_key_env declared (keyless / always-on), or (b) the
// key it names is set non-empty.
export function backendAvailable(b: TranslateBackend): boolean {
  return !b.api_key_env || Boolean(b.api_key);
}

// The Services tab: every service with what is set (never the key itself).
export function listProviders(rc: RuntimeConfig) {
  return Object.values(rc.providers).map((p) => {
    const b = builtinProvider(p.id);
    const own = rc.defaults[p.id] ?? [];
    return {
      id: p.id,
      label: p.label,
      api: p.api,
      builtin: p.builtin,
      configured: Boolean(p.stored_key),
      enabled: p.enabled,
      key_source: p.key_source,
      // Enough to tell two keys apart.
      key_hint: p.stored_key.length >= 12 ? p.stored_key.slice(-4) : "",
      key_env: p.key_env ?? null,
      base_url: p.base_url ?? "",
      base_url_default: b?.base_url ?? "",
      key_url: b?.key_url ?? "",
      uses: b?.uses ?? "",
      // Has models to pick for translation.
      translates: p.api !== "dashscope",
      // The models known without asking the service: the default ones and
      // those the user chose. on: listed in the translate dropdown.
      models: [
        ...own.map((d) => ({ name: d.model, label: d.label, default: true, on: p.models[d.model] !== false })),
        ...Object.entries(p.models)
          .filter(([name]) => !own.some((d) => d.model === name))
          .map(([name, on]) => ({ name, label: "", default: false, on })),
      ],
    };
  });
}

// As little thinking as a model allows on every translation call (it inflates
// output tokens / latency), as request fields. Most models take
// thinking {type: "disabled"}. claude-sonnet-5-5 rejects that with a 400 and
// takes {type: "between_tools"}. Opus 5.5 and the Fable / Mythos models can't
// turn thinking off at all (400): leave it out and ask for low effort.
export type AnthropicLeastThinking =
  | { thinking: { type: "disabled" } | { type: "between_tools" } }
  | { output_config: { effort: "low" } };
export function anthropicLeastThinking(model: string): AnthropicLeastThinking {
  if (model.includes("claude-sonnet-5-5")) return { thinking: { type: "between_tools" } };
  if (/claude-(opus-5-5|fable|mythos)/.test(model)) return { output_config: { effort: "low" } };
  return { thinking: { type: "disabled" } };
}

export interface HintsBackend {
  id: string;
  label: string;
  // "anthropic": the web_search server tool (DeepSeek's compatible endpoint
  // runs its own engine behind it). "gemini": google_search grounding.
  sdk: "anthropic" | "gemini";
  model: string;
  api_key_env: string;
  api_key: string;
  base_url?: string;
  // output_config.effort (anthropic SDK).
  effort?: "low" | "medium" | "high";
}

export const DEFAULT_TARGET_LANG = "Chinese (Simplified)";
export const HISTORY_PAIRS = 5;

// Sentence-boundary fallbacks when no .!?。！？ shows up. Lengths are in CJK
// characters, a letter counting half (prompts.ts textUnits):
export const SENTENCE_MAX_CHARS = 50;
export const SENTENCE_IDLE_FLUSH_SEC = 5.0;
// Intra-sentence partial translation pacing (anthropic-/openai-SDK and local backends).
// MIN_NEW_BYTES applies to token streams; a local ASR update is translated as it comes.
export const PARTIAL_HARD_FLOOR_SEC = 0.4;
export const PARTIAL_MIN_NEW_BYTES = 24;
// A smaller change is translated once the line has stood still this long.
export const PARTIAL_SETTLE_SEC = 0.8;

// Gemini interim consumption: hold back the hypothesis tail (in-place rewrites
// cluster in the last ~15 chars; forwarding them eagerly duplicates text) and
// flush the held tail once the hypothesis has been idle this long.
export const GEMINI_INTERIM_HOLDBACK_CHARS = 20;
export const GEMINI_INTERIM_FLUSH_SEC = 1.5;
// gemini-live translation: a sentence's translation closes at most this
// long after its source was cut (see onLiveTranslation; 2.5-3 s scored best
// replaying recorded sessions, 1 s shifted 18% of sentences).
export const LIVE_TR_WINDOW_SEC = 2.5;
export const LIVE_TR_SENTENCE_MAX_CHARS = 150;
// Gemini Live Translate session handover on go_away (see
// runOneLiveTranslateSession): move to the next session at the first chunk
// quieter than QUIET_PEAK or FORCE later, and give the old one DRAIN.
export const LIVE_TR_ROTATE_FORCE_SEC = 20;
export const LIVE_TR_QUIET_PEAK = 1500;
export const LIVE_TR_DRAIN_SEC = 3;

// Audio gate: chunks whose absolute peak is below the threshold are not sent
// (silence, so the local ASR sees a pause). The threshold is AUDIO_GATE_PEAK,
// lowered for a quiet source to AUDIO_GATE_LEVEL_SHARE of its level (the
// loudest chunk so far, halving every AUDIO_GATE_LEVEL_HALF_SEC) but not under
// AUDIO_GATE_MIN_PEAK: at a fixed 200 a source at a twentieth of full volume
// lost a quarter of its speech (CER 26% instead of 13%).
export const AUDIO_GATE_PEAK = 200;
export const AUDIO_GATE_LEVEL_SHARE = 0.04;
export const AUDIO_GATE_MIN_PEAK = 12;
export const AUDIO_GATE_LEVEL_HALF_SEC = 30;
// Chunks still sent after the last loud one. The end of a sentence is often
// soft ("...んですよ") and, followed by a pause, was dropped.
export const AUDIO_GATE_HANG_CHUNKS = 8;
// Pre-buffer length (in 40ms chunks) replayed on silent->speech transition.
export const AUDIO_PREBUFFER_CHUNKS = 12;

// Data dir for livesub-managed files (translation models; the speech models are
// in quickasr's cache, QWEN_MODELS_DIR), at the platform's conventional
// location. Overridable via LIVESUB_DATA_DIR.
function defaultDataDir(): string {
  const home = homedir();
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "livesub");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "livesub");
  const xdg = process.env.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "share"), "livesub");
}
export const DATA_DIR = process.env.LIVESUB_DATA_DIR ? resolveRel(process.env.LIVESUB_DATA_DIR) : defaultDataDir();

// Listen address (CLI --host / --port). Loopback by default, as anyone who
// can reach the port can spend the API keys; 0.0.0.0 opens it to the LAN.
// Port 0 takes a free one.
// Debugging: every event sent to a client is appended here as a JSON line
// (session id, ms since its start), to measure caption timing afterwards.
export const TRACE_FILE = env("LIVESUB_TRACE").trim();
export const HOST = env("LIVESUB_HOST").trim() || "127.0.0.1";
export const PORT = (() => {
  const raw = env("LIVESUB_PORT", "1222").trim();
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n > 65535) throw new Error(`LIVESUB_PORT must be 0-65535, got ${JSON.stringify(raw)}`);
  return n;
})();
// Extra hostnames accepted in Host / Origin headers, comma-separated: a
// reverse proxy's public name (see the request guards in server.ts).
export const ALLOWED_HOSTS = new Set(
  env("LIVESUB_ALLOWED_HOSTS").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
);

export function isLoopbackHost(h: string): boolean {
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

// Prebuilt binary from the quickasr npm package (an optional dependency: npm
// skips it where it has no binary, e.g. Windows on arm64), or from qwen-asr,
// its name before the rename. On failure, bin is "" and reason says why, for
// the UI.
function packagedQwenBin(): { bin: string; reason: string } {
  const req = createRequire(import.meta.url);
  for (const pkg of ["quickasr", "qwen-asr"]) {
    try {
      const { binaryPath } = req(pkg) as { binaryPath(): string };
      return { bin: binaryPath(), reason: "" };
    } catch (e) {
      if ((e as { code?: string }).code === "MODULE_NOT_FOUND") continue;
      return { bin: "", reason: e instanceof Error ? e.message : String(e) };
    }
  }
  return { bin: "", reason: `no prebuilt quickasr for ${process.platform}-${process.arch}` };
}
const QWEN_PACKAGED = packagedQwenBin();

// qwen-asr --stream-chunk-sec range accepted by the binary, and our default.
export const QWEN_CHUNK_SEC_MIN = 1;
export const QWEN_CHUNK_SEC_MAX = 8;
export const QWEN_CHUNK_SEC_DEFAULT = 2;

// quickasr — local C inference subprocess. QWEN_ASR_BIN wins, then the
// packaged binary, then quickasr on PATH.
export const QWEN_BIN = env("QWEN_ASR_BIN") || QWEN_PACKAGED.bin || "quickasr";
// Why the packaged binary can't be used, when it can't (shown when no qwen_asr
// is found at all).
export const QWEN_PACKAGED_REASON = QWEN_PACKAGED.reason;

// Devices the qwen binary can run on (--device), for the per-model picker:
// always cpu, plus GPUs in a `make gpu` build. Asked once; a binary without
// `--list-devices json` (older, or not found) gives cpu only.
export interface QwenDevice {
  name: string;
  description: string;
  type: string;
  // quickasr's own default: the GPU on Apple silicon, the CPU elsewhere.
  default: boolean;
  // Of its GPUs, the one it would use.
  gpuDefault: boolean;
  totalMib: number;
}
let qwenDeviceList: QwenDevice[] | null = null;
export function qwenDevices(): QwenDevice[] {
  if (qwenDeviceList) return qwenDeviceList;
  qwenDeviceList = [{ name: "cpu", description: "CPU", type: "cpu", default: true, gpuDefault: false, totalMib: 0 }];
  try {
    const out = execFileSync(resolveBin(QWEN_BIN), ["--list-devices", "json"], {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const list = JSON.parse(out) as Array<Record<string, unknown>>;
    if (Array.isArray(list) && list.some((d) => d.name === "cpu")) {
      qwenDeviceList = list.map((d) => ({
        name: String(d.name),
        description: String(d.description),
        type: String(d.type),
        default: d.default === true,
        gpuDefault: d.gpu_default === true,
        totalMib: Number(d.total_mib) || 0,
      }));
    }
  } catch {
    // cpu only
  }
  return qwenDeviceList;
}

// GPU memory a large model needs to be put on a GPU by default: they take 2.4
// to 2.8 GB; cards sold as 4 GB may report a little less.
const LARGE_MODEL_GPU_MIB = 3584;

// Where a model runs until the user picks a device: quickasr's default, but the
// large models, which many CPUs barely keep up with, on a discrete GPU that
// holds them.
export function qwenDefaultDevice(m: QwenModel): string {
  const devices = qwenDevices();
  const own = devices.find((d) => d.default) ?? devices[0];
  if (own.type !== "cpu" || !m.large) return own.name;
  const gpus = devices.filter((d) => d.type === "gpu" && d.totalMib >= LARGE_MODEL_GPU_MIB);
  return (gpus.find((d) => d.gpuDefault) ?? gpus[0] ?? own).name;
}

// macOS compiles a GPU's shaders when quickasr first starts it after an update
// (or after the system dropped its cache). `--warmup` does that without loading
// a model (~35 MB, under a second), here once at startup in the background, for
// every GPU listed; a binary without --warmup just exits. Vulkan's depend on the
// model: warmupQwenModel.
let qwenWarmup: Promise<void> | null = null;
export function warmupQwenGpus(): Promise<void> {
  if (process.platform !== "darwin") return Promise.resolve();
  if (!qwenWarmup) {
    qwenWarmup = (async () => {
      for (const d of qwenDevices()) {
        if (d.type === "cpu") continue;
        const t0 = Date.now();
        await new Promise<void>((resolve) => {
          execFile(resolveBin(QWEN_BIN), ["--device", d.name, "--warmup"], { timeout: 60000 }, (err) => {
            if (!err) log.info(`quickasr: ${d.name} ready in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
            resolve();
          });
        });
      }
    })();
  }
  return qwenWarmup;
}

// Windows and Linux: compiles the Vulkan shaders a model needs on a GPU, about
// half a minute in which a session would show no captions. Done once per model,
// GPU and quickasr version, noted in DATA_DIR as quickasr keeps the result on
// disk and even a repeat loads the whole model. Run after a download, when a
// GPU is picked, and by a session that finds it missing. A driver update may
// undo it unnoticed; the next session then stalls once.
const qwenModelWarmups = new Map<string, Promise<void>>(); // running, by "id device"
const qwenWarmupFailed = new Set<string>(); // not tried again until a restart
let qwenVersion: string | null = null;
function qwenWarmupKey(m: QwenModel, device: string): string {
  if (qwenVersion === null) {
    try {
      qwenVersion = execFileSync(resolveBin(QWEN_BIN), ["--version"], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      qwenVersion = "";
    }
  }
  const gpu = qwenDevices().find((d) => d.name === device)?.description ?? device;
  return [qwenVersion, gpu, qwenModelDir(m)].join(" | ");
}
const qwenWarmupFile = () => join(DATA_DIR, "gpu-prepared.json");
function qwenWarmupsDone(): string[] {
  // quickasr's cache was cleared
  if (!existsSync(join(dirname(QWEN_MODELS_DIR), "shaders"))) return [];
  try {
    const list: unknown = JSON.parse(readFileSync(qwenWarmupFile(), "utf8"));
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// The warmup of a model on a device, started if needed; null when there is
// nothing to wait for.
export function warmupQwenModel(m: QwenModel, device = qwenDefaultDevice(m)): Promise<void> | null {
  if (process.platform === "darwin" || device === "cpu" || !qwenModelReady(m)) return null;
  const job = `${m.id} ${device}`;
  const running = qwenModelWarmups.get(job);
  if (running) return running;
  const key = qwenWarmupKey(m, device);
  if (qwenWarmupFailed.has(job) || qwenWarmupsDone().includes(key)) return null;
  const t0 = Date.now();
  log.info(`quickasr: preparing ${device} for ${m.id}`);
  const done = new Promise<void>((resolve) => {
    execFile(resolveBin(QWEN_BIN), ["--device", device, "-d", qwenModelDir(m), "--warmup"], { timeout: 180000 }, (err) => {
      const s = ((Date.now() - t0) / 1000).toFixed(1);
      if (err) {
        qwenWarmupFailed.add(job);
        log.warning(`quickasr: preparing ${device} for ${m.id} failed after ${s} s: ${err.message.trim()}`);
      } else {
        log.info(`quickasr: ${device} ready for ${m.id} in ${s} s`);
        try {
          mkdirSync(DATA_DIR, { recursive: true });
          writeFileSync(qwenWarmupFile(), JSON.stringify([...new Set([...qwenWarmupsDone(), key])], null, 1));
        } catch (e) {
          log.warning(`could not write ${qwenWarmupFile()}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      qwenModelWarmups.delete(job);
      resolve();
    });
  });
  qwenModelWarmups.set(job, done);
  return done;
}
export function qwenModelWarming(id: string): boolean {
  return [...qwenModelWarmups.keys()].some((k) => k.startsWith(`${id} `));
}

// voxtral.c — local C inference of Mistral Voxtral Realtime 4B.
export const VOXTRAL_BIN = env("VOXTRAL_BIN", "voxtral");
export const VOXTRAL_MODEL_DIR = env("VOXTRAL_MODEL_DIR", "voxtral-realtime-4b");
export const VOXTRAL_INTERVAL_SEC = envFloat("VOXTRAL_INTERVAL_SEC", "2.0");

// The local models all run in the quickasr binary; only the model dir differs.
// Each is either external (its env var names a dir the user manages) or
// managed: the 8-bit GGUF pair quickasr itself defaults to (needs 0.8), in
// quickasr's own model cache under the same names, so a model downloaded by
// either is there for both. Models livesub downloaded before that, into
// DATA_DIR/models/ (`legacy`, best first), are used until the GGUF one is
// there. Cohere Transcribe 2 takes 14 languages only (`languages`); quickasr
// ignores the Qwen-only flags for it. Revisions are pinned so the sizes and
// checksums below stay valid.
export interface QwenModelFile {
  name: string;
  size: number;
  sha256: string;
}
export interface QwenModel {
  id: "qwen-small" | "qwen-large" | "cohere-small" | "cohere-large";
  // On the GPU by default where a discrete one holds it (qwenDefaultDevice)
  large?: boolean;
  label: string;
  // In the ASR dropdown
  backendLabel: string;
  repo: string;
  revision: string;
  // In quickasr's cache: must match the table in its quickasr_models.c
  dirName: string;
  envName: string;
  envDir: string;
  files: QwenModelFile[];
  // update: the GGUF one is much smaller, so the page offers it
  legacy: Array<{ dirName: string; files: string[]; update: boolean }>;
  // Source languages it transcribes (lowercased <select> values); all if absent
  languages?: string[];
}
// Cohere Transcribe 2's 14 languages (Greek has no entry in the <select>)
const COHERE_LANGUAGES = [
  "arabic", "chinese", "dutch", "english", "french", "german", "greek",
  "italian", "japanese", "korean", "polish", "portuguese", "spanish", "vietnamese",
];
const QWEN_LEGACY_FILES = ["config.json", "generation_config.json", "vocab.json", "merges.txt"];
const COHERE_LEGACY_FILES = [
  "config.json", "generation_config.json", "processor_config.json", "special_tokens_map.json",
  "tokenizer.json", "tokenizer_config.json", "alignment_tokenizer/tokenizer.json",
  "alignment_tokenizer/tokenizer_config.json", "model.safetensors",
];
export const QWEN_MODELS: QwenModel[] = [
  {
    id: "qwen-small",
    label: "Qwen3-ASR 0.6B",
    backendLabel: "Qwen (small, local)",
    repo: "quickasr/Qwen3-ASR-0.6B-GGUF",
    revision: "4fdd69ebbfc30edc969b8b5efba3b0c7492a8af5",
    dirName: "qwen3-asr-0.6b-gguf",
    envName: "QWEN_ASR_MODEL_DIR_SMALL",
    envDir: env("QWEN_ASR_MODEL_DIR_SMALL", ""),
    files: [
      { name: "Qwen3-ASR-0.6B-Q8_0.gguf", size: 785307520, sha256: "d08b4a6816a5e4f84b2692efc521eeedb5e004da5bcccf653ede348d72b4882b" },
      { name: "mmproj-Qwen3-ASR-0.6B-BF16.gguf", size: 378575584, sha256: "97dd3ba96e1cdf8809a4beb78a37d7dd9a752b457f10ed56111411733410c393" },
    ],
    legacy: [
      { dirName: "qwen3-asr-0.6b-q8", files: [...QWEN_LEGACY_FILES, "model.safetensors"], update: false },
      { dirName: "qwen3-asr-0.6b", files: [...QWEN_LEGACY_FILES, "model.safetensors"], update: true },
    ],
  },
  {
    id: "qwen-large",
    large: true,
    label: "Qwen3-ASR 1.7B",
    backendLabel: "Qwen (large, local)",
    repo: "quickasr/Qwen3-ASR-1.7B-GGUF",
    revision: "bbf4e09ef2cb48b6c06ae14badef1f01cfbc1468",
    dirName: "qwen3-asr-1.7b-gguf",
    envName: "QWEN_ASR_MODEL_DIR_LARGE",
    envDir: env("QWEN_ASR_MODEL_DIR_LARGE", ""),
    files: [
      { name: "Qwen3-ASR-1.7B-Q8_0.gguf", size: 2126145408, sha256: "6aaca9c3caa1bef27266ce25f09363e7c23c505075a39b7fa39e0460cf5c0084" },
      { name: "mmproj-Qwen3-ASR-1.7B-BF16.gguf", size: 641774016, sha256: "5171b26a195fbbe4036a919fa7fc964a987f0bd0ce06c4b33fd7fa30fde36380" },
    ],
    legacy: [
      { dirName: "qwen3-asr-1.7b-q8", files: [...QWEN_LEGACY_FILES, "model.safetensors"], update: false },
      {
        dirName: "qwen3-asr-1.7b",
        files: [...QWEN_LEGACY_FILES, "model.safetensors.index.json", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors"],
        update: true,
      },
    ],
  },
  {
    id: "cohere-small",
    label: "Cohere Transcribe 2 Nano",
    backendLabel: "Cohere (small, local)",
    repo: "quickasr/cohere-transcribe-2.0-nano-GGUF",
    revision: "89142cfd93d66c0348f2d9a94572fc5dc15704e6",
    dirName: "cohere-transcribe-2.0-nano-gguf",
    envName: "COHERE_MODEL_DIR_SMALL",
    envDir: env("COHERE_MODEL_DIR_SMALL", ""),
    files: [
      { name: "cohere-transcribe-2.0-nano-Q8_0.gguf", size: 105293184, sha256: "8c471d74acd8d9583e9ad22713b1112d06066a3740045d9de121e417fd331cec" },
      { name: "mmproj-cohere-transcribe-2.0-nano-Q8_0.gguf", size: 410943392, sha256: "f464271702c976a1ee7b53d6e3a3245cebab5037cee027cb94abf19eb0a1dcab" },
    ],
    legacy: [{ dirName: "cohere-transcribe-2.0-nano", files: COHERE_LEGACY_FILES, update: true }],
    languages: COHERE_LANGUAGES,
  },
  {
    id: "cohere-large",
    large: true,
    label: "Cohere Transcribe 2 (2B)",
    backendLabel: "Cohere (large, local)",
    repo: "quickasr/cohere-transcribe-2.0-GGUF",
    revision: "8aecc673eb82eb328148e682a5a5e0efaa1366be",
    dirName: "cohere-transcribe-2.0-gguf",
    envName: "COHERE_MODEL_DIR_LARGE",
    envDir: env("COHERE_MODEL_DIR_LARGE", ""),
    files: [
      { name: "cohere-transcribe-2.0-Q8_0.gguf", size: 176659520, sha256: "79888dbc13749a72060b280b4206fff3e289b4ac0327a2abcc4c140450894f31" },
      { name: "mmproj-cohere-transcribe-2.0-Q8_0.gguf", size: 2148202048, sha256: "1b1b56935af211792ab28f3ebd5150e249d22ef70d418ca25060f1bc66445241" },
    ],
    legacy: [{ dirName: "cohere-transcribe-2.0", files: COHERE_LEGACY_FILES, update: true }],
    languages: COHERE_LANGUAGES,
  },
];

// Frontend assets ship with the package (next to the code). Overridable via
// LIVESUB_STATIC_DIR.
export const STATIC_DIR = process.env.LIVESUB_STATIC_DIR || join(PKG_DIR, "static");

// Hard punctuation: cut here whenever it appears (sentence terminators).
export const SENTENCE_PUNCT = ".!?。！？\n";
// Soft punctuation: cut here only when the buffer is already getting long.
export const SENTENCE_PUNCT_SOFT = ",;、，；";
// Once buffer reaches this length (CJK characters, a letter counting half),
// allow soft-punct cuts.
export const SOFT_CUT_THRESHOLD = 30;

// ---------- availability helpers ----------

function isExecFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

// In-process equivalent of shutil.which — no shell fork (the old execSync
// blocked the event loop on every /api/backends request). A bare name is
// searched on PATH; a path-like value is resolved (abs, or ROOT-relative) and
// checked directly.
function isPathLike(bin: string): boolean {
  return bin.includes("/") || (process.platform === "win32" && bin.includes("\\"));
}

export function which(bin: string): string | null {
  if (isPathLike(bin)) {
    const abs = resolveRel(bin);
    return isExecFile(abs) ? abs : null;
  }
  const names = process.platform === "win32" && !bin.toLowerCase().endsWith(".exe") ? [bin, `${bin}.exe`] : [bin];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      if (isExecFile(join(dir, name))) return join(dir, name);
    }
  }
  return null;
}

// `shutil.which(bin) or bin`, with relative paths resolved against ROOT.
export function resolveBin(bin: string): string {
  const w = which(bin);
  if (w) return w;
  if (isPathLike(bin) && !isAbsolute(bin)) return join(ROOT, bin);
  return bin;
}

// A local ASR backend is available iff its binary is callable (on PATH or a
// resolvable file) AND its model directory exists.
export function localAsrAvailable(binPath: string, modelDir: string): boolean {
  if (!modelDir) return false;
  const binOk = which(binPath) !== null || isFile(resolveRel(binPath));
  return binOk && existsSync(resolveRel(modelDir));
}

export function qwenModel(backendId: string): QwenModel | null {
  return QWEN_MODELS.find((m) => m.id === backendId) ?? null;
}

// quickasr's model cache, found the way it does (cache_path in its
// quickasr_models.c).
function quickasrModelsDir(): string {
  const local = process.platform === "win32" ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local") : "";
  const cache = process.env.QUICKASR_CACHE
    ? resolveRel(process.env.QUICKASR_CACHE)
    : join(local || process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quickasr");
  return join(cache, "models");
}
export const QWEN_MODELS_DIR = quickasrModelsDir();

// Where a managed model is downloaded.
export function qwenManagedDir(m: QwenModel): string {
  return join(QWEN_MODELS_DIR, m.dirName);
}

// Every file at its full size, as quickasr checks too. That they are there isn't
// enough: its downloads before 0.8.0-beta.1 could leave a cut-off file under the
// final name.
function qwenManagedReady(m: QwenModel): boolean {
  return m.files.every((f) => {
    try {
      return statSync(join(qwenManagedDir(m), f.name)).size === f.size;
    } catch {
      return false;
    }
  });
}

export function qwenLegacyDirs(m: QwenModel): string[] {
  return m.legacy.map((l) => join(DATA_DIR, "models", l.dirName));
}

// An earlier livesub's download, while the GGUF one isn't there.
export function qwenLegacyInUse(m: QwenModel): { dir: string; files: string[]; update: boolean } | null {
  if (m.envDir || qwenManagedReady(m)) return null;
  const dirs = qwenLegacyDirs(m);
  const i = m.legacy.findIndex((l, n) => l.files.every((f) => isFile(join(dirs[n], f))));
  return i < 0 ? null : { ...m.legacy[i], dir: dirs[i] };
}

// Earlier downloads on disk that nothing uses: the GGUF one is there, possibly
// downloaded with the quickasr command.
export function qwenLegacyUnused(m: QwenModel): string[] {
  if (m.envDir || !qwenModelReady(m)) return [];
  const used = qwenLegacyInUse(m)?.dir;
  return qwenLegacyDirs(m).filter((d) => d !== used && existsSync(d));
}

// Absolute model dir: the env-configured dir when set, else the managed one
// (or an earlier download, see qwenLegacyInUse).
export function qwenModelDir(m: QwenModel): string {
  return m.envDir ? resolveRel(m.envDir) : (qwenLegacyInUse(m)?.dir ?? qwenManagedDir(m));
}

export function qwenBinAvailable(): boolean {
  return which(QWEN_BIN) !== null || isFile(resolveRel(QWEN_BIN));
}

// Why there's no usable qwen_asr (null when there is one): a QWEN_ASR_BIN
// that points nowhere ("config"), or no binary for this machine ("platform").
export function qwenUnavailable(): { kind: "config" | "platform"; reason: string } | null {
  if (qwenBinAvailable()) return null;
  if (process.env.QWEN_ASR_BIN) return { kind: "config", reason: `QWEN_ASR_BIN not found: ${process.env.QWEN_ASR_BIN}` };
  return { kind: "platform", reason: QWEN_PACKAGED_REASON || "quickasr not found" };
}

// An external dir is trusted as long as it exists; a managed one must hold
// every file at its full size.
export function qwenModelReady(m: QwenModel): boolean {
  if (m.envDir) return existsSync(qwenModelDir(m));
  return qwenManagedReady(m) || qwenLegacyInUse(m) !== null;
}

// Translate dropdown contents — the backends whose key is set.
// context: uses the scene summary and glossary.
export function listTranslateBackends(rc: RuntimeConfig): Array<{ id: string; label: string; context: boolean }> {
  return rc.translate
    .filter(backendAvailable)
    .map((b) => ({ id: b.id, label: b.label, context: b.sdk === "anthropic" || b.sdk === "openai" || b.sdk === "gemini" }));
}

// ASR dropdown contents — cloud gated by API key, local gated by binary + model
// dir presence. Local backends listed first so they're the default on a fresh
// install when both local and cloud are available. With the qwen binary found,
// a managed model is listed even before it's downloaded (ready: false) so the
// UI can offer the download; only ready entries can run a session. glossary:
// biases recognition with the glossary.
export function listAsrBackends(rc: RuntimeConfig): Array<{ id: string; label: string; ready: boolean; glossary?: boolean; translates?: boolean }> {
  const out: Array<{ id: string; label: string; ready: boolean; glossary?: boolean; translates?: boolean }> = [];
  if (qwenBinAvailable()) {
    for (const m of QWEN_MODELS) {
      const ready = qwenModelReady(m);
      if (ready || !m.envDir) out.push({ id: m.id, label: m.backendLabel, ready });
    }
  }
  if (localAsrAvailable(VOXTRAL_BIN, VOXTRAL_MODEL_DIR)) out.push({ id: "voxtral", label: "Voxtral (local)", ready: true });
  if (rc.providers.dashscope.key) out.push({ id: "qwen-cloud", label: "Qwen ASR (Cloud)", ready: true });
  if (rc.providers.openai.key) out.push({ id: "openai-realtime", label: "OpenAI Realtime", ready: true });
  if (rc.providers.gemini.key) {
    out.push({ id: "gemini", label: "Gemini Live", ready: true, glossary: true });
    // translates: also produces the translation (translate backend gemini-live).
    out.push({ id: "gemini-translate", label: "Gemini Live Translate", ready: true, translates: true });
  }
  return out;
}

// Hints backends whose API key is set, in registry order.
export function listHintsBackends(rc: RuntimeConfig): HintsBackend[] {
  return rc.hints.filter((b) => Boolean(b.api_key));
}

// The requested backend, or with none requested the default. An unavailable
// request is null, not a silent fallback to another engine.
export function pickHintsBackend(rc: RuntimeConfig, requested?: string): HintsBackend | null {
  const avail = listHintsBackends(rc);
  if (requested) return avail.find((b) => b.id === requested) ?? null;
  return avail.find((b) => b.id === rc.hintsDefault) ?? avail[0] ?? null;
}
