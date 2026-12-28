# livesub

[English](README.md) | 简体中文

为直播、视频和通话生成实时双语字幕的桌面应用，支持 macOS、Windows 和 Linux。
它可以为这台电脑播放的任何声音或麦克风生成字幕，并让字幕悬浮在全屏视频上。
语音识别可以完全在本机用 Qwen3-ASR 运行，有背景音乐时也能保持准确；翻译由
云端或本地的大模型完成，也可以用 Firefox 的翻译模型离线进行。

![livesub 为英语语音显示中文字幕](docs/screenshot.png)

## 安装

| | |
|---|---|
| macOS（Apple 芯片） | [Mac App Store](https://apps.apple.com/app/id6843081931)（中国大陆区暂未上架），或从 [Releases](https://github.com/nexustar/livesub/releases/latest) 下载 `.dmg` |
| Windows（x64） | 从 [Releases](https://github.com/nexustar/livesub/releases/latest) 下载 `.exe`；安装包暂未签名，出现 SmartScreen 提示时点 **更多信息 → 仍要运行** |
| Linux（x64） | 从 [Releases](https://github.com/nexustar/livesub/releases/latest) 下载 `.AppImage`，加上可执行权限（`chmod +x`）后运行 |

新版本会先发布到 Releases。想在浏览器里看字幕，或者在服务器上运行，见
[命令行版](#命令行版)。

## 快速开始

1. 按提示下载语音模型。
2. 选择翻译方式。大模型的翻译效果最好：在 **设置 → 服务商** 中填写 DeepSeek、
   Claude 或 Gemini 的 API 密钥。没有密钥时，可以选离线翻译，下载所用语言的
   模型。
3. 选择 **系统声音**（这台电脑播放的声音）或 **麦克风**，点击 **开始**。

**弹出** 会打开一个透明的字幕悬浮窗，可以盖在全屏视频上。拖动任意位置即可
移动；勾选 **鼠标穿透**（在 **收回** 旁边）后，点击会穿过悬浮窗落到下面的窗口上。

界面语言跟随系统（中文或英文），可以在 **设置 → 显示** 中修改。

系统声音需要 macOS 14.2+、Windows，或带有 PulseAudio 或 PipeWire
（`pipewire-pulse`）的 Linux。如果在你的 Linux 上不能用，请用麦克风配合 monitor
音源。

## 翻译

在 **设置 → 后端** 中选择。

| 翻译 | 需要 |
|---|---|
| DeepSeek | DeepSeek 的 API 密钥（最便宜） |
| Claude Haiku / Sonnet | Anthropic 的 API 密钥（质量最好） |
| Gemini | Gemini 的 API 密钥 |
| Gemini Live Translate（内置） | Gemini 的 API 密钥，且语音识别也选 Gemini Live Translate；直接从音频翻译，不使用场景说明和术语表（人名等专有名词译法不稳定） |
| 这些服务的其他模型；Ollama、LM Studio、OpenRouter 等 | 在 **设置 → 服务商** 中添加 |
| 本地翻译（离线） | 在应用中下载所用语言对的模型（每个方向 50–70 MB） |

用大模型翻译时，在 **设置 → 会话** 中填写场景说明和术语表，翻译会更准确。那里的
**调研** 可以根据网页搜索自动填写，搜索通过 Gemini（Google 搜索）、Claude 或
DeepSeek 进行。

本地翻译使用 Firefox 翻译网页所用的模型，在 CPU 上运行（每句约 20–60 ms，
内存 300–600 MB）。所有模型都是与英语互译，其他语言对要经英语中转，需要两个
模型。它逐句独立翻译，不使用场景说明和术语表，人名常常译错。选择 **自动检测**
时，按文字判断每句的语言，拉丁字母一律当作英语。

## 语音识别

在 **设置 → 后端** 中选择。

| 语音识别 | 需要 |
|---|---|
| Qwen3-ASR 0.6B / 1.7B（本地） | 在应用中下载（8 位量化 GGUF，1.2 / 2.8 GB）；1.7B 更准确，建议有独立显卡或 Apple 芯片。每个模型的延迟滑块旁边可以选择 CPU 或 GPU |
| Cohere Transcribe 2 Nano / 2B（本地） | 在应用中下载（8 位量化 GGUF，0.5 / 2.3 GB）；支持 14 种语言（ar、de、el、en、es、fr、it、ja、ko、nl、pl、pt、vi、zh），Nano 在日语对话上比 Qwen 准确得多，CPU 占用也更低；2B 需要 GPU，有 4 GB 以上显存的独立显卡时默认使用 |
| Qwen 云端 | 阿里云百炼的 API 密钥（有背景音乐时最好的云端选项） |
| OpenAI Realtime | OpenAI 的 API 密钥（干净人声效果最好） |
| Gemini Live | Gemini 的 API 密钥 |
| Gemini Live Translate | Gemini 的 API 密钥；识别和翻译一起完成：翻译选 **Gemini Live Translate（内置）** 时双语字幕最快（说完约 1 秒出原文，译文再晚 0.2 秒）。自动识别说话的语言，所以“源语言”设置不起作用；偶尔译文会落到相邻的一句上 |

本地语音识别支持 macOS 13.3+、Linux（x86-64 需支持 AVX2，或 arm64；
glibc 2.28+）和 Windows（x86-64，需支持 AVX2）。其他系统请使用云端后端。

## 设置和文件

**设置 → 服务商** 中可以填写 API 密钥（粘贴、测试、保存，下次点 **开始** 时
生效），选择把每个服务的哪些模型加入翻译列表，添加自己的服务（兼容 OpenAI 或
Anthropic API 即可），以及在模型下载缓慢或无法访问时设置下载镜像。服务旁边的
开关可以停用它而不删除密钥。密钥用系统的钥匙串加密保存（macOS 钥匙串、Windows
DPAPI、Linux 桌面的密钥环）。

高级设置写在设置文件夹的 `.env` 中（在该页点 **打开设置文件夹**，改完后点
**重启服务**），全部选项见 [`.env.example`](.env.example)。

语音模型放在 quickasr 的缓存目录（macOS 和 Linux 上是 `~/.cache/quickasr`，
Windows 上是 `%LOCALAPPDATA%\quickasr`，可用 `QUICKASR_CACHE` 修改），和
`quickasr` 命令共用一份，在 livesub 中删除后两边都不能再用。翻译模型下载到系统的
数据目录（例如 macOS 上的 `~/Library/Application Support/livesub`），可用
`LIVESUB_DATA_DIR` 修改。Mac App Store 版的模型单独存放，不与其他版本共用。

## 命令行版

同样的字幕，由一个小服务提供，在浏览器页面中显示。它采集浏览器标签页或麦克风，
不能采集系统声音。需要 Node.js 22.15+，以及 Chrome 或 Edge（用于采集标签页
音频）。

```bash
npm install -g livesub
livesub
```

打开 <http://localhost:1222>，按提示下载语音模型，选择 **麦克风** 或
**标签页**，然后点击 **开始**。**弹出** 会把字幕放进一个置顶的小窗口。

livesub 从启动时所在的目录读取两个文件，每次点 **开始** 都会重新读取，不用重启：

- `.env`：API 密钥（`DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、
  `OPENAI_API_KEY`、`DASHSCOPE_API_KEY`），每行一个 `名称=密钥`；以及高级设置
  （见 `.env.example`）。环境中已有的变量优先于这个文件。
- `livesub.toml`（可选）：某个服务的更多模型、自己的服务和下载镜像：

  ```toml
  [providers.anthropic]
  models = ["claude-opus-5-5"]      # 推荐模型之外再加的

  [providers.ollama]
  label = "Ollama"
  api = "openai"
  base_url = "http://localhost:11434/v1"
  models = ["qwen3:8b"]

  [mirrors]
  hf = "https://hf-mirror.com"
  ```

  全部字段见 `livesub.toml.example`。**设置 → 服务商** 会显示 livesub 读到的
  配置，也可以测试密钥。

livesub 默认监听 `127.0.0.1:1222`。想在手机等其他设备上看字幕，用
`livesub --host 0.0.0.0` 启动，然后访问 `http://<这台电脑的 IP>:1222`；此时同一
网络里的任何人都能使用它，包括你的 API 密钥。`--port` 可以换端口。

想让页面拥有独立窗口，可以把它安装成应用：在 Chrome 或 Edge 中点击地址栏里的
安装按钮，在手机上使用 **添加到主屏幕**。服务仍然需要保持运行。

## 从源码运行

```bash
git clone https://github.com/nexustar/livesub && cd livesub
npm install
npm run desktop    # 桌面版
npm start          # 浏览器页面用的服务
```

`npm run desktop:dist` 在 `release/` 中生成安装包（其他架构加 `-- --x64` 或
`-- --arm64`）。用 `npm start` 时，`.env` 和 `livesub.toml` 放在克隆下来的目录中。

## 许可证

MIT。`vendor/bergamot` 中是 Mozilla 的翻译引擎（MPL-2.0，附有其所用各库的
许可证）；翻译模型属于 Mozilla，采用 MPL-2.0。
