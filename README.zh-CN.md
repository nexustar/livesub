# livesub

[English](README.md) | 简体中文

为直播、视频和通话生成实时双语字幕。字幕显示在浏览器页面中，声音可以来自
浏览器标签页或麦克风。语音识别可以完全在本机用 Qwen3-ASR 运行，有背景音乐时
也能保持准确；翻译可以选用云端模型、本地大模型、Firefox 的离线翻译模型，或者
不翻译。

![livesub 为英语语音显示中文字幕](docs/screenshot.png)

## 快速开始

需要 Node.js 22.15+，以及 Chrome 或 Edge（用于采集标签页音频）。

```bash
npm install -g livesub
livesub
```

打开 <http://localhost:1222>，按提示下载语音模型，选择 **麦克风** 或
**标签页**，然后点击 **开始**。**弹出** 会把字幕放进一个置顶的小窗口，可以
摆在视频上方。界面语言跟随浏览器（中文或英文），可以在 **设置 → 显示** 中修改。

想让 livesub 拥有独立窗口，可以把页面安装成应用：在 Chrome 或 Edge 中点击
地址栏里的安装按钮，在手机上使用 **添加到主屏幕**。服务仍然需要保持运行。

没有 API key 时，翻译可以用 Firefox 的翻译模型在本机运行（选择 **本地翻译**，
再下载所用语言对的模型）。想要更好的翻译，新建一个 `.env` 文件并写入
API key，例如 `DEEPSEEK_API_KEY=sk-...`，然后在这个文件所在的目录启动
livesub（它从当前目录读取 `.env`）。

## 后端

在 **设置 → 后端** 中选择。

