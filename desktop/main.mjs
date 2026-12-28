// Desktop app: the caption server (dist/server.js) in a utility process, its
// page in a window, plus system audio and an always-on-top caption overlay
// (the page offers them when it finds window.livesub, preload.cjs).

import {
  app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, safeStorage, screen, session, shell, utilityProcess,
} from "electron";
import { randomBytes } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// App root: dist/, static/ and desktop/ sit below it, in the repo and packaged.
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Chromium's profile and the desktop .env go in a folder of their own, not in
// the "livesub" data dir: the server keeps its models there, shared with the
// CLI (and on macOS "LiveSub" and "livesub" are the same folder).
// LIVESUB_DESKTOP_DIR: another folder, to try the app as a new user would see it.
app.setPath("userData", process.env.LIVESUB_DESKTOP_DIR || join(app.getPath("appData"), "livesub-desktop"));
const CONFIG_DIR = app.getPath("userData");
const ENV_FILE = join(CONFIG_DIR, ".env");
const STATE_FILE = join(CONFIG_DIR, "desktop.json");
const SETTINGS_FILE = join(CONFIG_DIR, "settings.json");
const LOG_FILE = join(CONFIG_DIR, "server.log");

// Loopback audio on Linux (PulseAudio or pipewire-pulse).
if (process.platform === "linux") app.commandLine.appendSwitch("enable-features", "PulseaudioLoopbackForScreenShare");

// Native menu text; the page has its own (static/i18n.js).
const MENU_ZH = {
  "File": "文件",
  "Open Settings Folder": "打开设置文件夹",
  "Restart Server": "重启服务",
  "Click-through Captions": "字幕窗口鼠标穿透",
  "The caption server stopped": "字幕服务已停止",
  "Restart": "重启",
  "Quit": "退出",
  "The caption server couldn't start": "字幕服务无法启动",
};
const tr = (s) => (systemUiLang() === "zh" ? MENU_ZH[s] ?? s : s);

// The first of the system's preferred languages the app has (static/i18n.js
// does the same with them for the page). After ready.
function systemUiLang() {
  for (const l of app.getPreferredSystemLanguages()) {
    const m = /^(zh|en)(?:[-_.@]|$)/i.exec(l);
    if (m) return m[1].toLowerCase();
  }
  return "en";
}

// ---------- saved state ----------

// The port is kept across launches: the page saves its settings in
// localStorage, which is per origin, port included.
let state = {};
try {
  state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
} catch {
  /* first run */
}
function saveState() {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error(`can't save ${STATE_FILE}: ${e.message}`);
  }
}

function listenOn(port) {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(null));
    s.listen(port, "127.0.0.1", () => {
      const got = s.address().port;
      s.close(() => resolve(got));
    });
  });
}

// The saved port when free, else a new one (the page's settings then reset).
async function pickPort() {
  if (state.port && (await listenOn(state.port))) return state.port;
  const port = await listenOn(0);
  state.port = port;
  saveState();
  return port;
}

// ---------- settings ----------

// What the Services tab saves: per service its API key (encrypted with the
// OS keychain, base64 in `key`), address and model choices, plus the download
// mirrors. Only this process reads and writes the file; the server gets the
// decrypted settings as a message and keeps them in memory.
let settings = { version: 1, providers: {}, mirrors: {} };

function loadSettings() {
  if (!existsSync(SETTINGS_FILE)) return;
  try {
    const d = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
    settings = { version: 1, providers: { ...d.providers }, mirrors: { ...d.mirrors } };
  } catch (e) {
    // Keep the unreadable file for a look and start over.
    console.error(`settings.json: ${e.message}`);
    try {
      renameSync(SETTINGS_FILE, `${SETTINGS_FILE}.bad`);
    } catch {
      // best effort
    }
  }
}

function saveSettings() {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = `${SETTINGS_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
  renameSync(tmp, SETTINGS_FILE);
}

// Linux without a keyring falls back to a fixed password: not protection.
function canEncrypt() {
  if (!safeStorage.isEncryptionAvailable()) return false;
  return process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text";
}

function settingsForServer() {
  const providers = {};
  for (const [id, p] of Object.entries(settings.providers)) {
    const { key, ...rest } = p;
    providers[id] = rest;
    if (!key) continue;
    try {
      providers[id].api_key = safeStorage.decryptString(Buffer.from(key, "base64"));
    } catch (e) {
      // Another keychain (a copied file, a new login): the key is gone.
      console.error(`settings.json: can't decrypt the key of ${id}: ${e.message}`);
    }
  }
  return { providers, mirrors: settings.mirrors };
}

