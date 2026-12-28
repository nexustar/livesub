// UI translations, gettext-style: the English text is the key and a missing
// entry falls back to it. `{name}` placeholders take t()'s vars. Server
// messages stay English.

const LS_UI_LANG = "livesub.uiLang";

// Shown in the Display tab, each in its own language.
export const UI_LANGS = [["en", "English"], ["zh", "简体中文"]];

const LOCALES = {
  zh: {
    // Toolbar
    "Start": "开始",
    "Stop": "停止",
    "Audio source": "音频来源",
    "Mic": "麦克风",
    "Tab": "标签页",
    "System audio": "系统声音",
    "audio level": "音量",
    "Settings": "设置",
    "Close": "关闭",
    "Show captions in an always-on-top window": "在置顶小窗中显示字幕",
    "Pop out": "弹出",
    "Clear": "清空",
    "Captions are in the pop-out window.": "字幕正显示在弹出窗口中。",
    "Bring back": "收回",
    "Click-through": "鼠标穿透",

    // Status line
    "idle": "空闲",
    "listening": "正在听",
    "connecting…": "正在连接…",
    "reconnecting…": "正在重连…",
    "disconnected": "已断开",
    "disconnected, retrying in {s}s…": "已断开，{s} 秒后重试…",
    "error: {message}": "错误：{message}",
    "Translation failed ({backend}): {message}": "翻译失败（{backend}）：{message}",
    "The API address has to start with http:// or https://.": "API 地址需要以 http:// 或 https:// 开头。",
    "error: {message}; retrying in {s}s…": "错误：{message}；{s} 秒后重试…",
    "requesting mic…": "正在请求麦克风…",
    "pick a tab/window with audio…": "请选择一个有声音的标签页…",
    "starting system audio capture…": "正在开始采集系统声音…",
    "no speech-to-text backend configured": "没有可用的语音识别后端",
    "download the speech-to-text model first": "请先下载语音识别模型",
    "download the translation models first": "请先下载翻译模型",
    "Tab capture isn't supported in this browser.": "此浏览器不支持标签页音频采集。",
    "No audio track delivered.": "没有收到音频。",
    "Firefox on Linux Wayland can't capture tab audio. Try Chrome or Chromium, or route system audio through a PipeWire virtual mic and use Mic.":
      "Linux Wayland 上的 Firefox 无法采集标签页音频。请改用 Chrome 或 Chromium，或者把系统音频接到 PipeWire 虚拟麦克风后使用“麦克风”。",
    "Pick a tab (not “Entire screen” or “Window”) and turn on “Share tab audio”.":
      "请选择一个标签页（不要选“整个屏幕”或“窗口”），并勾选“分享标签页音频”。",
    "Couldn't capture system audio. On Linux it needs PulseAudio or PipeWire with pipewire-pulse; otherwise route a monitor into a virtual mic and use Mic.":
      "无法采集系统声音。Linux 上需要 PulseAudio，或带 pipewire-pulse 的 PipeWire；否则请把 monitor 接到虚拟麦克风后使用“麦克风”。",

    // Settings tabs
    "Session": "会话",
    "Backends": "后端",
    "Display": "显示",

    // Session tab
    "Source language": "源语言",
    "Auto-detect": "自动检测",
    "Chinese": "中文",
    "English": "英语",
    "Japanese": "日语",
    "Korean": "韩语",
    "Spanish": "西班牙语",
    "French": "法语",
    "German": "德语",
    "Italian": "意大利语",
    "Portuguese": "葡萄牙语",
    "Russian": "俄语",
    "Arabic": "阿拉伯语",
    "Target language": "目标语言",
    "Topic for research": "调研主题",
    "optional": "可选",
    "e.g. μ's Final Live concert; ICASSP 2026 keynote; FromSoftware Elden Ring stream":
      "例如：μ's Final Live 演唱会；ICASSP 2026 主题演讲；FromSoftware《艾尔登法环》直播",
    "Research": "调研",
    "Fills in Scene and Glossary from a web search.": "通过网页搜索自动填写场景说明和术语表。",
    "Scene summary": "场景说明",
    "e.g. Live concert by Japanese idol group μ's; use casual Chinese fan-slang and preserve idol terminology like 推し / ペンライト.":
      "例如：日本偶像组合 μ's 的演唱会；用轻松的中文饭圈用语，保留 推し / ペンライト 等偶像术语。",
    "Notes for the translator: setting, tone, style.": "给翻译的说明：场合、语气、风格。",
    "Glossary": "术语表",
    "Names and terms in the source language, comma-separated.": "源语言中的人名和术语，用逗号分隔。",
    "Type a topic first.": "请先填写调研主题。",
    "Researching (may take 5–15s)…": "正在调研（需要 5–15 秒）…",
    " via {backend}": "（{backend}）",
    "Search engine": "搜索引擎",
    "Google Search (Gemini)": "Google 搜索（Gemini）",
    "Claude web search": "Claude 网页搜索",
    "DeepSeek web search": "DeepSeek 网页搜索",
    " (1 web search)": "（1 次网页搜索）",
    " ({n} web searches)": "（{n} 次网页搜索）",
    "Generated{via}: scene ({scene} chars) + glossary ({glossary} chars){searches}. Edit below as needed.":
      "已生成{via}：场景说明 {scene} 字，术语表 {glossary} 字{searches}。可在下方修改。",
    "Failed: {error}": "失败：{error}",

    // Backends tab
    "Speech-to-text backend": "语音识别后端",
    "Translation backend": "翻译后端",
    "(none configured)": "（未配置）",
    "{label} — not downloaded": "{label}（未下载）",
    // Backend labels from /api/backends
    "Qwen (small, local)": "Qwen（小，本地）",
    "Qwen (large, local)": "Qwen（大，本地）",
    "Cohere (small, local)": "Cohere（小，本地）",
    "Cohere (large, local)": "Cohere（大，本地）",
    "Voxtral (local)": "Voxtral（本地）",
    "Qwen ASR (Cloud)": "Qwen ASR（云端）",
    "None (transcript only)": "无（仅转写）",
    "Local translation": "本地翻译",
    "Gemini Live Translate (built in)": "Gemini Live Translate（内置）",
    "Speech-to-text models": "语音识别模型",
    "Translation models": "翻译模型",
    "The scene summary is only used with LLM translation (Claude, DeepSeek, Gemini, …).":
      "场景说明只在使用大模型翻译（Claude、DeepSeek、Gemini 等）时生效。",
    "These are only used with LLM translation (Claude, DeepSeek, Gemini, …).":
      "以下各项只在使用大模型翻译（Claude、DeepSeek、Gemini 等）时生效。",
    "Downloads go to {dir}": "下载位置：{dir}",
    "Ready": "就绪",
    "Ready · a smaller version is available ({size}); updating deletes the old files once it is downloaded":
      "就绪 · 有更小的新版（{size}），下载完成后会删除旧文件",
    "Ready · preparing the GPU…": "就绪 · 正在准备 GPU…",
    "preparing the GPU for this model, once only (about half a minute); captions will catch up…":
      "首次使用，正在为这个模型准备 GPU（约半分钟），之后字幕会补上…",
    "Ready · updating {pct}% · {done} / {size}": "就绪 · 正在更新 {pct}% · {done} / {size}",
    "Ready · update paused at {pct}%": "就绪 · 更新已暂停，{pct}%",
    "Ready · update failed: {error}": "就绪 · 更新失败：{error}",
    "Update": "更新",
    "Ready · files of an older version, no longer used, take {size}": "就绪 · 旧版文件已不再使用，占 {size}",
    "Delete old files": "删除旧文件",
    "Ready — from {env}": "就绪（来自 {env}）",
    "{env} points to a missing directory: {dir}": "{env} 指向的目录不存在：{dir}",
    "Downloading {pct}% · {done} / {size}": "正在下载 {pct}% · {done} / {size}",
    "Downloading {pct}% of {size}…": "正在下载 {pct}%，共 {size}…",
    "Downloaded — loading…": "已下载，正在加载…",
    "Download failed: {error}": "下载失败：{error}",
    "Partly downloaded · {pct}% of {size}": "已下载一部分 · {pct}%，共 {size}",
    "Not downloaded yet · {size}": "尚未下载 · {size}",
    "Paused at {pct}%": "已暂停，{pct}%",
    "Not downloaded": "未下载",
    "Download": "下载",
    "Resume": "继续",
    "Retry": "重试",
    "Cancel": "取消",
    "Delete": "删除",
    "Delete {label} ({size})?": "删除 {label}（{size}）？",
    "{label}: latency vs. CPU": "{label}：延迟与 CPU 占用",
    "{label}: device": "{label}：运行设备",
    "Lower latency": "延迟更低",
    "Lower CPU": "CPU 更省",
    // Local translation
    "No local model translates into “{lang}”.": "没有能译成“{lang}”的本地模型。",
    "No local model translates from {lang}.": "没有能翻译{lang}的本地模型。",
    "No local models for {src} → {tgt}.": "没有 {src} → {tgt} 的本地模型。",
    "With Auto-detect, each sentence's language is guessed from its script (Latin script counts as English), and only languages with downloaded models are translated. Pick the source language to download its models.":
      "自动检测时按文字判断每句的语言（拉丁字母一律当作英语），只翻译已下载模型的语言。选定源语言后即可下载对应模型。",
    "Source and target are the same language: captions show the transcript.": "源语言和目标语言相同，字幕直接显示转写。",
    "Translation models for {path} ({size})": "需要 {path} 的翻译模型（{size}）",
    "Models from Firefox: {path}": "模型来自 Firefox：{path}",
    // Services tab
    "Services": "服务商",
    "API keys and more models…": "API 密钥与更多模型…",
    "API keys for cloud speech-to-text and translation. They are saved on this computer, encrypted with its keychain.":
      "云端语音识别和翻译所用的 API 密钥。密钥保存在本机，并用系统钥匙串加密。",
    "Cloud services are set in .env or livesub.toml in the folder livesub runs from; a change applies the next time captions start.":
      "云端服务在 livesub 运行目录下的 .env 或 livesub.toml 中配置，改动在下次开始字幕时生效。",
    "No key": "未设置密钥",
    "No key needed": "无需密钥",
    "Off in livesub.toml": "已在 livesub.toml 中关闭",
    "Use this service": "启用该服务",
    "Key from .env": "密钥来自 .env",
    "Key from livesub.toml": "密钥来自 livesub.toml",
    "Paste API key": "粘贴 API 密钥",
    "Paste a new key to replace it": "粘贴新密钥以替换",
    "Save": "保存",
    "Test": "测试",
    "Copy": "复制",
    "Remove key": "移除密钥",
    "Get a key": "获取密钥",
    "Add this line with your key to .env in the folder livesub runs from. It applies the next time captions start.":
      "把这一行连同你的密钥加到 livesub 运行目录下的 .env 中，下次开始字幕时生效。",
    "Checking…": "检查中…",
    "The key works": "密钥可用",
    "Connected": "已连接",
    "{what} — {n} models": "{what}，共 {n} 个模型",
    "Models in the translation list: {n}": "翻译列表中的模型：{n} 个",
    "Recommended": "推荐",
    "Filter models": "筛选模型",
    "Set a key to see all of its models.": "设置密钥后可查看它的全部模型。",
    "Show all models of this service": "显示该服务的全部模型",
    "Model name": "模型名称",
    "Add": "添加",
    "To change this list, set models under [providers.{id}] in livesub.toml.": "要修改此列表，请在 livesub.toml 的 [providers.{id}] 下设置 models。",
    "Advanced": "高级",
    "API address": "API 地址",
    "The service's own address": "服务的默认地址",
    "Remove this service": "移除此服务",
    "Remove {label}?": "移除 {label}？",
    "Add a service…": "添加服务…",
    "Name": "名称",
    "API type": "API 类型",
    "OpenAI-compatible": "兼容 OpenAI",
    "Anthropic-compatible": "兼容 Anthropic",
    "API key": "API 密钥",
    "Model downloads": "模型下载",
    "Where local models are downloaded from. Set a mirror if downloads are slow or blocked.": "本地模型的下载地址。下载缓慢或无法访问时可改用镜像。",
    "Couldn't save: {error}": "保存失败：{error}",
    "This computer has no keychain to protect the key. Put it in .env instead (Open settings folder).":
      "本机没有可用于保护密钥的钥匙串，请改为写入 .env（打开设置文件夹）。",
    "Advanced settings go in .env in the settings folder.": "高级设置写在设置文件夹的 .env 中。",
    // Service descriptions (from the server)
    "Translation (Claude) and web search": "翻译（Claude）与搜索",
    "Translation and web search": "翻译与搜索",
    "Speech-to-text, translation and web search": "语音识别、翻译与搜索",
    "Speech-to-text (OpenAI Realtime); translation with a model you add": "语音识别（OpenAI Realtime）；添加模型后可用于翻译",
    "Speech-to-text (Qwen ASR)": "语音识别（通义 Qwen ASR）",
    "Alibaba Cloud Model Studio": "阿里云百炼",
    "Local speech-to-text isn't supported on this computer yet. Add the key of a cloud service instead.":
      "这台电脑暂不支持本地语音识别，请改为添加一个云端服务的密钥。",
    "Open Settings → Services": "打开 设置 → 服务商",
    "Open settings folder": "打开设置文件夹",
    "Restart server": "重启服务",

    // Display tab
    "Interface language": "界面语言",
    "Follow browser": "跟随浏览器",
    "Follow system": "跟随系统",
    "Large captions": "大字幕",
    "For viewing from a distance.": "适合远距离观看。",
    "Debug mode": "调试模式",
    "Diagnostic badges and extra, less tested source languages.": "显示诊断指标，并提供更多尚未充分测试的源语言。",

    // Welcome card
    "Speech-to-text isn't available": "语音识别不可用",
    "QWEN_ASR_BIN in .env points to a missing file. Fix or remove it, then restart livesub.":
      ".env 中的 QWEN_ASR_BIN 指向的文件不存在。请修正或删除它，然后重启 livesub。",
    "Local speech-to-text isn't supported on this computer yet. Add a cloud API key (e.g. DASHSCOPE_API_KEY) to .env and restart livesub.":
      "这台电脑暂不支持本地语音识别。请在 .env 中添加一个云端 API key（例如 DASHSCOPE_API_KEY），然后重启 livesub。",
    "Details: {reason}.": "详情：{reason}。",
    "The desktop app reads .env from its settings folder: {open}, then Settings → Restart server.":
      "桌面版从设置文件夹读取 .env：{open}，改完后点 设置 → 重启服务。",
    "open it": "打开文件夹",
    "Download a speech model": "下载语音模型",
    "Choose a translation": "选择翻译方式",
    "AI model": "大模型翻译",
    "More accurate: follows the context, your scene summary and glossary. Needs an API key, billed by the service. The recognized text is sent to it.":
      "更准确，会结合上下文、场景说明和术语表。需要 API 密钥，由服务商按用量计费。识别出的文字会发给服务商。",
    "Set up": "设置",
    "Use {label}": "使用 {label}",
    "Offline": "离线翻译",
    "Free, nothing leaves this computer. Less accurate: translates each sentence on its own.": "免费，内容不离开本机。逐句翻译，准确度较低。",
    "Spoken language…": "对方说的语言…",
    "Download · {size}": "下载 · {size}",
    "Show the transcript only": "只看原文，不翻译",
    "loading the speech model…": "正在加载语音模型…",
    "the connection to {host} broke off; try again": "与 {host} 的连接中断，请重试",
    "can't reach {host}. Check the network, or set a mirror in Settings → Services": "连不上 {host}。请检查网络，或在“设置 → 服务商”中设置下载镜像",
    "can't reach {host}. Check the network, or set a mirror in livesub.toml: {key} under [mirrors]": "连不上 {host}。请检查网络，或在 livesub.toml 的 [mirrors] 中设置镜像 {key}",
    "Runs offline on this computer.": "在本机离线运行。",
    "Standard": "标准",
    "Fast, runs on most computers. 14 languages, including English, Chinese, Japanese and Korean.":
      "速度快，大多数电脑都能运行。支持英、中、日、韩等 14 种语言。",
    "More languages": "多语言",
    "30 languages, better at Chinese. Best with a discrete GPU or Apple silicon.": "支持 30 种语言，中文更准。建议有独立显卡或 Apple 芯片。",
    "recommended": "推荐",
    "More models": "更多模型",
    "{env} in .env points to a missing directory: {dir}": ".env 中的 {env} 指向的目录不存在：{dir}",
    "{size} · Downloaded": "{size} · 已下载",
    "Use": "使用",
    "Paused at {pct}% · {size}": "已暂停，{pct}% · {size}",
    "Ready to caption": "准备就绪",
    "Pick {mic}, or {tab} for a browser tab (turn on “Share tab audio”).":
      "选择{mic}，或选择{tab}来采集浏览器标签页的声音（勾选“分享标签页音频”）。",
    "Pick {mic}, or {system} for the sound this computer plays.": "选择{mic}，或选择{system}来采集这台电脑播放的声音。",
    "Press {start}.": "点击{start}。",
    "For better translations, fill in the scene summary and glossary in {link}.": "在{link}中填写场景说明和术语表，翻译会更准确。",
    "Settings → Session": "设置 → 会话",
    "Speech-to-text: {asr}": "语音识别：{asr}",
    "Translation: off": "翻译：关闭",
    "Translation: {tr} · {src} → {tgt}": "翻译：{tr} · {src} → {tgt}",
  },
};

