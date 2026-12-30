import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 随包携带的浏览器优先：用户下载完就能用，不要求他先装 Chrome。
// 相对位置固定为 <Resources>/chrome/...，从本文件往上四层就是 Resources。
const BUNDLED_CHROME = (() => {
  try {
    const here = dirname(fileURLToPath(import.meta.url));            // .../server/vendor/zee-rp/studio
    const res = resolve(here, '..', '..', '..', '..');               // .../Contents/Resources
    const cands = [
      join(res, 'chrome', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
      join(res, 'chrome', 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
      join(res, 'chrome', 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      join(res, 'chrome', 'chrome-win64', 'chrome.exe'),
      join(res, 'chrome', 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
    ];
    return cands.find(p => existsSync(p)) || '';
  } catch { return ''; }
})();

// 开发仓（proto-studio 主目录）往上四层不是 App 的 Resources，找不到随包 Chrome。
// macOS 上退回到本机已安装的裁页入画 App 自带的 headless shell：本地测试与发版运行环境一致，
// 也避免系统 Chrome 把沙箱 iframe 放进独立 target（按主 target 取 frame tree 的脚本会找不到它）。
const INSTALLED_APP_CHROME = (() => {
  if (process.platform !== 'darwin') return '';
  const cands = [
    '/Applications/裁页入画.app/Contents/Resources/chrome/chrome-headless-shell-mac-arm64/chrome-headless-shell',
    '/Applications/裁页入画.app/Contents/Resources/chrome/chrome-headless-shell-mac-x64/chrome-headless-shell',
  ];
  return cands.find(p => existsSync(p)) || '';
})();

const CHROME_CANDIDATES = [
  BUNDLED_CHROME,
  process.env.CHROME_BIN,
  INSTALLED_APP_CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  // Windows 的 Chrome / Chromium 默认装在用户目录或 Program Files 下。
  ...[
    [process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'],
    [process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'],
    [process.env['ProgramFiles(x86)'], 'Google/Chrome/Application/chrome.exe'],
    [process.env.LOCALAPPDATA, 'Chromium/Application/chrome.exe'],
  ].filter(([base]) => Boolean(base)).map(([base, rest]) => join(base, ...rest.split('/'))),
].filter(Boolean);

export function findChromeExecutable() {
  // CI / 无系统 Chrome 的环境用 CHROME_PATH 指定（workflow 里 setup-chrome 提供）
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  for (const cand of CHROME_CANDIDATES) {
    if (existsSync(cand)) return cand;
  }
  throw new Error('未找到本机 Google Chrome / Chromium 可执行文件');
}

export class CdpSession {
  constructor(ws, { onClose = null } = {}) {
    this.ws = ws;
    this.onClose = onClose;
    this.closed = false;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.scriptErrors = [];
    ws.addEventListener('message', event => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
          else entry.resolve(msg.result);
        }
      } else if (msg.method) {
        if (msg.method === 'Runtime.exceptionThrown') this.scriptErrors.push(msg.params.exceptionDetails);
        const list = this.listeners.get(msg.method) || [];
        for (const fn of list) fn(msg.params);
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`CDP WebSocket closed during ${entry.method}`));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (this.closed || (typeof this.ws?.readyState === 'number' && this.ws.readyState !== 1)) {
      return Promise.reject(new Error(`CDP WebSocket is closed (${method})`));
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  async evaluate(expression, { awaitPromise = true, returnByValue = true, timeoutMs = 15000 } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
    }, timeoutMs);
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS evaluation error';
      throw new Error(`Browser evaluate failed: ${desc}`);
    }
    return res.result?.value;
  }

  async navigate(url, timeoutMs = 15000) {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    const navigation = await this.send('Page.navigate', { url }, timeoutMs);
    if (navigation.errorText) throw new Error(`Browser navigation failed: ${navigation.errorText}`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const frame = (await this.send('Page.getFrameTree')).frameTree.frame;
        const state = await this.evaluate('document.readyState');
        if ((!navigation.loaderId || frame.loaderId === navigation.loaderId)
          && (state === 'complete' || state === 'interactive')) return;
      } catch {}
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error(`Browser navigation timed out: ${url}`);
  }

  async waitForFunction(fnSource, optionsOrTimeout = {}) {
    const timeoutMs = typeof optionsOrTimeout === 'number' ? optionsOrTimeout : (optionsOrTimeout?.timeoutMs ?? 10000);
    const pollMs = typeof optionsOrTimeout === 'object' && optionsOrTimeout?.pollMs ? optionsOrTimeout.pollMs : 40;
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    const src = typeof fnSource === 'function' ? fnSource.toString() : String(fnSource);
    while (Date.now() < deadline) {
      try {
        const val = await this.evaluate(`(() => { const __v = (${src}); return Boolean(typeof __v === 'function' ? __v() : __v); })()`);
        if (val) return true;
      } catch (e) {
        lastErr = e;
      }
      await new Promise(r => setTimeout(r, pollMs));
    }
    throw new Error(`waitForFunction timed out after ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ''}`);
  }

  async screenshot({ clip = null, format = 'png', captureBeyondViewport = false } = {}) {
    const params = { format, captureBeyondViewport };
    if (clip) {
      params.clip = {
        x: Number(clip.x),
        y: Number(clip.y),
        width: Number(clip.w ?? clip.width),
        height: Number(clip.h ?? clip.height),
        scale: Number(clip.scale ?? 1),
      };
    }
    const res = await this.send('Page.captureScreenshot', params, 20000);
    return Buffer.from(res.data, 'base64');
  }

  async mouseClick(x, y, { button = 'left', clickCount = 1 } = {}) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount });
  }

  async mouseDrag(fromX, fromY, toX, toY, { steps = 10, stepDelayMs = 8 } = {}) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fromX, y: fromY, button: 'none' });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fromX, y: fromY, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const cx = fromX + (toX - fromX) * t;
      const cy = fromY + (toY - fromY) * t;
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'left', buttons: 1 });
      if (stepDelayMs > 0) await new Promise(r => setTimeout(r, stepDelayMs));
    }
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: toX, y: toY, button: 'left', buttons: 0, clickCount: 1 });
  }

  async close() {
    const fn = this.onClose;
    this.onClose = null;
    // 先把 WebSocket 真正关掉，再释放外部浏览器的串行槽位：否则下一次转换可能
    // 在上一条 CDP 连接还挂着时连进来，Electron 外壳会立刻断开新连接（Windows CI 实测）。
    try {
      if (this.ws && typeof this.ws.readyState === 'number' && this.ws.readyState === 1) {
        await new Promise(resolve => {
          let done = false;
          const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
          const timer = setTimeout(finish, 1000);
          try { this.ws.addEventListener('close', finish, { once: true }); } catch { finish(); return; }
          try { this.ws.close(); } catch { finish(); }
        });
      } else {
        try { this.ws.close(); } catch {}
      }
    } finally {
      if (fn) { try { await fn(); } catch {} }
    }
  }
}

