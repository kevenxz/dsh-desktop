"use strict";
/**
 * DeepSeek Harness Desktop —— Electron 主进程
 *
 * 在一个原生窗口中运行本机已有的 dsh web 部署：
 *  1. 解析 Node 运行时与 dsh CLI（打包后优先使用系统 Node，回退 ELECTRON_RUN_AS_NODE）
 *  2. 以子进程启动 `dsh --profile web --port <port>`（复用 $DSH_HOME：profile / 会话 / 凭据）
 *  3. 等待服务就绪后，用 BrowserWindow 加载本地 URL
 *  4. 托盘驻留：关闭窗口 = 隐藏；退出时整棵进程树随应用结束
 *
 * 环境变量 / 启动参数：
 *  --workspace <dir>     指定工作区根目录（agent 的 cwd），默认 %USERPROFILE%\DSHWorkspace
 *  DSH_DESKTOP_WORKSPACE 同上（环境变量形式）
 *  DSH_DESKTOP_PORT      固定端口（默认随机空闲端口）
 *  DSH_DESKTOP_NODE      指定 node 可执行文件路径
 *  DSH_DESKTOP_SMOKE=1   冒烟模式：页面加载成功后打印 SMOKE_OK 并退出（自动化验证用，不显示托盘）
 */
const { app, BrowserWindow, Tray, Menu, dialog, shell, nativeImage } = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const readline = require("node:readline");

const APP_TITLE = "DeepSeek Harness";
const URL_LINE_RE = /dsh web:\s+(https?:\/\/[^\s)]+)/;
const BOOT_TIMEOUT_MS = 60_000;
const SMOKE = process.env.DSH_DESKTOP_SMOKE === "1";

let mainWindow = null;
let tray = null;
let serverProc = null;
let serverUrl = null;
let wantQuit = false;
let bootSettled = false;

/* ── 日志 ─────────────────────────────────────────────────────────────── */
const logFile = () => path.join(app.getPath("userData"), "dsh-desktop.log");
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}`;
  try {
    fs.appendFileSync(logFile(), line + os.EOL);
  } catch {}
  console.log(line);
}

/* ── 路径解析 ─────────────────────────────────────────────────────────── */
function resolveDshBin() {
  const appRoot = app.isPackaged ? path.join(process.resourcesPath, "app") : path.join(__dirname, "..");
  const candidates = [
    path.join(appRoot, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
    // asar 布局的兜底（本轮构建已关闭 asar，保留以兼容旧产物）
    path.join(process.resourcesPath, "app.asar.unpacked", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
    path.join(process.resourcesPath, "app.asar", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

/** 解析用于启动 dsh 的 node 可执行文件；返回 {} 表示用 Electron 自身（ELECTRON_RUN_AS_NODE）。 */
function resolveNode() {
  const envNode = process.env.DSH_DESKTOP_NODE;
  if (envNode && fs.existsSync(envNode)) return { exe: envNode, useElectronNode: false };
  const probe = spawnSync("node", ["--version"], { encoding: "utf8", windowsHide: true });
  if (probe.status === 0 && !probe.error && /^v\d+/.test(String(probe.stdout))) return { exe: "node", useElectronNode: false };
  return { exe: process.execPath, useElectronNode: true };
}

function resolveWorkspace() {
  const argIndex = process.argv.indexOf("--workspace");
  if (argIndex !== -1 && process.argv[argIndex + 1]) return path.resolve(process.argv[argIndex + 1]);
  if (process.env.DSH_DESKTOP_WORKSPACE) return path.resolve(process.env.DSH_DESKTOP_WORKSPACE);
  const def = path.join(os.homedir(), "DSHWorkspace");
  fs.mkdirSync(def, { recursive: true });
  return def;
}

function iconPath(name) {
  const appRoot = app.isPackaged ? path.join(process.resourcesPath, "app") : path.join(__dirname, "..");
  const p = path.join(appRoot, "assets", name);
  return fs.existsSync(p) ? p : null;
}

/* ── 端口 ─────────────────────────────────────────────────────────────── */
function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/* ── 服务生命周期 ─────────────────────────────────────────────────────── */
async function startServer() {
  const dshBin = resolveDshBin();
  if (!dshBin) {
    dialog.showErrorBox(APP_TITLE, "未找到 dsh CLI（@deepseek-ai/dsh/lib/bin.js）。请检查安装是否完整。");
    app.exit(1);
    return;
  }
  const node = resolveNode();
  const workspace = resolveWorkspace();
  fs.mkdirSync(workspace, { recursive: true });
  const port = process.env.DSH_DESKTOP_PORT ? Number(process.env.DSH_DESKTOP_PORT) : await pickFreePort();
  const url = `http://127.0.0.1:${port}`;

  const env = {
    ...process.env,
    DSH_WEB_MODE: "desktop",
    ...(node.useElectronNode ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  };
  const args = [dshBin, "--profile", "web", "--host", "127.0.0.1", "--port", String(port)];

  log("starting dsh:", args.join(" "), "| cwd:", workspace, "| node:", node.useElectronNode ? "electron-run-as-node" : node.exe);
  serverProc = spawn(node.exe, args, { cwd: workspace, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });

  serverProc.on("error", (err) => {
    log("spawn error:", err);
    if (!bootSettled) {
      dialog.showErrorBox(APP_TITLE, `无法启动 dsh 服务：${err.message}`);
      app.exit(1);
    }
  });

  let stderrBuf = "";
  readline.createInterface({ input: serverProc.stdout }).on("line", (line) => {
    log("[dsh]", line);
    const m = line.match(URL_LINE_RE);
    if (m && !bootSettled) launch(m[1]);
  });
  readline.createInterface({ input: serverProc.stderr }).on("line", (line) => {
    log("[dsh:err]", line);
    stderrBuf = (stderrBuf + line + "\n").slice(-4000);
  });

  serverProc.on("exit", (code, signal) => {
    log("dsh exited:", code, signal);
    if (!wantQuit && !SMOKE && !bootSettled) {
      dialog.showErrorBox(APP_TITLE, `dsh 服务提前退出（code=${code}）。\n\n最近日志：\n${stderrBuf || "(无)"}\n\n完整日志见：\n${logFile()}`);
    }
    if (!wantQuit && bootSettled && !SMOKE && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadURL(`data:text/html,<h2 style="font-family:system-ui">DeepSeek Harness 服务已停止</h2>`);
    }
  });

  // 兜底：即使没解析到 URL 行，也轮询端口直到可用
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  (async function poll() {
    while (!bootSettled && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
        if (res.ok) { launch(url); return; }
      } catch {}
    }
    if (!bootSettled) {
      log("boot timeout for", url);
      if (!wantQuit && !SMOKE) dialog.showErrorBox(APP_TITLE, `dsh 服务在 ${BOOT_TIMEOUT_MS / 1000}s 内未就绪。\n\n日志见：${logFile()}`);
      app.exit(1);
    }
  })();
}