let dict = null;

export function savedUiLang() {
  return localStorage.getItem(LS_UI_LANG) || "auto";
}

// "auto": the first of the preferred languages we have (any Chinese gets the
// zh table), the system's in the desktop app, else the browser's.
function autoLang() {
  const prefs = window.livesub?.languages?.length ? window.livesub.languages
    : navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const l of prefs) {
    const m = /^(zh|en)(?:[-_.@]|$)/i.exec(l);
    if (m) return m[1].toLowerCase();
  }
  return "en";
}

export function setUiLang(pref) {
  localStorage.setItem(LS_UI_LANG, pref);
  const lang = pref === "auto" ? autoLang() : pref;
  dict = LOCALES[lang] || null;
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  applyI18n(document);
}

export function t(msg, vars) {
  const s = dict?.[msg] ?? msg;
  return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s;
}

// Like t(), but placeholders may be DOM nodes: returns the pieces to append.
export function tNodes(msg, nodes) {
  return t(msg).split(/(\{\w+\})/).filter(Boolean)
    .map((p) => (/^\{\w+\}$/.test(p) && p.slice(1, -1) in nodes ? nodes[p.slice(1, -1)] : p));
}

// Markup text: data-i18n for the element's text, data-i18n-title /
// -placeholder / -aria-label for attributes. The English is kept in the data
// attribute, so switching back needs no reload.
export function applyI18n(root) {
  for (const el of root.querySelectorAll("[data-i18n]")) {
    if (!el.dataset.i18n) el.dataset.i18n = el.textContent.trim();
    el.textContent = t(el.dataset.i18n);
  }
  for (const attr of ["title", "placeholder", "aria-label"]) {
    for (const el of root.querySelectorAll(`[data-i18n-${attr}]`)) {
      const key = el.getAttribute(`data-i18n-${attr}`) || el.getAttribute(attr);
      el.setAttribute(`data-i18n-${attr}`, key);
      el.setAttribute(attr, t(key));
    }
  }
}
