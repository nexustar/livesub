# livesub

English | [简体中文](README.zh-CN.md)

Real-time bilingual captions for livestreams, videos and calls. The
captions show in a browser page; the audio comes from a browser tab or a
microphone. Speech-to-text can run entirely on your computer with
Qwen3-ASR, which holds up even over background music; translation is
your choice of a cloud model, a local LLM, Firefox's offline translation
models, or none.

![livesub showing English speech with Chinese captions](docs/screenshot.png)

## Quick start

Needs Node.js 22.15+ and Chrome or Edge (for capturing tab audio).

```bash
npm install -g livesub
livesub
```

Open <http://localhost:1222>, download the speech model when asked, pick
**Mic** or **Tab** and press **Start**. **Pop out** moves the
captions into a small always-on-top window you can place over the video.
The interface follows your browser's language (English or Chinese); change
it in **Settings → Display**.

To keep livesub in its own window, install the page as an app: in Chrome
or Edge use the install button in the address bar, on a phone use **Add to
Home Screen**. The server still has to be running.

Without any API key, translation runs on your computer with Firefox's
translation models (pick **Local translation** and download the models for your
language pair). For better translations, add an API key: in the desktop
app under **Settings → Services**; with the command line, in a `.env`
file, e.g. `DEEPSEEK_API_KEY=sk-...`, in the folder you start livesub
from.

## Backends

Choose them in **Settings → Backends**.

| Speech-to-text | Setup |
|---|---|
| Qwen3-ASR 0.6B / 1.7B (local) | download from the page (8-bit GGUF, 1.2 / 2.8 GB); 1.7B is more accurate but needs a fast computer. Next to each model's latency slider, pick CPU or a GPU (Metal on Apple Silicon, where it is the default; Vulkan on Linux and Windows, the default for 1.7B with a graphics card of 4 GB or more) |
| Cohere Transcribe 2 Nano / 2B (local) | download from the page (8-bit GGUF, 0.5 / 2.3 GB); 14 languages (ar, de, el, en, es, fr, it, ja, ko, nl, pl, pt, vi, zh), Nano is much more accurate than Qwen on Japanese conversation and lighter on the CPU; 2B wants a GPU, and uses a graphics card of 4 GB or more by default |
| Qwen Cloud | `DASHSCOPE_API_KEY` (best cloud option over music) |
| OpenAI Realtime | `OPENAI_API_KEY` (best on clean speech) |
| Gemini Live | `GEMINI_API_KEY` |
| Gemini Live Translate | `GEMINI_API_KEY`; transcribes and translates in one go: pick **Gemini Live Translate (built in)** as the translation for the fastest bilingual captions (text about 1 s after speech, the translation 0.2 s later). Detects the spoken language itself, so the source language setting is ignored; now and then a translation lands on the sentence next to its own |
| Voxtral 4B (local) | build [voxtral.c](https://github.com/antirez/voxtral.c), set `VOXTRAL_BIN` and `VOXTRAL_MODEL_DIR` |

| Translation | Setup |
|---|---|
| DeepSeek | `DEEPSEEK_API_KEY` (cheapest) |
| Claude Haiku / Sonnet | `ANTHROPIC_API_KEY` (best quality) |
| Gemini | `GEMINI_API_KEY` |
| Gemini Live Translate (built in) | with the Gemini Live Translate speech-to-text only; translates from the audio, no scene notes or glossary (names come out unevenly). A Chinese target is sometimes answered in Traditional characters |
| Other models of these services; Ollama, LM Studio, OpenRouter, ... | desktop app: **Settings → Services**; command line: `livesub.toml` |
| Local translation | none; download the models for your language pair from the page (50–70 MB per direction) |

Local translation uses the models Firefox translates web pages with, on
the CPU (about 20–60 ms a sentence, 300–600 MB of memory). Every model
translates to or from English, so other pairs go through English and need
two models. It translates each sentence on its own: no scene notes or
glossary, and names often come out wrong. With **Auto-detect**, a
sentence's language is guessed from its script, and Latin script is taken
as English.

**Research** (Settings → Session) fills in the scene summary and glossary
from a web search on a topic you type. Pick the search engine next to the
button: Google Search through Gemini (`GEMINI_API_KEY`), Claude's web
search (`ANTHROPIC_API_KEY`) or DeepSeek's (`DEEPSEEK_API_KEY`).

## Configuration

The translation list shows a few recommended models of each service
that has a key. In the desktop app, keys, more models, services of your
own and download mirrors are set in **Settings → Services** (see below).

With the command line, livesub reads two files from the folder you start
it in, again at every **Start** (no restart needed):

- `.env`: API keys, e.g. `ANTHROPIC_API_KEY=sk-ant-...`, and advanced
  settings (see `.env.example`). Variables already in the environment
  win over the file.
- `livesub.toml`, optional: more models of a service, services of your
  own (anything that speaks the OpenAI or Anthropic API) and download
  mirrors:

  ```toml
  [providers.anthropic]
  models = ["claude-opus-5-5"]      # besides the recommended ones

  [providers.ollama]
  label = "Ollama"
  api = "openai"
  base_url = "http://localhost:11434/v1"
  models = ["qwen3:8b"]

  [mirrors]
  hf = "https://hf-mirror.com"
  ```

  See `livesub.toml.example` for every field. **Settings → Services**
  shows what livesub found, and can test a key.

Speech models are kept in quickasr's cache (`~/.cache/quickasr` on macOS
and Linux, `%LOCALAPPDATA%\quickasr` on Windows; `QUICKASR_CACHE` moves
it), so livesub and the `quickasr` command share one copy. Translation
models go to the platform data dir (e.g.
`~/Library/Application Support/livesub` on macOS) unless
`LIVESUB_DATA_DIR` is set.