function launch(url) {
  if (bootSettled) return; // 幂等：URL 行解析与端口轮询可能同时命中
  bootSettled = true;
  serverUrl = url;
  log("server ready at", url);
  createWindow(url);
  if (SMOKE) return;
  createTray();
}

/* ── 窗口 ─────────────────────────────────────────────────────────────── */
function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: APP_TITLE,
    autoHideMenuBar: true,
    backgroundColor: "#0b0e1a",
    ...(iconPath("icon.png") ? { icon: iconPath("icon.png") } : {}),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  mainWindow.loadURL(url);
  mainWindow.on("page-title-updated", (e) => e.preventDefault());

  // 外部链接交给系统浏览器；本应用只导航到本地服务
  mainWindow.webContents.setWindowOpenHandler(({ url: u }) => {
    if (u.startsWith("http")) shell.openExternal(u);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (e, u) => {
    if (serverUrl && !u.startsWith(serverUrl)) {
      e.preventDefault();
      if (u.startsWith("http")) shell.openExternal(u);
    }
  });

  if (SMOKE) {
    mainWindow.webContents.on("did-finish-load", () => {
      log("SMOKE_OK url=", serverUrl);
      wantQuit = true;
      app.exit(0);
    });
  }

  mainWindow.on("close", (e) => {
    if (!wantQuit) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on("closed", () => { mainWindow = null; });
}

function showMain() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (serverUrl) createWindow(serverUrl);
    return;
  }
  mainWindow.show();
  mainWindow.focus();
}

/* ── 托盘 ─────────────────────────────────────────────────────────────── */
function createTray() {
  const ip = iconPath("icon.png");
  if (!ip) { log("tray icon missing, skip tray"); return; }
  try {
    tray = new Tray(nativeImage.createFromPath(ip));
  } catch (err) {
    log("tray create failed:", err);
    return;
  }
  tray.setToolTip(`${APP_TITLE}${serverUrl ? ` — ${serverUrl}` : ""}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "显示主窗口", click: showMain },
      { label: "在浏览器中打开", enabled: !!serverUrl, click: () => shell.openExternal(serverUrl) },
      { type: "separator" },
      {
        label: "打开日志目录",
        click: () => { fs.mkdirSync(app.getPath("userData"), { recursive: true }); shell.openPath(app.getPath("userData")); },
      },
      { type: "separator" },
      { label: "退出", click: quit },
    ]),
  );
  tray.on("double-click", showMain);
}

/* ── 应用生命周期 ─────────────────────────────────────────────────────── */
function killServer() {
  if (!serverProc || serverProc.exitCode !== null || serverProc.signalCode !== null) return;
  try {
    spawnSync("taskkill", ["/pid", String(serverProc.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
  } catch (err) {
    log("taskkill failed:", err.message);
    try { serverProc.kill(); } catch {}
  }
}

function quit() {
  wantQuit = true;
  app.quit();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => showMain());
  app.on("before-quit", () => { wantQuit = true; });

  app.whenReady().then(async () => {
    log("dsh-desktop starting. version:", app.getVersion(), "| packaged:", app.isPackaged, "| userData:", app.getPath("userData"));
    await startServer();
  });

  app.on("window-all-closed", () => {
    if (wantQuit) app.quit();
    // 关闭到托盘：窗口全关时不退出，进程随托盘“退出”结束
  });

  app.on("will-quit", () => killServer());
}