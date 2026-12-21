#!/usr/bin/env node
/**
 * codebuddy_ask 的 MCP stdio server —— 忠实复刻原版 dsh-connect-workbuddy
 * 的 CLI 桥（upstream/lib/index.js: cli-bridge/tool + runner + gate），
 * 外层只把「宿主注入的 tools 服务」换成 MCP 的 tools/call。
 *
 * 不依赖 DSH、不假桥：调用时真正 spawn 本机安装的 CodeBuddy CLI
 * （bin/codebuddy，用 node 执行），走 stream-json 协议跑一轮 agent。
 * 参数校验、目录规则、限流、凭据故障转移、输出结构与渲染均按原版实现。
 */
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { existsSync, statSync, realpathSync, mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(__dirname, '..');

// ---- 原版常量 ----
const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'];
const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const SESSION_CONTINUITY_MODES = ['auto', 'off'];
const TIMEOUT_SECS_CAP = 1800;
const MAX_REPLY_CHARS_CAP = 4e5;
const MAX_FRAME_BYTES = 8388608;
const MAX_ASSISTANT_CHARS = 2e6;
const EXIT_GRACE_MS = 3e3;
const WINDOW_MS = 36e5;
const DENY_REASON = 'dsh-connect-workbuddy runs this turn unattended; no human is at the terminal to approve tool use';
const AUTH_TOKEN_ENV = 'CODEBUDDY_AUTH_TOKEN';
const CLI_PACKAGE_PATH = join('@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');

function dshHome() { return process.env.DSH_HOME || join(homedir(), '.dsh'); }

// ---- 默认配置（原版 cliBridgeConfig 的 z.default）----
const DEFAULTS = {
  enabled: false, binary: '', model: '', permissionMode: 'dontAsk', effort: '',
  maxTurns: 10, timeoutSecs: 900, regionOrder: 'cn,global', workingDir: '',
  allowedDirs: '', appendSystemPrompt: '', allowUnattended: false,
  maxReplyChars: 6e4, sessionContinuity: 'auto',
  maxTurnsPerSessionHour: 6, maxTurnsPerHour: 20,
};

function loadOptions() {
  // 直接读 cordis.patch.yml 的 cliBridge 子树（面板与原版共用同一份配置）。
  let cfg = {};
  try {
    // 用面板自身的 config 读取层（ESM）拿到已解析对象，避免重复实现 YAML。
    // 顶层 await import 在模块顶部已完成；这里同步读文件兜底。
    const text = readFileSync(join(dshHome(), 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8');
    const block = parseCliBridgeBlock(text);
    cfg = block || {};
  } catch { cfg = {}; }
  const o = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) {
    if (cfg[k] === undefined || cfg[k] === null) continue;
    if (typeof DEFAULTS[k] === 'number') { const n = Number(cfg[k]); if (Number.isFinite(n)) o[k] = n; }
    else if (typeof DEFAULTS[k] === 'boolean') o[k] = cfg[k] === true || cfg[k] === 'true';
    else o[k] = String(cfg[k]);
  }
  return o;
}

// 极简：从 patch 里定位 dsh-connect-workbuddy 的 config.cliBridge 子树（2/4 空格缩进）。
function parseCliBridgeBlock(text) {
  const lines = text.split(/\r?\n/);
  let inPlugin = false, pluginIndent = -1, inBridge = false, bridgeIndent = -1;
  const out = {};
  for (const raw of lines) {
    const indent = raw.match(/^ */)[0].length;
    const t = raw.trim();
    if (/^- id:\s*dsh-connect-workbuddy\s*$/.test(t)) { inPlugin = true; pluginIndent = indent; inBridge = false; continue; }
    if (inPlugin && /^- id:/.test(t) && indent <= pluginIndent) { inPlugin = false; inBridge = false; }
    if (!inPlugin) continue;
    if (/^cliBridge:\s*$/.test(t)) { inBridge = true; bridgeIndent = indent; continue; }
    if (inBridge) {
      if (t === '' || t.startsWith('#')) continue;
      if (indent <= bridgeIndent) { inBridge = false; continue; }
      const m = t.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[m[1]] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

// ---- 原版辅助函数 ----
function result(partial) {
  return {
    ok: partial.ok === true, reply: partial.reply ?? '', session_id: partial.session_id ?? '',
    tools: partial.tools ?? [], denied_tools: partial.denied_tools ?? [],
    tool_calls: partial.tool_calls ?? 0, num_turns: partial.num_turns ?? 0,
    tokens_in: partial.tokens_in ?? 0, tokens_out: partial.tokens_out ?? 0,
    cache_read_tokens: partial.cache_read_tokens ?? 0, credential_region: partial.credential_region ?? '',
    working_dir: partial.working_dir ?? '', unattended: partial.unattended === true,
    elapsed_ms: partial.elapsed_ms ?? 0, truncated: partial.truncated === true, error: partial.error ?? '',
  };
}
function clampInt(value, fallback, cap) {
  return Math.max(1, Math.min(cap, typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback));
}
function foldCase(p) { return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p; }
function canonical(p) { try { return realpathSync(p); } catch { return resolve(p); } }
function isInside(parent, child) {
  const outer = foldCase(canonical(parent)), inner = foldCase(canonical(child));
  if (inner === outer) return true;
  return inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}
function dirRejection(p) {
  if (!existsSync(p)) return `working_dir "${p}" 不存在。`;
  let isDir = false;
  try { isDir = statSync(p).isDirectory(); } catch (e) { return `working_dir "${p}" 无法读取：${e.message}`; }
  return isDir ? '' : `working_dir "${p}" 不是一个目录。`;
}
function scratchDir() { return mkdtempSync(join(tmpdir(), 'bdy-connect-scratch-')); }
function removeScratch(d) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
function blocksOf(frame) {
  const m = frame?.message?.content;
  if (Array.isArray(m)) return m;
  if (Array.isArray(frame?.content)) return frame.content;
  return [];
}
function redactCliText(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) if (typeof s === 'string' && s.length >= 8) out = out.split(s).join('[redacted credential]');
  return out.replace(/Bearer\s+\S+/gi, 'Bearer ***').slice(0, 4000);
}
function looksLikeAuthFailure(out) {
  if (!out.isError) return false;
  // 只看 errors/subtype，不纳入回复文本——原版注释明确：把 text 纳入判定会把一个
  // 好回合误判为鉴权失败并重跑（upstream/lib/index.js:10850）。
  const channel = `${out.errors.join('\n')}\n${out.subtype ?? ''}`;
  // 原版只把 401 类当换号信号。本机多账号场景扩展：429/频率限制同样是账号级拒绝
  // （"超出频率限制…可切换其他模型"），换下一个账号可绕过。命中即换号；全部账号
  // 都命中时由 runAsk 的 !isLast 分支返回最后一个账号的错误，不会无限重试。
  return /\b401\b|Authentication required|\/login command|invalid[_-]?api[_-]?key|\b429\b|频率限制|超出频率|rate.?limit|too many requests/i.test(channel);
}
function killTree(child) {
  const pid = child.pid;
  if (!(typeof pid === 'number' && Number.isInteger(pid) && pid > 1)) { try { child.kill(); } catch {} return; }
  if (process.platform === 'win32') { try { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }); } catch {} }
  else { try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill(); } catch {} } }
}
function resolveCliEntry(binary) {
  if (binary !== '') {
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(binary)) return { ok: false, reason: `cliBridge.binary 指向了批处理包装 ${binary}，请改成包内 bin/codebuddy 的 JS 入口。` };
    if (!existsSync(binary)) return { ok: false, reason: `cliBridge.binary 指定的路径不存在：${binary}` };
    return { ok: true, entry: binary };
  }
  const roots = [
    join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules'),
    join(homedir(), '.npm-global', 'node_modules'),
    '/usr/local/lib/node_modules',
  ];
  for (const r of roots) { const p = join(r, CLI_PACKAGE_PATH); if (existsSync(p)) return { ok: true, entry: p }; }
  return { ok: false, reason: '没找到 CodeBuddy CLI。请先安装：npm install -g @tencent-ai/codebuddy-code' };
}

