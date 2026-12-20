// Ask a service which models it has: fills the Services tab's model list and
// doubles as the check that a key works.

import type { Provider } from "./config.js";

const TIMEOUT_MS = 15000;
// Not for translating text.
const NOT_TEXT = /embed|rerank|tts|speech|whisper|transcri|asr|audio|realtime|live|dall-e|image|imagen|banana|video|veo|sora|lyria|moderation|robotics|computer-use|aqa|ocr/i;

async function getJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

// The service's own words for a failure, or the status.
function errorText(status: number, body: unknown): string {
  const b = body as { error?: { message?: unknown } | string; message?: unknown } | null;
  const msg = typeof b?.error === "string" ? b.error : (b?.error?.message ?? b?.message);
  return typeof msg === "string" && msg ? `${msg} (HTTP ${status})` : `HTTP ${status}`;
}

function names(body: unknown): string[] {
  const b = body as { data?: unknown; models?: unknown } | null;
  const list = Array.isArray(b?.data) ? b.data : Array.isArray(b?.models) ? b.models : [];
  return list
    .filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null)
    // Gemini lists every kind of model; keep the ones that generate text.
    .filter((m) => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => String(m.id ?? m.name ?? "").replace(/^models\//, ""))
    .filter(Boolean);
}

// The model names a service offers for translation. Throws with a message
// for the user when the key is refused or the service can't be reached.
export async function listProviderModels(p: Provider): Promise<string[]> {
  if (p.builtin && !p.key) throw new Error("no API key set");
  const bearer: Record<string, string> = p.key ? { Authorization: `Bearer ${p.key}` } : {};
  const tries: Array<[string, Record<string, string>]> = [];
  if (p.api === "gemini") {
    tries.push(["https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", { "x-goog-api-key": p.key }]);
  } else if (p.api === "dashscope") {
    // The key's check; its models aren't used for translation.
    const host = (p.base_url ?? "").replace(/^wss?:\/\//, "").split("/")[0] || "dashscope-intl.aliyuncs.com";
    tries.push([`https://${host}/compatible-mode/v1/models`, bearer]);
  } else if (p.api === "openai") {
    tries.push([`${p.base_url ?? "https://api.openai.com/v1"}/models`, bearer]);
  } else {
    const base = p.base_url ?? "https://api.anthropic.com";
    const headers = { ...bearer, ...(p.key ? { "x-api-key": p.key } : {}), "anthropic-version": "2023-06-01" };
    tries.push([`${base}/v1/models?limit=1000`, headers]);
    // DeepSeek and the like serve the list beside their Anthropic endpoint.
    const root = base.replace(/\/anthropic$/, "");
    if (root !== base) tries.push([`${root}/models`, bearer], [`${root}/v1/models`, bearer]);
  }
  let last = "";
  for (const [url, headers] of tries) {
    let res: { status: number; body: unknown };
    try {
      res = await getJson(url, headers);
    } catch (e) {
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      throw new Error(`can't reach ${new URL(url).host}: ${cause?.code ?? cause?.message ?? (e instanceof Error ? e.message : String(e))}`);
    }
    if (res.status === 200) return names(res.body).filter((n) => !NOT_TEXT.test(n));
    last = errorText(res.status, res.body);
    // Another path only when this one doesn't exist.
    if (res.status !== 404) break;
  }
  throw new Error(last);
}
