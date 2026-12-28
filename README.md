# livesub

English | [简体中文](README.zh-CN.md)

Real-time bilingual captions for livestreams, videos and calls, as a
desktop app for macOS, Windows and Linux. It captions whatever the
computer plays, or a microphone, and can float the captions over
full-screen video. Speech-to-text can run entirely on your computer with
Qwen3-ASR, which holds up even over background music; translation is
done by a cloud or local LLM, or offline by Firefox's translation models.

![livesub showing English speech with Chinese captions](docs/screenshot.png)

## Install

| | |
|---|---|
| macOS (Apple Silicon) | [Mac App Store](https://apps.apple.com/app/id6843081931), or the `.dmg` from [Releases](https://github.com/nexustar/livesub/releases/latest) |
| Windows (x64) | the `.exe` from [Releases](https://github.com/nexustar/livesub/releases/latest); it isn't signed yet: in the SmartScreen warning choose **More info → Run anyway** |
| Linux (x64) | the `.AppImage` from [Releases](https://github.com/nexustar/livesub/releases/latest); make it executable (`chmod +x`) and run it |

New versions reach Releases first. To caption in a browser instead, or
on a server, see [Command line](#command-line).

## Quick start

1. Download the speech model when asked.
2. Choose a translation. An LLM translates best: paste an API key of
   DeepSeek, Claude or Gemini in **Settings → Services**. Without a key,
   pick the offline translation and download the models for your languages.
3. Pick **System audio** for the sound the computer plays, or **Mic**, and
   press **Start**.

**Pop out** opens a transparent caption overlay that stays on top of
full-screen video. Drag it anywhere to move it; **Click-through** (next to
**Bring back**) lets clicks reach what's below.

The interface follows the system's language (English or Chinese); change
it in **Settings → Display**.

System audio needs macOS 14.2+, Windows, or Linux with PulseAudio or
PipeWire (`pipewire-pulse`). If it doesn't work on your Linux system, use
Mic with a monitor source.

## Translation

Choose it in **Settings → Backends**.

| Translation | Needs |
|---|---|
| DeepSeek | a DeepSeek API key (cheapest) |
| Claude Haiku / Sonnet | an Anthropic API key (best quality) |
| Gemini | a Gemini API key |
| Gemini Live Translate (built in) | a Gemini API key, and Gemini Live Translate as the speech-to-text; translates from the audio, no scene summary or glossary (names come out unevenly) |
| Other models of these services; Ollama, LM Studio, OpenRouter, ... | add them in **Settings → Services** |
| Local translation (offline) | the models for your language pair, downloaded in the app (50–70 MB per direction) |

LLM translation gets better with the scene summary and glossary filled in under
**Settings → Session**. **Research** there writes them for you from a web
search, through Gemini (Google Search), Claude or DeepSeek.

Local translation uses the models Firefox translates web pages with, on
the CPU (about 20–60 ms a sentence, 300–600 MB of memory). Every model
translates to or from English, so other pairs go through English and need
two models. It translates each sentence on its own: no scene summary or
glossary, and names often come out wrong. With **Auto-detect**, a
sentence's language is guessed from its script, and Latin script is taken
as English.

## Speech-to-text

Choose it in **Settings → Backends**.

| Speech-to-text | Needs |
|---|---|
| Qwen3-ASR 0.6B / 1.7B (local) | download in the app (8-bit GGUF, 1.2 / 2.8 GB); 1.7B is more accurate, best with a discrete GPU or Apple silicon. Next to each model's latency slider, pick CPU or a GPU |
| Cohere Transcribe 2 Nano / 2B (local) | download in the app (8-bit GGUF, 0.5 / 2.3 GB); 14 languages (ar, de, el, en, es, fr, it, ja, ko, nl, pl, pt, vi, zh), Nano is much more accurate than Qwen on Japanese conversation and lighter on the CPU; 2B wants a GPU, and uses a graphics card of 4 GB or more by default |
| Qwen Cloud | an Alibaba Cloud Model Studio (DashScope) API key (best cloud option over music) |
| OpenAI Realtime | an OpenAI API key (best on clean speech) |
| Gemini Live | a Gemini API key |
| Gemini Live Translate | a Gemini API key; transcribes and translates in one go: pick **Gemini Live Translate (built in)** as the translation for the fastest bilingual captions (text about 1 s after speech, the translation 0.2 s later). Detects the spoken language itself, so the source language setting is ignored; now and then a translation lands on the sentence next to its own |

Local speech-to-text runs on macOS 13.3+, on Linux (x86-64 with AVX2 or
arm64, glibc 2.28+) and on Windows (x86-64 with AVX2). Elsewhere, use a
cloud backend.

## Settings and files

**Settings → Services** holds the API keys (paste, test, save; they take
effect at the next **Start**), the list of each service's models to add
to the translation list, services of your own (anything that speaks the
OpenAI or Anthropic API) and download mirrors, for when model downloads
are slow or blocked. The switch beside a service turns it off without
removing its key. Keys are stored encrypted with the system keychain
(macOS Keychain, Windows DPAPI, the desktop keyring on Linux).

Advanced settings go in a `.env` file in the settings folder (**Open
settings folder** on that tab; then **Restart server**). See
[`.env.example`](.env.example).

Speech models are kept in quickasr's cache (`~/.cache/quickasr` on macOS
and Linux, `%LOCALAPPDATA%\quickasr` on Windows; `QUICKASR_CACHE` moves
it), shared with the `quickasr` command; deleting a model in livesub
deletes it for both. Translation models go to the platform data dir (e.g.
`~/Library/Application Support/livesub` on macOS) unless
`LIVESUB_DATA_DIR` is set. The Mac App Store version keeps its own copy of
all models.

## Command line

The same captions in a browser page, from a small server. It captures a
browser tab or the microphone, not the system audio. Needs Node.js 22.15+
and Chrome or Edge (for capturing tab audio).

```bash
npm install -g livesub
livesub
```

Open <http://localhost:1222>, download the speech model when asked, pick
**Mic** or **Tab** and press **Start**. **Pop out** moves the captions into
a small always-on-top window.

livesub reads two files from the folder you start it in, again at every
**Start** (no restart needed):

- `.env`: API keys (`DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`,
  `GEMINI_API_KEY`, `OPENAI_API_KEY`, `DASHSCOPE_API_KEY`), one
  `NAME=key` per line, and advanced settings (see `.env.example`).
  Variables already in the environment win over the file.
- `livesub.toml`, optional: more models of a service, services of your
  own and download mirrors:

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

livesub listens on `127.0.0.1:1222`. To open the captions on another
device, such as a phone, start it with `livesub --host 0.0.0.0` and visit
`http://<this computer's IP>:1222`; anyone on that network can then use
it, and your API keys. `--port` picks another port.

To keep the page in its own window, install it as an app: in Chrome or
Edge use the install button in the address bar, on a phone use **Add to
Home Screen**. The server still has to be running.

## Running from source

```bash
git clone https://github.com/nexustar/livesub && cd livesub
npm install
npm run desktop    # the desktop app
npm start          # the server for the browser page
```

`npm run desktop:dist` builds an installer into `release/` (add `-- --x64`
or `-- --arm64` for another arch). For `npm start`, `.env` and
`livesub.toml` go in the cloned folder.

## License

MIT. `vendor/bergamot` holds Mozilla's translation engine (MPL-2.0, with
the licences of the libraries it is built from); the translation models
are Mozilla's, under MPL-2.0.