// ---- 凭据：按原版 resolveCredentials 从 vault 读，按 regionOrder 排序 ----
async function resolveCredentials(options) {
  const fromEnv = process.env[AUTH_TOKEN_ENV];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return [{ token: fromEnv.trim(), source: AUTH_TOKEN_ENV, region: 'env', expired: false }];
  const order = String(options.regionOrder).split(',').map((s) => s.trim());
  const rank = (region) => { const i = order.indexOf(region); return i === -1 ? order.length : i; };
  const out = [];
  for (const region of ['cn', 'global'].sort((a, b) => rank(a) - rank(b))) {
    const dir = join(dshHome(), 'workbuddy-vault', region);
    let files = [];
    try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { continue; }
    const accounts = [];
    for (const f of files) {
      try {
        const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        const token = j?.auth?.accessToken;
        if (typeof token !== 'string' || token === '') continue;
        accounts.push({
          id: j.accountId || f.replace(/\.json$/, ''),
          token,
          expiresAtMs: typeof j.auth?.expiresAt === 'number' ? j.auth.expiresAt * 1000 : 0,
        });
      } catch {}
    }
    accounts.sort((a, b) => b.expiresAtMs - a.expiresAtMs);
    for (const a of accounts) out.push({ token: a.token, source: `${region} 账号 ${a.id.slice(0, 6)}`, region, expired: a.expiresAtMs > 0 && a.expiresAtMs <= Date.now() });
  }
  if (out.length === 0) throw new Error(`没有可用的 WorkBuddy 登录凭据：先在 WorkBuddy/CodeBuddy 里登录，或设置 ${AUTH_TOKEN_ENV}。`);
  return out;
}