let settingsSeq = 0;
const settingsWaiters = new Map();

// Resolves once the server runs on the settings.
function pushSettings(child = server) {
  if (!child) return Promise.resolve();
  const seq = ++settingsSeq;
  return new Promise((resolve) => {
    settingsWaiters.set(seq, resolve);
    child.postMessage({ type: "settings", seq, settings: settingsForServer() });
    setTimeout(() => settingsWaiters.delete(seq) && resolve(), 5000);
  });
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const text = (v) => (typeof v === "string" ? v.trim() : "");

// One service's changes from the Services tab. In `patch`, null clears a
// field; models maps a name to true / false, or null for the default.
async function saveProvider(id, patch) {
  if (!PROVIDER_ID.test(String(id)) || typeof patch !== "object" || patch === null) return { ok: false, error: "bad request" };
  if (patch.remove) {
    delete settings.providers[id];
  } else {
    const p = { ...settings.providers[id] };
    if (patch.api_key === null) delete p.key;
    else if (text(patch.api_key)) {
      if (!canEncrypt()) return { ok: false, error: "no-keychain" };
      p.key = safeStorage.encryptString(text(patch.api_key)).toString("base64");
      delete p.enabled;
    }
    // On is the default: only off is kept.
    if (patch.enabled === false) p.enabled = false;
    else if (patch.enabled === true) delete p.enabled;
    if (text(patch.base_url) && !/^(https?|wss?):\/\/\S+$/.test(text(patch.base_url))) return { ok: false, error: "bad-address" };
    for (const f of ["base_url", "label"]) {
      if (patch[f] === null || patch[f] === "") delete p[f];
      else if (text(patch[f])) p[f] = text(patch[f]);
    }
    if (patch.api === "openai" || patch.api === "anthropic") p.api = patch.api;
    if (typeof patch.models === "object" && patch.models !== null) {
      const models = { ...p.models };
      for (const [name, on] of Object.entries(patch.models)) {
        if (!text(name)) continue;
        if (typeof on === "boolean") models[text(name)] = on;
        else delete models[text(name)];
      }
      if (Object.keys(models).length) p.models = models;
      else delete p.models;
    }
    if (Object.keys(p).length) settings.providers[id] = p;
    else delete settings.providers[id];
  }
  saveSettings();
  await pushSettings();
  return { ok: true };
}

async function saveMirrors(patch) {
  for (const f of ["hf", "mt"]) {
    if (!(f in (patch ?? {}))) continue;
    if (/^https?:\/\//.test(text(patch[f]))) settings.mirrors[f] = text(patch[f]);
    else delete settings.mirrors[f];
  }
  saveSettings();
  await pushSettings();
  return { ok: true };
}

// ---------- server ----------

let server = null;
let serverUrl = "";
let quitting = false;
const log = createWriteStream(LOG_FILE, { flags: "w" });

// The API and /ws require this as a cookie (src/server.ts), which only our
// windows get: the port is open to every program on this computer.
const SESSION_TOKEN = randomBytes(32).toString("hex");

// Resolves with the server's URL once it listens. .env is read from
// CONFIG_DIR, but host and port are ours: the app never opens to the network.
async function startServer() {
  const port = await pickPort();
  const child = utilityProcess.fork(join(ROOT, "dist", "server.js"), [], {
    serviceName: "LiveSub server",
    stdio: "pipe",
    env: {
      ...process.env,
      // In the App Store's sandbox quickasr's cache can't be shared with its
      // command: the speech models stay in livesub's data dir, with the others.
      ...(process.mas && { QUICKASR_CACHE: join(app.getPath("appData"), "livesub") }),
      LIVESUB_CONFIG_DIR: CONFIG_DIR,
      LIVESUB_HOST: "127.0.0.1",
      LIVESUB_PORT: String(port),
      LIVESUB_SESSION_TOKEN: SESSION_TOKEN,
    },
  });
  server = child;
  for (const s of [child.stdout, child.stderr]) {
    s.on("data", (d) => {
      log.write(d);
      if (!app.isPackaged) process.stderr.write(d);
    });
  }
  return new Promise((resolve, reject) => {
    child.on("message", (m) => {
      if (m?.type === "settings-applied") {
        settingsWaiters.get(m.seq)?.();
        settingsWaiters.delete(m.seq);
      }
      if (m?.type === "listening") {
        const url = `http://127.0.0.1:${m.port}/`;
        // The page asks for the backends as it loads: settings first.
        pushSettings(child)
          .then(() => session.defaultSession.cookies.set({ url, name: "livesub_session", value: SESSION_TOKEN, httpOnly: true, sameSite: "strict" }))
          .then(() => resolve(url), reject);
      }
    });
    child.once("exit", (code) => {
      reject(new Error(`exited with code ${code}`));
      if (server === child && serverUrl && !quitting) serverDied(code);
    });
  });
}

async function stopServer() {
  const child = server;
  server = null;
  if (!child?.pid) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill();
  await exited;
}

async function restartServer() {
  await stopServer();
  serverUrl = "";
  try {
    serverUrl = await startServer();
  } catch (e) {
    return startFailed(e);
  }
  mainWindow?.loadURL(serverUrl);
}

async function serverDied(code) {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: "error",
    message: tr("The caption server stopped"),
    detail: `exit code ${code}. Log: ${LOG_FILE}`,
    buttons: [tr("Restart"), tr("Quit")],
  });
  if (response === 0) restartServer();
  else app.quit();
}

