# livesub — notes for developers and agents

Real-time bilingual captions: a Node/TypeScript server and a static browser
frontend. User-facing docs are in `README.md`; this file holds only what you
need to change the code safely.

## Verify

- After editing `src/`: `npm run typecheck`. There are no frontend tests: check UI changes in a browser, and in `npm run desktop` when they touch capture, Pop out or `window.livesub` code. `scripts/` holds manual check scripts (no test runner).
- UI text: wrap it in `t()` (or `data-i18n` in the markup) with the English as the key, add the zh entry to `static/i18n.js`, then `node scripts/check-i18n.mjs`. `README.md` and `README.zh-CN.md` change together.
- Generated or vendored, don't edit by hand: `src/mt-models.ts` (`scripts/gen-mt-models.mjs`), `vendor/bergamot/` (Firefox's engine, MPL-2.0; `scripts/vendor-bergamot.mjs`).
- Before changing a default model: `npx tsx scripts/bench-models.ts translate [sdk:model ...]` (or `hints`), N>=12 rounds; small samples swing by 2x.

## Tuned behaviour — don't change without understanding why

Each has a comment at the site.

- `pipeline.ts`: the leading-space lstrip in `onTranscriptChunk` and `cut <= 0` (not `< 0`) in the length fallback — both prevent stalls; the `<=256`-char slicing in `onTranscriptText` — piped subprocess output arrives in bursts that would otherwise become huge segments.
- quickasr flags: keep `--skip-silence` and `--past-text yes`, don't add `--repeat-penalty`, and don't pass a `--prompt` (the model copies term lists into the transcript; the glossary goes to the translator).
- Pre-buffer replay on silence→speech, or word onsets get clipped.
- Gemini ASR (`gemini-3.5-transcribe-live`): automatic VAD stays disabled with one manual `activityStart` per session (its VAD misses speech in noisy audio), no `systemInstruction` (bias via `customVocabulary`). Interims are a growing full-replace hypothesis, consumed with a tail hold-back (`GEMINI_INTERIM_HOLDBACK_CHARS`). A final arrives after about 220 s of audio and the session goes quiet after it: flush and reopen. An unchanged interim is resent every ~0.5 s, so the idle flush clock restarts only on new text.
- Gemini Live Translate (`gemini-4-live-translate`; ASR `gemini-translate`, translator `gemini-live`): source (`inputTranscription`) and translation (`outputTranscription`) are separate append streams, the translation ~1 s behind. `onLiveTranslation` routes it to sids by time: once a sentence's source is cut, the next sentence end in the translation closes it, or `LIVE_TR_WINDOW_SEC` after the cut. Don't go back to counting sentence ends: replaying recorded sessions it shifted 22% of sentences by one (drifting until a pause) against 10%; the replay scripts and the Han-overlap score are described in asr-bench. In this mode no soft cut and a 150-char cap. The spoken translation is billed and discarded. `gemini-4-live` (dialog) is no ASR: its VAD misses noisy speech, it answers, and with manual activity it transcribes only at `activityEnd`.
- Gemini Live: `connectLive` races `live.connect`, which never settles when the server closes during setup (bad key, or 1011 quota). The project quota is ~6 concurrent Live sessions; over it, the server also cuts running sessions with 1011 and refuses new ones for 10-40 s (that looked like a 5-10 min session cap; a lone session ran 30 min). Live Translate hands over to a new session on `go_away` without a gap; no timed rotation, as the extra session counts against the quota. Its Chinese target is sometimes answered in Traditional for a whole session; neither `zh-Hans` nor a system instruction fixes it. Gemini writes Japanese and Chinese with spaces between words; `CjSpaceJoiner` drops them.
- `PairedStreamParser` holds back any partial `</curr>` so a closing tag never streams into the caption.
- Client: a failed revision keeps the previous translation; `stop()` clears `ws.onclose`, so only closes we didn't ask for reconnect (same capture, backoff, replaying the audio captured meanwhile); a new session restarts sids at 0, so on-screen sentences are retired to history first.
- Qwen device: cpu unless the user picks one in Settings; never chosen automatically.
- Thinking-off is per model on the Anthropic SDK path (`anthropicThinkingOff`): `claude-sonnet-5-5` needs `{type: "between_tools"}`, others `disabled`; probe a new Claude model before adding it. Gemini translate uses `thinkingLevel: MINIMAL` (`thinkingBudget: 0` 400s on 3.5); default stays `gemini-3.1-flash-lite` (3.5 measured slower; re-bench before 3.1's 2027-05-07 shutdown).
- Hints: keep `web_search_20250305` (newer versions slower and costlier), `max_tokens: 4096` (thinking counts against it), the effort levels (Claude `medium`, DeepSeek `low`) and the prompt's "search even when you feel confident" rule (without it, lower effort answers from stale training data). Gemini hints stays `gemini-2.5-flash` (no free-tier Search grounding on 3.x). DeepSeek hints use the same tool through its Anthropic-compatible endpoint; it ignores `max_uses` and drops closing tags, which the parser tolerates. The search engine is the UI's pick (`/api/backends` → `hints`); `HINTS_BACKEND` is only the default.
- Request guards (`server.ts`): an Origin must match the server and, on loopback, so must the Host. WebSockets bypass CORS, and DNS rebinding makes any page same-origin; don't drop either check.
- Model downloads: files land as `.part` and are renamed only after the size and sha256 check; the HF revision, sizes and hashes in `QWEN_MODELS` change together. Qwen3-ASR is downloaded quantized to int8 (`quickasr quantize`, hosted at `quickasr/Qwen3-ASR-*-q8`, needs quickasr >= 0.4); a complete bf16 dir from before (`legacy`) stays in use until the int8 one is there, and Delete removes both. Model POSTs require a JSON content type so other sites can't trigger multi-GB downloads.
- Frontend: polled UI (model rows, the welcome card) is updated in place, not rebuilt, so a click isn't lost mid-poll; `#settings-panel [hidden] { display: none }` must stay, as row/button display rules otherwise beat the `hidden` attribute.
- Pop out takes `#caption-stack` out of the page (its elements keep being updated: use the references taken at load, not `document.getElementById` at render time) and shows `#caption-flow` in the Document PiP window instead: a node of the main document moved there, one card with the sentences in order, where text only moves up. Body classes the caption CSS needs are mirrored (`PIP_BODY_CLASSES`).
- i18n: text that code rewrites (status line, Start/Stop) must not carry `data-i18n`, or a language switch resets it; `setStatus` takes the English key so the status can be re-rendered.
- Local translation (`mt.ts`, `mt-worker.ts`): the WASM and JS glue are the pair one Firefox release ships; bump both together. It runs in a worker thread because the engine is synchronous (20-170 ms a sentence). Decoder options are Firefox's. `TranslationModel` needs real language codes (the WASM splits sentences with `Intl.Segmenter`). Node has no `mozIntGemm`, so the WASM's fallback gemm runs (about 1.5x native). Models come from Remote Settings, not Mozilla's model bucket, whose runs don't always hold the shortlist Firefox ships; their zstd needs Node 22.15+.
- Desktop security (`main.mjs`): the server always binds 127.0.0.1, and the API and `/ws` need a per-launch token only the app's windows hold (HttpOnly cookie, `LIVESUB_SESSION_TOKEN`; unset for the CLI); a CSP keeps the page to its server; fuses turn off run-as-node and inspect. Fuses break the ad-hoc signature and Apple Silicon kills the unsigned app at launch: keep `resetAdHocDarwinSignature`.
- Desktop system audio: `getDisplayMedia` is answered with loopback audio and the page itself as the video, so macOS asks for no screen-recording permission (a screen would).
- Desktop port: saved in `desktop.json` and reused, as the page's settings are in localStorage, per origin.
- Desktop title bar: `TOOLBAR_HEIGHT` in `main.mjs` and the 46px of `body.desktop-titlebar #controls` change together; controls in the toolbar need `-webkit-app-region: no-drag`.
- Desktop packaging: the app ships the server bundled by esbuild (`desktop/build/bundle.mjs` → `dist-desktop/`, packed as `dist/`), so a new entry point (like the MT worker) or a dependency that can't be bundled needs a line there; `npm run desktop` still runs the `tsc` output. `asar: false` (quickasr runs from `node_modules`, the MT worker loads WASM from disk); `files` is an allowlist (`.env` is in the repo root); `${platform}` in a pattern is the build machine's, so `desktop/build/` hooks fetch the target arch's `@quickasr/*` package and drop the rest of `node_modules`, one installer per arch.
- Desktop signing: CI signs and notarizes the macOS app only when the `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` secrets are set, and otherwise builds it unsigned (forks); the release notes follow. Locally, `desktop:dist` signs with a Developer ID in the keychain and notarizes when the `APPLE_API_*` variables are set. A new binary in the app must run under the hardened runtime with `entitlements.mac.plist`.
- Model IDs were last re-evaluated 2026-10 with measurements; confirm before bumping.

## Conventions

- Comments say why, not what the code already says; match the existing style. No emojis in code.
- One module per role; no premature abstractions.
- Log with `log.*`, not `console.log`; keep `log.info` under ~100 per session.
- Use the vendor's JS SDK rather than hand-rolled HTTP.
- Commits: short imperative subject (`Area: what changed`).