export async function launchChrome({ headless = true, width = 1440, height = 900, dpr = 2, workerTitle = '' } = {}) {
  // 桌面外壳（Electron）自带 Chromium 时，server 不再自己拉一个浏览器，
  // 而是复用外壳里那个隐藏窗口 —— 包里因此少一份完整的 Chromium。
  const external = String(process.env.CAIYE_CDP_ENDPOINT || '').trim();
  if (external) return launchOnExternalBrowser(external, { width, height, dpr, workerTitle });
  const bin = findChromeExecutable();
  const userDataDir = mkdtempSync(join(tmpdir(), 'zee-studio-chrome-'));
  const args = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-ipc-flooding-protection',
    '--disable-sync',
    '--no-pings',
    '--password-store=basic',
    '--use-mock-keychain',
    `--window-size=${width},${height}`,
    `--force-device-scale-factor=${dpr}`,
    // 受限沙箱（如自动化/测试环境）里 Chrome 自己的进程沙箱起不来（GPU/renderer 报
    // "sandbox initialization failed: Operation not permitted"）。默认不放开；仅在显式设置
    // ZEE_CHROME_NO_SANDBOX=1 时追加 --no-sandbox/--disable-gpu，供测试环境兜底。
    ...(process.env.ZEE_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox', '--disable-gpu'] : []),
    ...(headless ? ['--headless=new', '--hide-scrollbars'] : []),
    'about:blank',
  ];

  const ownedOperation=Boolean(process.env.ZEE_STUDIO_OPERATION_DIR);
  // Linux (108-byte) and macOS (104-byte) Unix domain socket limits break Chrome's
  // SingletonSocket when TMPDIR is a deep operation directory. Keep userDataDir
  // owned by Node's tmpdir(), while using /tmp for Chrome's internal sockets.
  const env = (process.platform === 'linux' || process.platform === 'darwin')
    ? { ...process.env, TMPDIR: '/tmp' }
    : process.env;
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: !ownedOperation, windowsHide: true, env });
  const isProcExited = () => proc.exitCode !== null || proc.signalCode !== null;
  const isProcessGroupAlive = () => {
    if (!proc.pid) return false;
    if (!ownedOperation) {
      try {
        process.kill(-proc.pid, 0);
        return true;
      } catch {
        return false;
      }
    }
    return !isProcExited();
  };
  const killProcessTree = sig => {
    if (!ownedOperation && proc.pid) {
      try { process.kill(-proc.pid, sig); } catch {}
    }
    try { proc.kill(sig); } catch {}
  };
  const waitProcessGroupExit = async timeoutMs => {
    const deadline = Date.now() + timeoutMs;
    while (isProcessGroupAlive() && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15));
    }
    return !isProcessGroupAlive();
  };
  const removeProfileDir = async () => {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        rmSync(userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 40 });
      } catch {}
      if (!existsSync(userDataDir)) return;
      killProcessTree('SIGKILL');
      await new Promise(r => setTimeout(r, 40));
    }
  };
  const onNodeExit = () => killProcessTree('SIGKILL');
  process.once('exit', onNodeExit);

  let stderrBuf = '';
  let startupResolved = false;
  const wsEndpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderrBuf}`)), 15000);
    proc.once('error',error=>{clearTimeout(timer);reject(error);});
    proc.stderr.on('data', chunk => {
      if (startupResolved) return;
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
      if (match) {
        startupResolved = true;
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.on('exit', (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code ?? sig}): ${stderrBuf}`));
    });
  }).catch(async error => {
    killProcessTree('SIGKILL');
    proc.stderr.destroy();
    await waitProcessGroupExit(600);
    await removeProfileDir();
    process.removeListener('exit', onNodeExit);
    throw error;
  });

  const portMatch = wsEndpoint.match(/127\.0\.0\.1:(\d+)/);
  const debugPort = Number(portMatch[1]);
  const activeSessions = new Set();

  async function openPage(url = 'about:blank') {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
    const target = await res.json();
    const WebSocketClient = globalThis.WebSocket || (await import('ws')).WebSocket;
    const ws = new WebSocketClient(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const session = new CdpSession(ws, {
      onClose: async () => {
        activeSessions.delete(session);
        if (target?.id && !isProcExited()) {
          await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
        }
      },
    });
    activeSessions.add(session);
    await session.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: false,
    });
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    try { await session.send('Page.bringToFront'); } catch {}
    if(url!=='about:blank')await session.navigate(url);
    return session;
  }

  async function close() {
    for (const session of [...activeSessions]) {
      try { await session.close(); } catch {}
    }
    activeSessions.clear();
    killProcessTree('SIGTERM');
    await Promise.race([
      isProcExited() ? Promise.resolve() : new Promise(r => proc.once('exit', r)),
      new Promise(r => setTimeout(r, 250)),
    ]);
    if (isProcessGroupAlive()) {
      killProcessTree('SIGKILL');
      await waitProcessGroupExit(1000);
    }
    // A detached Chrome helper may still hold the write end after Chrome exits.
    proc.stderr.destroy();
    await removeProfileDir();
    process.removeListener('exit', onNodeExit);
  }

  return { proc, debugPort, wsEndpoint, userDataDir, openPage, close };
}

