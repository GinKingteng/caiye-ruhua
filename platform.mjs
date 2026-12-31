// 平台差异集中在这里，主流程里不出现 process.platform 判断。
// 目标：同一份代码在 macOS 与 Windows 上都能跑，Linux 顺带能用。
import { execFileSync } from 'node:child_process';
import { basename, isAbsolute, sep } from 'node:path';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';

/** 把一个路径的最后一段取出来，兼容两种分隔符 */
export function baseName(p) {
  return basename(String(p));
}

/** 用户给的目录必须是绝对路径，两种平台各认各的写法 */
export function isAbsPath(p) {
  if (typeof p !== 'string' || !p) return false;
  if (isAbsolute(p)) return true;
  // Windows 上手打 C:/x 或 \\server\share 也算
  return IS_WIN && /^[a-zA-Z]:[\\/]/.test(p);
}

/** 统一成当前平台风格的分隔符（产物路径要写进文件里时用） */
export function toLocalPath(p) {
  return IS_WIN ? String(p).replace(/\//g, sep) : String(p);
}

/**
 * 列出「进程 pid → 启动时间(ms)」和命令行，用于取消任务时捞出游离进程。
 * mac/Linux 走 ps，Windows 走 PowerShell 的 CIM 查询。
 * 拿不到就返回空数组，调用方不要因此报错。
 */
export function listProcesses() {
  try {
    if (IS_WIN) {
      const out = execFileSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        "Get-CimInstance Win32_Process | Select-Object ProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress",
      ], { encoding: 'utf8', timeout: 8000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
      const arr = JSON.parse(out || '[]');
      return (Array.isArray(arr) ? arr : [arr])
        .filter(x => x && x.ProcessId && x.CommandLine)
        .map(x => ({
          pid: Number(x.ProcessId),
          started: Date.parse(x.CreationDate) || 0,
          command: String(x.CommandLine),
        }));
    }
    const out = execFileSync('/bin/ps', ['-axo', 'pid=,lstart=,command='], {
      encoding: 'utf8', timeout: 4000, maxBuffer: 32 * 1024 * 1024,
    });
    const re = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/;
    const rows = [];
    for (const line of out.split('\n')) {
      const m = line.match(re);
      if (!m) continue;
      rows.push({ pid: Number(m[1]), started: Date.parse(m[2]) || 0, command: m[3] });
    }
    return rows;
  } catch {
    return [];
  }
}

/**
 * 杀一个进程以及它拉起来的整棵子树。
 * POSIX 靠进程组（负 pid），Windows 靠 taskkill /T。
 */
export function killTree(pid) {
  const n = Number(pid);
  if (!n || n === process.pid) return false;
  try {
    if (IS_WIN) {
      execFileSync('taskkill', ['/PID', String(n), '/T', '/F'], {
        timeout: 5000, windowsHide: true, stdio: 'ignore',
      });
      return true;
    }
    process.kill(-n, 'SIGKILL');
    return true;
  } catch {
    try { process.kill(n, 'SIGKILL'); return true; } catch { return false; }
  }
}

/** 用系统默认程序打开一个文件或目录 */
/**
 * 用系统默认浏览器打开一个 http(s) 链接；只放行 http/https，避免被当成文件路径执行。
 * 统一跳「青藤坊」官网，渠道参数 ch 用来区分来源应用。
 */
export function openUrl(url) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return false;
  if (/["\r\n]/.test(u)) return false;
  try {
    if (IS_WIN) {
      // 不走 cmd 的 start：URL 里的 & 会被 cmd 当成命令分隔符（链接带查询参数就打不开），
      // %xx 也会被 cmd 展开。rundll32 直接走 ShellExecute，参数原样传给默认浏览器。
      execFileSync('rundll32', ['url.dll,FileProtocolHandler', u], {
        stdio: 'ignore', windowsHide: true, timeout: 5000,
      });
    }
    else execFileSync(IS_MAC ? 'open' : 'xdg-open', [u], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function openPath(p) {
  try {
    if (IS_WIN) {
      // 同上，避开 cmd 对 & | % ( ) 的特殊解析：经环境变量把路径交给 PowerShell，
      // 由 Start-Process（ShellExecute）用默认程序打开文件/目录。
      execFileSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Start-Process -FilePath $env:CAIYE_OPEN_PATH',
      ], {
        env: { ...process.env, CAIYE_OPEN_PATH: toLocalPath(p) },
        stdio: 'ignore', windowsHide: true, timeout: 10000,
      });
    } else if (IS_MAC) {
      execFileSync('open', [p], { timeout: 5000 });
    } else {
      execFileSync('xdg-open', [p], { timeout: 5000 });
    }
    return true;
  } catch {
    return false;
  }
}

/** 在文件管理器里「显示」某个文件（选中它） */
export function revealPath(p) {
  try {
    if (IS_WIN) {
      // explorer.exe 成功也常返回退出码 1（execFileSync 会当失败抛错 → 误报 E_OPEN_FAILED）；
      // 用 PowerShell Start-Process 调 explorer，/select, 与路径拼成一个带引号的参数（路径有空格也不拆开）。
      execFileSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        // 用 [char]34 拼出双引号（命令串里不再有内嵌的 "）：Node 在 Windows 上给 -Command 参数
        // 加引号/转义时不会和 PowerShell 的引号解析打架（execFileSync 传参经 CreateProcess 命令行，
        // 内嵌 \" 的解析在 Windows PowerShell 5.1 上并不可靠）。
        'Start-Process explorer.exe -ArgumentList (\'/select,\' + [char]34 + $env:CAIYE_REVEAL_PATH + [char]34)',
      ], {
        env: { ...process.env, CAIYE_REVEAL_PATH: toLocalPath(p) },
        stdio: 'ignore', windowsHide: true, timeout: 10000,
      });
    } else if (IS_MAC) {
      execFileSync('open', ['-R', p], { timeout: 5000 });
    } else {
      execFileSync('xdg-open', [p], { timeout: 5000 });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 当前进程的所有后代 pid。取消任务时用它找出这次转换拉起的 Chrome / Python。
 * mac/Linux 一次 ps 拿 pid+ppid 建父子表；Windows 走 CIM 的 ParentProcessId。
 */
export function descendantPids() {
  try {
    let rows;
    if (IS_WIN) {
      const out = execFileSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress',
      ], { encoding: 'utf8', timeout: 8000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
      const arr = JSON.parse(out || '[]');
      rows = (Array.isArray(arr) ? arr : [arr])
        .filter(Boolean)
        .map(x => [Number(x.ProcessId), Number(x.ParentProcessId)]);
    } else {
      const out = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], {
        encoding: 'utf8', timeout: 4000, maxBuffer: 8 * 1024 * 1024,
      });
      rows = out.split('\n').map(line => line.trim().split(/\s+/).map(Number))
        .filter(p => p.length >= 2 && p[0] && p[1]);
    }
    const byParent = new Map();
    for (const [pid, ppid] of rows) {
      if (!byParent.has(ppid)) byParent.set(ppid, []);
      byParent.get(ppid).push(pid);
    }
    const seen = new Set();
    const stack = [process.pid];
    while (stack.length) {
      const cur = stack.pop();
      for (const c of byParent.get(cur) || []) {
        if (seen.has(c)) continue;
        seen.add(c);
        stack.push(c);
      }
    }
    return seen;
  } catch {
    return new Set();
  }
}