function startFailed(e) {
  dialog.showErrorBox(tr("The caption server couldn't start"), `${e.message}\n\nLog: ${LOG_FILE}`);
  app.quit();
}

// Opens the folder with .env, starting one from the commented example.
function openConfigDir() {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const example = join(ROOT, ".env.example");
  if (!existsSync(ENV_FILE) && existsSync(example)) copyFileSync(example, ENV_FILE);
  if (existsSync(ENV_FILE)) shell.showItemInFolder(ENV_FILE);
  else shell.openPath(CONFIG_DIR);
}

// ---------- windows ----------

let mainWindow = null;
let overlay = null;
let clickThrough = false;

// Saved bounds, if they still fit on a connected display.
function savedBounds(key, def) {
  const b = state[key];
  if (!b) return def;
  const area = screen.getDisplayMatching(b).workArea;
  const fits = b.x < area.x + area.width && b.x + b.width > area.x && b.y < area.y + area.height && b.y + b.height > area.y;
  return fits ? b : def;
}

function rememberBounds(win, key) {
  win.on("close", () => {
    state[key] = win.getNormalBounds();
    saveState();
  });
}

function isOwnPage(url) {
  return serverUrl !== "" && url.startsWith(serverUrl);
}

// The toolbar is the title bar (body.desktop-titlebar): traffic lights on
// macOS, window buttons drawn over it elsewhere, down to its 1px border. No
// menu bar there; the settings page has the File menu's items.
const TOOLBAR_HEIGHT = 46;
function titleBarOptions() {
  if (process.platform === "darwin") return { titleBarStyle: "hidden", trafficLightPosition: { x: 14, y: 16 } };
  return { titleBarStyle: "hidden", titleBarOverlay: { color: "#0a0a0a", symbolColor: "#999999", height: TOOLBAR_HEIGHT - 1 } };
}

// Linux takes a window's icon only from here, not from the AppImage.
const windowIcon = process.platform === "linux" ? { icon: join(ROOT, "static", "icon-192.png") } : {};