| 语音识别 | 配置 |
|---|---|
| Qwen3-ASR 0.6B / 1.7B（本地） | 在页面中下载（8 位量化 GGUF，1.2 / 2.8 GB）；1.7B 更准确，但需要性能较好的电脑。每个模型的延迟滑块旁边可以选择 CPU 或 GPU（Apple Silicon 上是 Metal，默认使用；Linux 和 Windows 上是 Vulkan，有 4 GB 以上显存的独立显卡时 1.7B 默认使用，其他情况默认用 CPU） |
| Cohere Transcribe 2 Nano / 2B（本地） | 在页面中下载（8 位量化 GGUF，0.5 / 2.3 GB）；支持 14 种语言（ar、de、el、en、es、fr、it、ja、ko、nl、pl、pt、vi、zh），Nano 在日语对话上比 Qwen 准确得多，CPU 占用也更低；2B 需要 GPU，有 4 GB 以上显存的独立显卡时默认使用 |
| Qwen 云端 | `DASHSCOPE_API_KEY`（有背景音乐时最好的云端选项） |
| OpenAI Realtime | `OPENAI_API_KEY`（干净人声效果最好） |
| Gemini Live | `GEMINI_API_KEY` |
| Gemini Live Translate | `GEMINI_API_KEY`；识别和翻译一起完成：翻译选 **Gemini Live Translate（内置）** 时双语字幕最快（说完约 1 秒出原文，译文再晚 0.2 秒）。自动识别说话的语言，所以“源语言”设置不起作用；偶尔译文会落到相邻的一句上 |
| Voxtral 4B（本地） | 编译 [voxtral.c](https://github.com/antirez/voxtral.c)，设置 `VOXTRAL_BIN` 和 `VOXTRAL_MODEL_DIR` |

| 翻译 | 配置 |
|---|---|
| DeepSeek | `DEEPSEEK_API_KEY`（最便宜） |
| Claude Haiku / Sonnet | `ANTHROPIC_API_KEY`（质量最好） |
| Gemini | `GEMINI_API_KEY` |
| Gemini Live Translate（内置） | 仅配合 Gemini Live Translate 语音识别使用；直接从音频翻译，不使用场景说明和术语表（人名等专有名词译法不稳定）。目标语言是中文时偶尔会输出繁体 |
| Ollama、LM Studio、OpenRouter 等 | 在 `livesub.toml` 中添加一项 |
| 本地翻译 | 无需配置；在页面中下载所用语言对的模型（每个方向 50–70 MB） |

本地翻译使用 Firefox 翻译网页所用的模型，在 CPU 上运行（每句约 20–60 ms，
内存 300–600 MB）。所有模型都是与英语互译，其他语言对要经英语中转，需要两个
模型。它逐句独立翻译，不使用场景说明和术语表，人名常常译错。选择 **自动检测**
时，按文字判断每句的语言，拉丁字母一律当作英语。

**调研**（设置 → 会话）根据你输入的主题做网页搜索，自动填写场景说明和术语表。
在按钮旁边选择搜索引擎：通过 Gemini 的 Google 搜索（`GEMINI_API_KEY`）、Claude
的网页搜索（`ANTHROPIC_API_KEY`）或 DeepSeek 的网页搜索（`DEEPSEEK_API_KEY`）。

## 配置

`.env`（API key 和其他覆盖项）和 `livesub.toml`（额外的翻译后端）都从启动
livesub 时所在的目录读取。全部选项见安装包中的 `.env.example` 和
`livesub.toml.example`。语音识别模型放在 quickasr 的缓存目录（macOS 和 Linux 上是
`~/.cache/quickasr`，Windows 上是 `%LOCALAPPDATA%\quickasr`，可用 `QUICKASR_CACHE`
修改），和 `quickasr` 命令共用一份；翻译模型下载到系统的数据目录（例如 macOS 上的
`~/Library/Application Support/livesub`），可用 `LIVESUB_DATA_DIR` 修改；
下载慢时可以设置 `HF_ENDPOINT` 使用 Hugging Face 镜像（例如
`HF_ENDPOINT=https://hf-mirror.com`），翻译模型的镜像用 `MT_ENDPOINT` 设置。

livesub 默认监听 `127.0.0.1:1222`。想在手机等其他设备上看字幕，用
`livesub --host 0.0.0.0` 启动，然后访问 `http://<这台电脑的 IP>:1222`；此时同一
网络里的任何人都能使用它，包括你的 API key。`--port` 可以换端口。

本地语音识别支持 macOS 13.3+、Linux（x86-64 需支持 AVX2，或 arm64；
glibc 2.28+）和 Windows（x86-64，需支持 AVX2）。其他系统请使用云端后端。

## 桌面版（预览）

同样的字幕，放在独立的应用里，并多了两样浏览器做不到的事：**系统声音** 采集
这台电脑播放的任何声音（任何应用，不限于浏览器标签页）；**弹出** 会打开一个
无边框、透明的字幕悬浮窗，可以盖在全屏视频上。拖动任意位置即可移动；勾选
**鼠标穿透**（在 **收回** 旁边）后，点击会穿过
悬浮窗落到下面的窗口上。

系统声音支持 macOS 14.2+ 和 Windows；Linux 上请用麦克风配合 PulseAudio 或
PipeWire 的 monitor。桌面版从自己的设置文件夹读取 `.env`（**设置 → 打开设置
文件夹**，改完后点旁边的 **重启服务**），下载的模型和命令行版的 livesub 共用。

从 [Releases](https://github.com/nexustar/livesub/releases) 下载：macOS（Apple
Silicon）、Windows（x64）和 Linux（x64 AppImage）。macOS 版已签名并经过公证；
Windows 版暂未签名，打开方法见 Release 说明。克隆源码后（见下文），用 `npm run desktop` 运行，用
`npm run desktop:dist` 在 `release/` 中生成安装包（其他架构加 `-- --x64` 或
`-- --arm64`）。

## 从源码运行

```bash
git clone https://github.com/nexustar/livesub && cd livesub
npm install
npm start
```

此时 `.env` 和 `livesub.toml` 放在克隆下来的目录中。

## 许可证

MIT。`vendor/bergamot` 中是 Mozilla 的翻译引擎（MPL-2.0，附有其所用各库的
许可证）；翻译模型属于 Mozilla，采用 MPL-2.0。