// --- 外部浏览器（桌面外壳自带的那种） -------------------------------------
// 外壳主进程用 --remote-debugging-port=<port> 起，再开一个 show:false 的窗口
// 并把 CAIYE_CDP_ENDPOINT 传给 server。这里连过去、找到那个窗口、按需设视口。
//
// 和自带 chrome 的差别：Electron 不支持 /json/new 与 Target.createTarget，
// 所以只能复用已有页面，不能新开标签页。主转换每次只用一个页面，够用；
// 真的并发时用下面的队列串行化，避免两个任务在同一个页面上互相踩。
const WORKER_MARK_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><title>caiye-worker</title><body></body>'
);
const cachedWorkerTargetIds = new Map(); // endpoint+角色 → targetId，跨次复用；navigate 后标题会变，靠 id 认
const externalQueue = new Map();     // endpoint -> 队尾 Promise

function acquireExternalSlot(endpoint) {
  const prev = externalQueue.get(endpoint) || Promise.resolve();
  let release = () => {};
  const mine = new Promise(r => { release = r; });
  externalQueue.set(endpoint, prev.then(() => mine).catch(() => {}));
  return prev.then(() => release);
}

async function listExternalTargets(endpoint) {
  const res = await fetch(`${endpoint}/json/list`);
  if (!res.ok) throw new Error(`DevTools 端点不可用：HTTP ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new Error('DevTools 端点返回的不是页面列表');
  return list;
}

// 转换会把那一页导航到目标 HTML（标题跟着变），所以不能只看标题：
// 认的顺序是「记住的页面 id → 标题标记 → 不是主界面自己的那一页」。
async function findExternalWorker(endpoint, workerTitle = '') {
  const list = await listExternalTargets(endpoint);
  const pages = list.filter(t => t.type === 'page');
  const cacheKey = `${endpoint}|${workerTitle || 'converter'}`;

  const cached = cachedWorkerTargetIds.get(cacheKey);
  if (cached) {
    const hit = pages.find(t => t.id === cached);
    if (hit) return hit;
  }

  // 体检窗口与转换窗口并存：render.mjs 指定体检窗口，转换仍认 caiye-worker。
  const marked = workerTitle
    ? pages.find(t => t.title === workerTitle || (t.url || '').includes(workerTitle))
    : pages.find(t => /caiye-worker/.test(t.title || '') || /caiye-worker/.test(t.url || ''));
  if (marked) { cachedWorkerTargetIds.set(cacheKey, marked.id); return marked; }

  if (workerTitle) {
    const seen = pages.map(t => `${t.title || '(无标题)'} ${t.url || ''}`).join(' / ');
    throw new Error(`外壳里找不到窗口 ${workerTitle}（现有页面：${seen || '无'}）`);
  }

  // 标题被上一次转换改掉了：主界面的地址里有 server 自己的端口，把它排除掉即可。
  const selfPort = String(process.env.PORT || '').trim();
  const others = pages.filter(t => !(selfPort && new RegExp(`:${selfPort}(/|$)`).test(t.url || '')));
  if (others.length === 1) { cachedWorkerTargetIds.set(cacheKey, others[0].id); return others[0]; }

  const seen = pages.map(t => `${t.title || '(无标题)'} ${t.url || ''}`).join(' / ');
  throw new Error(`外壳里还没有可用于转换的窗口（现有页面：${seen || '无'}）`);
}

async function launchOnExternalBrowser(endpoint, { width, height, dpr, workerTitle = '' }) {
  const release = await acquireExternalSlot(endpoint);
  let released = false;
  const releaseOnce = () => { if (!released) { released = true; release(); } };

  try {
    const WebSocketClient = globalThis.WebSocket || (await import('ws')).WebSocket;
    let target = null;
    let session = null;
    let connected = false;
    let lastError = null;
    // Electron 外壳回收上一次页面后，DevTools 目标可能短暂来不及重新附加。
    // 首次附加若被立刻断开（WebSocket closed during Page.enable 等），重新取一次目标再连，
    // 不要把这种瞬间竞态直接冒泡成用户的「转换失败」。
    for (let attempt = 0; attempt < 5 && !session; attempt++) {
      let ws = null;
      try {
        target = await findExternalWorker(endpoint, workerTitle);
        ws = new WebSocketClient(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', () => reject(new Error('连不上外壳里的转换窗口')), { once: true });
        });
        const candidate = new CdpSession(ws, { onClose: async () => { if (connected) releaseOnce(); } });
        await candidate.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false });
        await candidate.send('Page.enable');
        await candidate.send('Runtime.enable');
        try { await candidate.send('Page.bringToFront'); } catch {}
        session = candidate;
        connected = true;
      } catch (e) {
        lastError = e;
        try { ws && ws.close(); } catch {}
        if (!/WebSocket is closed|WebSocket closed during/i.test(String((e && e.message) || e)) || attempt === 4) throw e;
        await new Promise(r => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    if (!session || !target) throw lastError || new Error('连不上外壳里的转换窗口');

    // 共用外壳里的唯一一个页面目标：openPage 返回的是它的句柄。
    // 对普通 Chrome 来说 page.close() 只关掉自己新开的那个标签页；但外壳里没有第二个
    // 标签页可换，session.close() 会把整条 CDP 连接（以及外壳的串行槽位）一起关掉。
    // 所以 page.close() 必须是空操作，真正的关闭只由 browser.close() 负责。
    // 否则「按页面还原」在第一张快照调用导入器后连接就被关掉，第二张起报
    // CDP WebSocket is closed (Page.enable)（Windows 打包外壳实测；普通 Chrome 不出）。
    const pageHandle = new Proxy(session, {
      get(t, prop) {
        if (prop === 'close') return async () => {};
        const v = t[prop];
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });

    async function openPage(url = 'about:blank') {
      // 不能新开标签页：先把这一页清干净，再导航到目标地址。
      try { await session.send('Page.navigate', { url: 'about:blank' }, 8000); } catch {}
      if (url && url !== 'about:blank') await session.navigate(url);
      return pageHandle;
    }

    async function close() {
      // 还原成标记页：既把用户内容清干净，也让下次（哪怕换了 server 进程）一认就中
      try {
        await session.send('Page.navigate', { url: WORKER_MARK_URL }, 6000);
      } catch {}
      try { await session.close(); } catch {}
      releaseOnce();
    }

    const endpointPort = Number(new URL(endpoint).port || 0);
    return {
      proc: null,
      debugPort: endpointPort,
      wsEndpoint: target.webSocketDebuggerUrl,
      userDataDir: '',
      openPage,
      close,
    };
  } catch (error) {
    releaseOnce();
    throw error;
  }
}