livesub listens on `127.0.0.1:1222`. To open the captions on another
device, such as a phone, start it with `livesub --host 0.0.0.0` and visit
`http://<this computer's IP>:1222`; anyone on that network can then use
it, and your API keys. `--port` picks another port.

Local speech-to-text runs on macOS 13.3+, on Linux (x86-64 with AVX2 or
arm64, glibc 2.28+) and on Windows (x86-64 with AVX2). Elsewhere, use a
cloud backend.

## Desktop app (preview)

The same captions in an app of its own, with two things a browser can't
do: **System audio** captures whatever the computer plays (any app, not
just a browser tab), and **Pop out** opens a frameless, transparent
caption overlay that stays on top of full-screen video. Drag it anywhere to
move it; **Click-through** (next to **Bring back**) lets clicks
reach what's below.

System audio works on macOS 14.2+ and Windows; on Linux, use Mic with a
PulseAudio or PipeWire monitor. The app shares downloaded models with
the command-line livesub.

**Settings → Services** holds the API keys (paste, test, save; they take
effect at the next **Start**), the list of each service's models to add
to the translation list, services of your own (Ollama, LM Studio,
OpenRouter, ...) and download mirrors. The switch beside a service turns
it off without removing its key. Keys are stored encrypted with the
system keychain (macOS Keychain, Windows DPAPI, the desktop keyring on
Linux). A `.env` in the settings folder (**Open settings folder** on that
tab) still works, for advanced settings and for keys; a key saved in the
app wins.

Download it from [Releases](https://github.com/nexustar/livesub/releases):
macOS (Apple Silicon), Windows (x64) and Linux (x64 AppImage). The macOS
app is signed and notarized; the Windows one isn't signed yet, and the
release notes say how to open it. From
a clone (see below), `npm run desktop` runs it and `npm run desktop:dist`
builds an installer into `release/` (add `-- --x64` or `-- --arm64` for
another arch).

## Running from source

```bash
git clone https://github.com/nexustar/livesub && cd livesub
npm install
npm start
```

`.env` and `livesub.toml` then go in the cloned folder.

## License

MIT. `vendor/bergamot` holds Mozilla's translation engine (MPL-2.0, with
the licences of the libraries it is built from); the translation models
are Mozilla's, under MPL-2.0.
