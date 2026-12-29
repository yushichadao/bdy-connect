#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const STATE_FILE = join(ROOT, '.bdy-connect-server.json');
const SERVER = join(ROOT, 'server.mjs');
const DEFAULT_PORT = Number(process.env.BDY_CONNECT_PORT || 4179);

const cmd = process.argv[2] || 'open';

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function readState() {
  try { return JSON.parse(await readFile(STATE_FILE, 'utf8')); } catch { return null; }
}

async function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('explorer.exe', [url], { stdio: 'ignore', detached: true, shell: false, windowsHide: true });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { stdio: 'ignore', detached: true });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
      child.unref();
    }
  } catch { /* 打开浏览器失败不影响服务 */ }
}

async function ping(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch { return false; }
}

async function stopStale(pid) {
  // 状态文件里的 pid 可能已变成别的进程（或僵尸），但端口上并没有我们的服务。
  // 只在确认它还活着、且命令行确实是本项目的 server.mjs 时才结束，避免误杀无辜进程。
  if (!alive(pid)) return;
  try {
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
    ], { encoding: 'utf8', windowsHide: true }).trim();
    if (/server\.mjs/.test(out) && /bdy-connect/.test(out.replace(/\\/g, '/'))) {
      process.kill(pid, 'SIGTERM');
    }
  } catch { /* 读不到命令行就跳过，交给端口检测兜底 */ }
}

async function open() {
  const prev = await readState();
  // 必须同时满足：pid 存活 且 端口能 ping 通，才算真正在运行。
  // 只看 pid 会被陈旧状态坑：进程早死了（或 pid 被复用），open 却误报"已在运行"，
  // 结果端口一直没人监听，CB 拿到 ECONNREFUSED 502。
  if (prev && alive(prev.pid) && await ping(prev.port)) {
    const url = `http://127.0.0.1:${prev.port}/`;
    console.log(`服务已在运行：${url}`);
    await openBrowser(url);
    return;
  }
  // 陈旧状态：pid 还活着但不是我们的服务（端口 ping 不通），清掉它再启动。
  if (prev && alive(prev.pid)) await stopStale(prev.pid);

  const logFile = join(ROOT, 'server.log');
  const fs = await import('node:fs');
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    env: { ...process.env, BDY_CONNECT_PORT: String(DEFAULT_PORT) },
  });
  child.unref();
  fs.closeSync(fd);

  const url = `http://127.0.0.1:${DEFAULT_PORT}/`;
  let ready = false;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await ping(DEFAULT_PORT)) { ready = true; break; }
  }
  console.log(ready ? `设置面板已就绪：${url}` : `服务已启动但暂时无法连接，日志见 ${logFile}`);
  if (ready) await openBrowser(url);
}

async function stop() {
  const state = await readState();
  if (!state) { console.log('没有运行中的服务记录。'); return; }
  if (alive(state.pid)) {
    try { process.kill(state.pid, 'SIGTERM'); } catch { /* ignore */ }
    // 关键：等进程真正退出、端口真正释放再返回。否则紧接着的 start/VBS 会在
    // 旧进程还没退出时抢端口失败（server.mjs 启动即 process.exit(1)），
    // 结果旧的在退、新的已死，端口空窗——CB 那边就是 ECONNREFUSED 502"老掉线"。
    for (let i = 0; i < 25; i++) {
      if (!alive(state.pid) && !(await ping(state.port))) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    console.log(`已停止服务（pid=${state.pid}）。`);
  } else console.log('服务进程已不存在，仅清理状态文件。');
  // 端口仍被占用时不要删状态文件，让下次 open 能识别到"旧进程还没死"。
  if (!(await ping(state.port))) {
    try { (await import('node:fs/promises')).unlink(STATE_FILE); } catch { /* ignore */ }
  } else {
    console.log(`警告：端口 ${state.port} 仍被占用，状态文件保留。`);
  }
}

async function status() {
  const state = await readState();
  const running = state && alive(state.pid) && await ping(state.port);
  console.log(JSON.stringify({
    running: Boolean(running),
    pid: state?.pid ?? null,
    url: running ? `http://127.0.0.1:${state.port}/` : null,
    stateFile: STATE_FILE,
  }, null, 2));
}

async function serve() {
  console.log(`前台服务：http://127.0.0.1:${DEFAULT_PORT}/ （Ctrl+C 停止）`);
  await import(SERVER);
}

switch (cmd) {
  case 'open': await open(); break;
  case 'stop': await stop(); break;
  case 'status': await status(); break;
  case 'serve': await serve(); break;
  default:
    console.error(`未知命令：${cmd}（可用：open / stop / status / serve）`);
    process.exit(1);
}