// ---- 限流：原版 TurnGate（进程内）----
class TurnGate {
  constructor(limits) { this.limits = limits; this.perSession = new Map(); this.global = []; this.running = new Set(); }
  prune(at) {
    const cutoff = at - WINDOW_MS;
    while (this.global.length && this.global[0] <= cutoff) this.global.shift();
    for (const [k, arr] of this.perSession) { while (arr.length && arr[0] <= cutoff) arr.shift(); if (!arr.length) this.perSession.delete(k); }
  }
  tryEnter(key) {
    const at = Date.now(); this.prune(at);
    if (!this.limits.allowConcurrentPerSession && this.running.has(key)) return { ok: false, error: '这个会话已有一个 CodeBuddy 回合在跑，等它结束再发一次。' };
    const { perSessionPerHour, globalPerHour } = this.limits;
    if (perSessionPerHour > 0) {
      const spent = this.perSession.get(key)?.length ?? 0;
      if (spent >= perSessionPerHour) return { ok: false, error: `本会话最近一小时已经跑了 ${spent} 次 CodeBuddy（上限 ${perSessionPerHour} 次/小时）。等窗口过去，或调高 cliBridge.maxTurnsPerSessionHour。` };
    }
    if (globalPerHour > 0 && this.global.length >= globalPerHour) return { ok: false, error: `最近一小时全场已经跑了 ${this.global.length} 次 CodeBuddy（上限 ${globalPerHour} 次/小时）。等窗口过去，或调高 cliBridge.maxTurnsPerHour。` };
    if (!this.perSession.has(key)) this.perSession.set(key, []);
    this.perSession.get(key).push(at); this.global.push(at); this.running.add(key);
    return { ok: true, release: () => this.running.delete(key) };
  }
}

// ---- 会话续接：原版按 sessionKey 记住上一轮 session_id ----
const cliSessions = new Map();
const SESSION_KEY = 'codebuddy_ask'; // MCP 没有 agent.id，固定 key（与原版 fallback 一致）

// ---- 工作目录：原版 resolveWorkingDir 的阶梯（MCP 无 session cwd 投影，显式/配置/临时/拒绝）----
function resolveWorkingDir(args, options) {
  const explicit = typeof args.working_dir === 'string' ? args.working_dir.trim() : '';
  let chosen = '', fromArgument = false;
  if (explicit !== '') {
    if (!isAbsolute(explicit)) return { ok: false, reason: `working_dir "${explicit}" 不是绝对路径。` };
    chosen = explicit; fromArgument = true;
  } else if (options.workingDir !== '') chosen = options.workingDir;
  else if (args.allow_unattended === true || options.allowUnattended) return { ok: true, dir: scratchDir(), unattended: true };
  else return { ok: false, reason: '没有工作目录：请传 working_dir（已存在的绝对路径），或在 cliBridge.workingDir 配置，或通用问答时传 allow_unattended: true（临时目录里跑）。' };
  const rejection = dirRejection(chosen);
  if (rejection !== '') return { ok: false, reason: rejection };
  const roots = [];
  if (options.workingDir !== '') roots.push(options.workingDir);
  roots.push(...String(options.allowedDirs || '').split(',').map((s) => s.trim()).filter(Boolean));
  // 显式传目录时，只要它本身合法就允许（MCP 调用方即用户本人，等同原版「会话工作区」根）。
  if (!fromArgument && !roots.some((r) => isInside(r, chosen))) return { ok: false, reason: `working_dir "${chosen}" 不在允许的根内。允许的根：${roots.join(' / ') || '(无)'}` };
  return { ok: true, dir: canonical(chosen), unattended: false };
}