function createMainWindow() {
  mainWindow = new BrowserWindow({
    ...savedBounds("mainBounds", { width: 960, height: 680 }),
    minWidth: 360,
    minHeight: 160,
    title: "LiveSub",
    backgroundColor: "#0a0a0a",
    ...titleBarOptions(),
    ...windowIcon,
    webPreferences: {
      preload: join(ROOT, "desktop", "preload.cjs"),
      additionalArguments: [`--livesub-languages=${app.getPreferredSystemLanguages().join(",")}`],
    },
  });
  rememberBounds(mainWindow, "mainBounds");
  const wc = mainWindow.webContents;
  // Pop out opens about:blank under this name (app.js); links go to the browser.
  wc.setWindowOpenHandler(({ url, frameName }) => {
    if (frameName === "livesub-popout" && (url === "" || url === "about:blank")) {
      return { action: "allow", overrideBrowserWindowOptions: overlayOptions() };
    }
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  wc.on("did-create-window", setupOverlay);
  wc.on("will-navigate", (e, url) => {
    if (isOwnPage(url)) return;
    e.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  mainWindow.loadURL(serverUrl);
}

function overlayOptions() {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(820, area.width - 40);
  const def = { width, height: 220, x: area.x + Math.round((area.width - width) / 2), y: area.y + area.height - 260 };
  return {
    ...savedBounds("overlayBounds", def),
    minWidth: 240,
    minHeight: 80,
    title: "LiveSub",
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    ...(process.platform === "darwin" ? { type: "panel" } : {}),
    ...windowIcon,
    alwaysOnTop: true,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
  };
}

function setupOverlay(win) {
  overlay = win;
  // Above full-screen video too.
  win.setAlwaysOnTop(true, "screen-saver");
  // Without skipTransformProcessType, macOS drops the app's Dock icon for good;
  // a panel (overlayOptions) shows over full-screen apps without that.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  rememberBounds(win, "overlayBounds");
  win.on("closed", () => {
    if (overlay !== win) return;
    overlay = null;
    setClickThrough(false);
  });
  updateMenu();
}

// forward: mouse moves still reach the page (it hides its hover controls).
function setClickThrough(on) {
  clickThrough = Boolean(on) && overlay !== null;
  overlay?.setIgnoreMouseEvents(clickThrough, { forward: true });
  mainWindow?.webContents.send("click-through", clickThrough);
  updateMenu();
}

ipcMain.on("click-through", (e, on) => {
  if (e.sender === mainWindow?.webContents) setClickThrough(on);
});
ipcMain.on("open-config-dir", (e) => {
  if (e.sender === mainWindow?.webContents) openConfigDir();
});
ipcMain.on("restart-server", (e) => {
  if (e.sender === mainWindow?.webContents) restartServer();
});
// Only our own page, in the main window, changes settings.
const fromOwnPage = (e) => e.sender === mainWindow?.webContents && isOwnPage(e.senderFrame?.url ?? "");
ipcMain.handle("settings:provider", (e, id, patch) => (fromOwnPage(e) ? saveProvider(id, patch) : { ok: false, error: "refused" }));
ipcMain.handle("settings:mirrors", (e, patch) => (fromOwnPage(e) ? saveMirrors(patch) : { ok: false, error: "refused" }));

function updateMenu() {
  const isMac = process.platform === "darwin";
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: "appMenu" }] : []),
    {
      label: tr("File"),
      submenu: [
        { label: tr("Open Settings Folder"), click: openConfigDir },
        { label: tr("Restart Server"), click: restartServer },
        { type: "separator" },
        {
          label: tr("Click-through Captions"),
          type: "checkbox",
          checked: clickThrough,
          enabled: overlay !== null,
          click: () => setClickThrough(!clickThrough),
        },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ]));
}

// ---------- capture ----------

// The page talks only to the server, which makes the cloud calls: nothing it
// shows could send text elsewhere.
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function setupSession() {
  const ses = session.defaultSession;
  ses.webRequest.onHeadersReceived((details, callback) => {
    if (!isOwnPage(details.url)) return callback({});
    callback({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [CSP] } });
  });
  // Mic and screen capture for the server's page only.
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const own = isOwnPage(details.requestingUrl ?? "");
    callback(own && (permission === "media" || permission === "display-capture" || permission === "clipboard-sanitized-write"));
  });
  // Only the audio is used, but Chromium wants a video source: the page
  // itself, which needs no screen-recording permission (a screen would).
  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (!request.frame || !isOwnPage(request.frame.url) || !request.audioRequested) return callback(null);
    callback({ video: request.frame, audio: "loopback" });
  });
}

// ---------- startup ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.on("before-quit", () => {
    quitting = true;
  });
  app.on("window-all-closed", () => app.quit());

  app.whenReady().then(async () => {
    // The page is dark: so are the menus and dialogs.
    nativeTheme.themeSource = "dark";
    setupSession();
    updateMenu();
    loadSettings();
    try {
      serverUrl = await startServer();
    } catch (e) {
      return startFailed(e);
    }
    createMainWindow();
  });
}