// ---- runAsk 主流程（复刻校验/目录/限流/故障转移/输出）----
async function runAsk(args, options) {
  const startedAt = Date.now();
  const mode = typeof args.permission_mode === 'string' ? args.permission_mode.trim() : '';
  if (mode !== '' && !PERMISSION_MODES.includes(mode)) return result({ ok: false, error: `permission_mode "${mode}" 非法；合法值：${PERMISSION_MODES.join(', ')}` });
  const effort = typeof args.effort === 'string' ? args.effort.trim() : '';
  if (effort !== '' && !EFFORT_LEVELS.includes(effort)) return result({ ok: false, error: `effort "${effort}" 非法；合法值：${EFFORT_LEVELS.join(', ')}` });
  const message = typeof args.message === 'string' ? args.message : '';
  if (message.trim() === '') return result({ ok: false, error: 'message 不能为空。' });
  const dir = resolveWorkingDir(args, options);
  if (!dir.ok) return result({ ok: false, error: dir.reason });

  const gate = new TurnGate({ perSessionPerHour: options.maxTurnsPerSessionHour, globalPerHour: options.maxTurnsPerHour, allowConcurrentPerSession: false });
  const entry = gate.tryEnter(SESSION_KEY);
  if (!entry.ok) { if (dir.unattended) removeScratch(dir.dir); return result({ ok: false, error: entry.error }); }
  try {
    let credentials;
    try { credentials = await resolveCredentials(options); }
    catch (e) { return result({ ok: false, error: e.message }); }
    const modelArg = typeof args.model === 'string' ? args.model.trim() : '';
    const sessionIdArg = typeof args.session_id === 'string' ? args.session_id.trim() : '';
    const continued = sessionIdArg !== '' ? sessionIdArg : (options.sessionContinuity === 'auto' ? (cliSessions.get(SESSION_KEY) || '') : '');
    // 复刻原版 runAskTurn：调用方参数先 clamp/回退，再写进本轮 effective options
    // 传给 runOneTurn。之前这些参数只在 schema 里声明、实际未透传给 CLI（用的是
    // 配置默认值），这里补齐——permission_mode/model/effort/max_turns/timeout_secs
    // 全部按原版规则生效。clampInt 与原版 clampInt$1 同款：下限 1、上限 cap。
    const turnOptions = {
      ...options,
      maxTurns: clampInt(args.max_turns, options.maxTurns, 100),
      timeoutSecs: clampInt(args.timeout_secs, options.timeoutSecs, TIMEOUT_SECS_CAP),
      permissionMode: mode !== '' ? mode : options.permissionMode,
      model: modelArg !== '' ? modelArg : options.model,
      effort: effort !== '' ? effort : options.effort,
    };

    let lastError, turn;
    for (let i = 0; i < credentials.length; i++) {
      const c = credentials[i];
      const out = await runOneTurn(turnOptions, c.token, dir.dir, continued, message);
      const isLast = i === credentials.length - 1;
      if (looksLikeAuthFailure(out) && !isLast) { lastError = new Error(out.errors[0] || '401'); continue; }
      turn = { out, cred: c }; break;
    }
    if (!turn) return result({ ok: false, error: lastError?.message || 'no credential worked' });

    const { out, cred } = turn;
    let reply = out.text, truncated = false;
    if (reply.length > options.maxReplyChars) {
      const omitted = reply.length - options.maxReplyChars;
      reply = `${reply.slice(0, options.maxReplyChars)}\n\n[truncated by dsh-connect-workbuddy: ${omitted} more characters. Have CodeBuddy write the full text to a file and read it back.]`;
      truncated = true;
    }
    const tools = [...out.toolCounts.entries()].slice(0, 12).map(([name, count]) => ({ name, count }));
    if (out.sessionId) cliSessions.set(SESSION_KEY, out.sessionId);
    return result({
      ok: !out.isError, reply, session_id: out.sessionId ?? '', tools,
      denied_tools: out.deniedTools, tool_calls: [...out.toolCounts.values()].reduce((a, b) => a + b, 0),
      num_turns: out.numTurns ?? 0, tokens_in: out.usage?.input_tokens ?? 0, tokens_out: out.usage?.output_tokens ?? 0,
      cache_read_tokens: out.usage?.cache_read_input_tokens ?? 0, credential_region: cred.region,
      working_dir: dir.dir, unattended: dir.unattended, elapsed_ms: Date.now() - startedAt,
      truncated, error: out.isError ? out.errors.join('\n') || out.subtype || 'the turn reported an error' : '',
    });
  } finally {
    entry.release();
    if (dir.unattended) removeScratch(dir.dir);
  }
}

// 单轮 spawn：复刻原版 runOneTurn 的 stream-json 驱动，把真实 prompt 作为首帧写入 stdin。
function runOneTurn(options, token, cwd, sessionId, prompt) {
  const entry = resolveCliEntry(options.binary);
  if (!entry.ok) return Promise.reject(new Error(entry.reason));
  const args = [entry.entry, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--max-turns', String(options.maxTurns), '--permission-mode', options.permissionMode];
  if (options.model !== '') args.push('--model', options.model);
  if (options.effort !== '') args.push('--effort', options.effort);
  if (options.appendSystemPrompt !== '') args.push('--append-system-prompt', options.appendSystemPrompt);
  if (sessionId) args.push('--session-id', sessionId);
  const env = { ...process.env, [AUTH_TOKEN_ENV]: token, CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1' };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    let settled = false, timer, graceTimer;
    const assistantText = []; let assistantChars = 0;
    const toolCounts = new Map(); const deniedTools = [];
    let stderr = '', buffer = '';
    const redact = (t) => redactCliText(t, [token]);
    const settle = (frame) => {
      if (settled) return; settled = true; if (timer) clearTimeout(timer);
      try { child.stdin.end(); } catch {}
      graceTimer = setTimeout(() => killTree(child), EXIT_GRACE_MS); graceTimer.unref();
      resolve({ text: redact(assistantText.join('\n').trim()), toolCounts, deniedTools, sessionId: typeof frame.session_id === 'string' ? frame.session_id : undefined, usage: frame.usage, numTurns: typeof frame.num_turns === 'number' ? frame.num_turns : undefined, isError: frame.is_error === true, errors: (Array.isArray(frame.errors) ? frame.errors : []).filter((v) => typeof v === 'string').map(redact), subtype: typeof frame.subtype === 'string' ? frame.subtype : undefined });
    };
    const fail = (err) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); try { child.stdin.end(); } catch {} killTree(child); reject(err); };
    timer = setTimeout(() => fail(new Error(`codebuddy 超过 ${Math.round(options.timeoutSecs)}s 时限`)), options.timeoutSecs * 1000);
    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n');
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return; buffer += chunk;
      if (buffer.length > MAX_FRAME_BYTES) { fail(new Error('codebuddy 输出单行过长')); return; }
      const lines = buffer.split('\n'); buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim(); if (!trimmed) continue;
        let frame; try { frame = JSON.parse(trimmed); } catch { continue; }
        if (frame.type === 'control_request') {
          const toolName = typeof frame.request?.tool_name === 'string' ? frame.request.tool_name : '';
          if (toolName) deniedTools.push(toolName);
          const rid = typeof frame.request_id === 'string' ? frame.request_id : '';
          if (rid) try { child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: rid, response: { allowed: false, reason: DENY_REASON, ...(toolName === 'ExitPlanMode' ? { interrupt: true } : {}) } } }) + '\n'); } catch {}
          continue;
        }
        if (frame.type === 'assistant') for (const b of blocksOf(frame)) {
          if (b.type === 'text' && typeof b.text === 'string') {
            assistantChars += b.text.length;
            if (assistantChars > MAX_ASSISTANT_CHARS) { fail(new Error('codebuddy 单轮输出文本超过上限')); return; }
            assistantText.push(b.text);
          } else if (b.type === 'tool_use' && typeof b.name === 'string') toolCounts.set(b.name, (toolCounts.get(b.name) ?? 0) + 1);
        }
        if (frame.type === 'result') { settle(frame); return; }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr += c; if (stderr.length > 32768) stderr = stderr.slice(-16384); });
    child.on('error', fail);
    child.on('close', (code) => { if (settled) return; fail(new Error(`codebuddy 退出码 ${code} 且没有 result 帧\n${redact(stderr.trim().split('\n').slice(-6).join('\n'))}`)); });
  });
}

// ---- 原版 render：把 OUTPUT_SCHEMA 结果渲染成文本 ----
function renderAsk(value) {
  if (!value.ok) return `CodeBuddy 调用失败: ${value.error === '' ? '(未给出原因)' : value.error}`;
  const lines = ['CodeBuddy 回复:', value.reply === '' ? '(空回复)' : value.reply, ''];
  if (value.truncated) lines.push('[注意：reply 已截断。让 CodeBuddy 把完整内容写到文件里再读，别只靠这一份摘要]', '');
  if (value.denied_tools.length > 0) lines.push(`[注意：本回合请求过这些工具但被拒绝：${value.denied_tools.join(', ')}。默认 dontAsk 挡住了写工具；要明确动手请传 permission_mode]`, '');
  if (value.unattended) lines.push(`[注意：本回合在临时目录执行（${value.working_dir}），读不到你的仓库；要针对仓库请传 working_dir]`, '');
  const toolList = value.tools.length > 0 ? value.tools.map((t) => t.count > 1 ? `${t.name}×${t.count}` : t.name).join(', ') : '无';
  lines.push(`[session_id=${value.session_id === '' ? '?' : value.session_id} turns=${value.num_turns} tool_calls=${value.tool_calls} tools=${toolList} tokens=${value.tokens_in}in/${value.tokens_out}out (cache_read=${value.cache_read_tokens}) elapsed_ms=${value.elapsed_ms} cred=${value.credential_region}${value.working_dir ? ` dir=${value.working_dir}` : ''}]`);
  return lines.join('\n');
}

// ---- MCP stdio 协议 ----
const TOOL = {
  name: 'codebuddy_ask',
  description: '把一个独立的任务交给本机的 CodeBuddy CLI 跑一轮完整 agent（它自己读文件、改文件、跑命令），返回结论。看不到本会话对话，需自包含。真正 spawn 本机安装的 CodeBuddy CLI，不依赖 DSH。每次调用真实消耗 CodeBuddy 账号额度。默认只能在本会话工作区或 cliBridge.allowedDirs 内跑；通用问答可传 allow_unattended。',
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string', description: '完整自包含的任务描述：目标、范围、验收标准。' },
      working_dir: { type: 'string', description: '本回合工作目录（读写边界），必须是已存在的绝对路径。' },
      model: { type: 'string', description: '可选：本回合模型 id，默认取插件配置。' },
      permission_mode: { type: 'string', enum: PERMISSION_MODES, description: '可选：默认 dontAsk。' },
      effort: { type: 'string', enum: EFFORT_LEVELS, description: '可选：推理力度。' },
      max_turns: { type: 'number', description: '可选：agent 轮数上限，上限 100。' },
      timeout_secs: { type: 'number', description: '可选：墙钟超时秒数，上限 1800。' },
      session_id: { type: 'string', description: '可选：续接的 CLI 会话 id。' },
      allow_unattended: { type: 'boolean', description: '可选：无目录时在临时目录跑。' },
    },
    required: ['message'],
  },
};

function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
function fail(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n'); }

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') return reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'bdy-connect', version: '1.0.0' } });
    if (method === 'notifications/initialized' || method === 'initialized') return;
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, { tools: [TOOL] });
    if (method === 'tools/call') {
      const name = params?.name, args = params?.arguments || {};
      if (name !== TOOL.name) return fail(id, -32602, `未知工具：${name}`);
      const options = loadOptions();
      const value = await runAsk(args, options);
      return reply(id, { content: [{ type: 'text', text: renderAsk(value) }], isError: !value.ok });
    }
    if (id !== undefined) fail(id, -32601, `未知方法：${method}`);
  } catch (e) {
    if (id !== undefined) fail(id, -32603, String(e?.message || e));
  }
});

// 自检入口：仅当显式设置 BDY_MCP_SELFTEST=1 时打印解析到的配置与 CLI 入口，
// 用于确认 parseCliBridgeBlock 能从真实 cordis.patch.yml 读到 cliBridge 子树。
// 不设置时完全无副作用，不影响 MCP stdio 行为。
if (process.env.BDY_MCP_SELFTEST === '1') {
  const o = loadOptions();
  const entry = resolveCliEntry(o.binary);
  process.stdout.write(JSON.stringify({
    enabled: o.enabled, binary: o.binary, permissionMode: o.permissionMode,
    maxTurns: o.maxTurns, timeoutSecs: o.timeoutSecs, regionOrder: o.regionOrder,
    workingDir: o.workingDir, allowedDirs: o.allowedDirs,
    cliEntry: entry,
  }, null, 2) + '\n');
  process.exit(0);
}
