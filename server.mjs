import http from 'node:http';
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readSettings, writeSettings, diffPatch, health } from './lib/config.mjs';
import { readSharedState } from './lib/state.mjs';
import { refreshModels, getCredits, checkinStatus, dailyCheckin, probeModel, listAccounts } from './lib/workbuddy-api.mjs';
import * as hostRoutes from './lib/host-routes.mjs';
import { bootOriginal } from './lib/virtual-host.mjs';
import * as openaiBridge from './lib/openai-bridge.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));

// 虚拟化启动原版插件：原版 index.js 在 DSH 空桩上 apply，注册 17 个路由。
// 所有状态/账号池/签到/探测逻辑都是原版代码，本服务只负责把 req/res 转交。
// liveConfig 用真实 cordis.patch.yml 的配置子树，且保持同一引用（原版持有它）。
// 原版 shim 实例由 upstream 的唯一钩子交出，/v1/* 全部反向代理到原版 shim。
const originalShims = {};
globalThis.__BDY_SHIM_HOOK = (region, shim) => { originalShims[region] = shim; };
// 原版在 apply 末尾交出积分快照刷新函数（见 upstream/lib/index.js 的 __BDY_POOL_REFRESH_HOOK）。
let poolRefreshFn = null;
globalThis.__BDY_POOL_REFRESH_HOOK = (fn) => { poolRefreshFn = fn; };
// prompt cache 必需的三项：DSH 主进程偶尔整块重写 cordis.patch.yml 会冲掉它们，
// 导致渠道扰动恢复默认 failure（注入零宽空格）、缓存命中率跌回 0%。
const CACHE_DEFAULTS = {
  channelPerturbation: 'off',
  stableConversationId: true,
  sessionConversationId: false,
};
const liveConfig = {};
// 无头模式（浏览器面板未打开）时原版没人轮询 /usage，其 creditsSnapshot 超过 10 分钟即失效；
// 失效后 localPoolMembers 不带 credits，creditFloorExclusion 返回 undefined（积分安全线形同关闭），
// 排序退化为按令牌到期时间挑中同一个号，导致该号被继续扣到 0。这里在对话请求前后按需刷新快照：
// 活跃期最多每 20 秒后台刷一次（不阻塞请求）；长时间空闲后的首个请求会等待一次刷新，确保安全线生效。
const POOL_CREDIT_REFRESH_MS = 20_000;
const POOL_CREDIT_BLOCK_MS = 5 * 60_000;
let lastPoolCreditRefreshAt = 0;
let poolCreditRefreshPromise = null;
async function ensurePoolCreditsFresh() {
  const fn = poolRefreshFn;
  const pool = liveConfig?.regions?.cn?.pool;
  if (typeof fn !== 'function' || pool?.enabled !== true) return;
  const age = Date.now() - lastPoolCreditRefreshAt;
  if (age < POOL_CREDIT_REFRESH_MS) return;
  if (!poolCreditRefreshPromise) {
    poolCreditRefreshPromise = Promise.resolve()
      .then(() => fn('cn'))
      .catch(() => {})
      .finally(() => { lastPoolCreditRefreshAt = Date.now(); poolCreditRefreshPromise = null; });
  }
  if (age > POOL_CREDIT_BLOCK_MS) await poolCreditRefreshPromise;
}
// 启动时配置来源（self-created=独立自建；ok=DSH 已有），只记录一次，供 UI 显示。
let bootConfigSource = null;
// 原版持有的 liveConfig 快照基线。磁盘配置与它不一致时说明被外部（DSH / 命令行）
// 改过，需原地同步回 liveConfig，否则面板会一直显示启动时的旧值。
let lastPersisted = {};
const originalBoot = (async () => {
  try {
    const settings = await readSettings();
    bootConfigSource = settings.source;
    Object.assign(liveConfig, settings.config || {});
    // 挂载前强制保证 prompt cache 三项：channelPerturbation / stableConversationId
    // 由原版在挂载时采样一次，若被 DSH 重写配置冲掉，这里兜底，避免缓存跌回 0%。
    Object.assign(liveConfig, CACHE_DEFAULTS);
    lastPersisted = JSON.parse(JSON.stringify(liveConfig));
  } catch {}
  const persist = async (cfg) => {
    // 原版传的是完整 liveConfig 快照。若整块写回，会用快照里的旧字段覆盖
    // DSH 设置页同时写的新值（典型：cliBridge 子树神秘消失）。改为只写
    // 自上次持久化以来真正变化的字段，配合 writeSettings 的锁内合并。
    try {
      const patch = diffPatch(lastPersisted, cfg);
      if (Object.keys(patch).length === 0) return;
      await writeSettings(patch);
      lastPersisted = JSON.parse(JSON.stringify(cfg));
    } catch (e) { console.error('[bdy-connect] 原版配置写回失败:', e.message); }
  };
  return bootOriginal(join(ROOT, 'upstream'), liveConfig, persist)
    .then((r) => { console.log(`[bdy-connect] 原版插件已加载：${r.routes.length} 个路由`); return r; })
    .catch((e) => { console.error('[bdy-connect] 原版插件加载失败，回退到内置路由:', e.message); return null; });
})();

/**
 * 根治配置不同步：原版插件持有 liveConfig 引用，启动时读一次磁盘。
 * 之后 DSH 设置页、命令行或其它进程改了 cordis.patch.yml，liveConfig 不会更新，
 * 面板就会显示启动时的旧值（典型：账号池开关、自动签到）。
 * 每次请求前对比磁盘配置与基线，有外部改动就原地合并进 liveConfig（保持引用），
 * 并清掉 usage 短时缓存，让原版路由立刻按新配置返回。
 */
async function syncLiveConfigFromDisk() {
  try {
    const settings = await readSettings();
    if (settings.source !== 'ok') return;
    const disk = settings.config || {};
    // 每次对齐磁盘时补回被冲掉的缓存配置并落盘
    const missingCache = Object.entries(CACHE_DEFAULTS).filter(([k, v]) => disk[k] !== v);
    if (missingCache.length > 0) {
      await writeSettings(Object.fromEntries(missingCache));
      for (const [k, v] of missingCache) disk[k] = v;
      console.log('[bdy-connect] 已自愈 prompt cache 配置：' + missingCache.map(([k]) => k).join(', '));
    }
    if (JSON.stringify(disk) === JSON.stringify(lastPersisted)) return;
    for (const k of Object.keys(liveConfig)) if (!(k in disk)) delete liveConfig[k];
    Object.assign(liveConfig, disk);
    lastPersisted = JSON.parse(JSON.stringify(disk));
    usageCache.clear();
    console.log('[bdy-connect] 检测到外部配置变更，已同步到原版插件');
  } catch (e) { /* 同步失败不影响本次请求 */ }
}
const APP_DIR = join(ROOT, 'app');
const STATE_DIR = ROOT;

// 原版 usage 没有 in-flight 合并：下拉里 N 个 label 同时挂载会并发 N 个 /usage，
// 每个都触发真实上游探针（~0.6s），导致图标按响应先后逐个出现。
// 这里把原版 handler 的输出收集起来做短时缓存 + 在途合并，21 个并发共享一次计算。
const usageCache = new Map(); // key -> { at, promise, status, headers, body }
const USAGE_CACHE_MS = 2000;
function collectRes() {
  const chunks = [];
  const state = { statusCode: 200, headers: {} };
  return {
    state,
    writeHead(status, headers) { state.statusCode = status; Object.assign(state.headers, headers || {}); return this; },
    setHeader(k, v) { state.headers[k] = v; return this; },
    getHeader(k) { return state.headers[k]; },
    write(chunk) { chunks.push(chunk); return true; },
    end(chunk) { if (chunk !== undefined) chunks.push(chunk); state.done = true; },
    body: () => Buffer.concat(chunks.map((c) => Buffer.isBuffer(c) ? c : Buffer.from(String(c)))),
  };
}
async function cachedUsage(req, res, entry) {
  const region = new URL(req.url, 'http://127.0.0.1').searchParams.get('region') || 'cn';
  const key = region;
  const hit = usageCache.get(key);
  if (hit && Date.now() - hit.at < USAGE_CACHE_MS) {
    if (hit.promise) await hit.promise;
    res.writeHead(hit.status, hit.headers);
    return res.end(hit.body);
  }
  const rec = { at: Date.now(), promise: null, status: 200, headers: {}, body: Buffer.alloc(0) };
  usageCache.set(key, rec);
  const fake = collectRes();
  rec.promise = (async () => {
    try { await entry.handler(req, fake); }
    catch (e) { fake.state.statusCode = 500; fake.end(JSON.stringify({ ok: false, error: String(e.message || e) })); }
    rec.status = fake.state.statusCode;
    rec.headers = { ...fake.state.headers, 'Cache-Control': 'no-store' };
    rec.body = fake.body();
    rec.at = Date.now();
    rec.promise = null;
  })();
  await rec.promise;
  res.writeHead(rec.status, rec.headers);
  return res.end(rec.body);
}

// 自建桥：OpenAI 兼容接口由本服务（server.mjs）直接提供，不再依赖 DSH 的 8890 桥。
// 端口取运行时实际监听端口（BDY_CONNECT_PORT 可改），默认 4179。
const PORT = Number(process.env.BDY_CONNECT_PORT || 4179);
const SELF_BASE = `http://127.0.0.1:${PORT}/v1`;
const CHAT_URL = `${SELF_BASE}/chat/completions`;
const LEGACY_BRIDGE_BASE = 'http://127.0.0.1:8890/v1';
const CODEBUDDY_DIR = join(homedir(), '.codebuddy');
const MODELS_FILE = join(CODEBUDDY_DIR, 'models.json');

// 探测真实 CodeBuddy CLI 是否已安装（CLI 路线的前置条件，用户自行安装）。
// 优先用配置里显式指定的 binary；否则查常见的全局 npm 安装位置。
async function detectRealCli(configuredBinary) {
  const { access } = await import('node:fs/promises');
  const rel = join('@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
  const candidates = [];
  if (configuredBinary) candidates.push(configuredBinary);
  const npmRoots = [
    join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules'),
    join(homedir(), '.npm-global', 'node_modules'),
    '/usr/local/lib/node_modules',
  ];
  for (const root of npmRoots) candidates.push(join(root, rel));
  for (const c of candidates) {
    try { await access(c); return true; } catch { /* 继续 */ }
  }
  return false;
}

// 探测 DSH 是否在运行（仅用于接入路线页的状态提示；CLI 走真实 CLI + MCP、OpenAI 出口都不依赖它）。
async function probeDsh() {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1500);
    let res;
    try { res = await fetch(`${LEGACY_BRIDGE_BASE}/models`, { signal: ctl.signal }); }
    finally { clearTimeout(timer); }
    return { running: Boolean(res?.ok) };
  } catch {
    return { running: false };
  }
}

async function readModelsFile() {
  try {
    const json = JSON.parse(await readFile(MODELS_FILE, 'utf8'));
    return Array.isArray(json?.models) ? json.models : [];
  } catch { return []; }
}

// 对外唯一出口：由连接器里选定的模型决定（regions.cn.pool.targetModelId）。
// 目录里带倍率/促销信息，写进 models.json 时给 CB 一个看得懂的名字，
// 不再把桥暴露的 7 个别名（fast-model / deep-model / hy4std …）全塞进去。
async function outletModel() {
  const settings = await readSettings();
  const region = settings.config?.regions?.cn || {};
  const catalog = Array.isArray(region.lastCatalog) ? region.lastCatalog : [];
  const wanted = region.pool?.targetModelId || '';
  const m = catalog.find((x) => x && x.id === wanted) || catalog[0] || null;
  const id = m?.id || wanted || 'hy4flash-free';
  const rate = typeof m?.creditMultiplier === 'number' ? m.creditMultiplier : m?.promos?.[0]?.discount?.multiplier;
  const promo = m?.promos?.[0]?.badge?.label || '';
  const name = [m?.name || id, promo, typeof rate === 'number' ? 'x' + Number(rate).toFixed(2) : ''].filter(Boolean).join(' · ');
  return { id, name, source: m && wanted && m.id === wanted ? 'target' : m ? 'fallback' : 'default' };
}

async function writeWorkbuddyModels() {
  const outlet = await outletModel();
  const existing = await readModelsFile();
  // 只替换由本桥写入的条目（自建桥 4179 或旧 DSH 桥 8890）；用户在 CB 里自己的模型一个都不动。
  const kept = existing.filter((m) => {
    const u = String(m?.url || '');
    return !u.startsWith(SELF_BASE) && !u.startsWith(LEGACY_BRIDGE_BASE);
  });
  const added = [{
    // CB 的 settings-center 对自定义模型显示 `${name}:${strippedId}`（名字与 id 不同时）。
    // 因此 id 也用 WorkbuddyConnector，让下拉里只出现这一个干净的名字，不再带 :hy4flash-free。
    // 用纯 ASCII 名字，兼容不接受 Unicode 模型 id 的客户端。
    // 桥按配置里的 targetModelId 路由，忽略这里传来的 model id，所以改 id 不影响实际模型。
    id: 'WorkbuddyConnector',
    name: 'WorkbuddyConnector',
    vendor: 'WorkBuddy',
    url: CHAT_URL,
    apiKey: 'local',
    supportsToolCall: true,
    supportsImages: true,
    supportsReasoning: true,
  }];
  await mkdir(CODEBUDDY_DIR, { recursive: true });
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await copyFile(MODELS_FILE, `${MODELS_FILE}.bak-bdy-connect-${stamp}`);
  } catch { /* 首次创建时无原文件可备份 */ }
  await writeFile(MODELS_FILE, JSON.stringify({ models: [...kept, ...added] }, null, 2) + '\n', 'utf8');
  return { file: MODELS_FILE, count: added.length, outlet };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const safe = normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const file = join(APP_DIR, safe);
  if (!file.startsWith(APP_DIR)) return send(res, 403, { error: 'forbidden' });
  try {
    const buf = await readFile(file);
    send(res, 200, buf, MIME[extname(file)] || 'application/octet-stream');
  } catch {
    send(res, 404, { error: 'not found' });
  }
}

// 与原版 shim 的 REQUEST_BODY_LIMIT 对齐（64MB）；超限不掐断 socket，回 413。
const REQUEST_BODY_LIMIT = 64 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > REQUEST_BODY_LIMIT) {
        const err = new Error(`request body too large (limit ${REQUEST_BODY_LIMIT} bytes)`);
        err.code = 'PAYLOAD_TOO_LARGE';
        chunks.length = 0;
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        req.pause();
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/**
 * 把 /v1/* 转交给原版 dsh-connect-workbuddy 的 loopback shim。
 * 原版的账号池选号、失败分类、冷却、换号提示、凭据刷新等全部在 shim 内执行，
 * 本函数只做 HTTP 反向代理 + 唯一出口的模型名映射，不重复实现任何业务规则。
 * models.json 的 id/name 固定为 WorkbuddyConnector，原版不认这个名字，
 * 转发前按会话入口选定的 targetModelId 替换，保持对外只有一个出口。
 */
async function proxyToOriginalShim(req, res, path, body) {
  await originalBoot;
  if (req.method === 'POST' && path.startsWith('/v1/chat/completions')) {
    try { await ensurePoolCreditsFresh(); } catch { /* 刷新失败不影响请求本身 */ }
  }
  const shim = originalShims.cn;
  if (!shim) return send(res, 503, { error: { message: '原版 shim 未就绪', type: 'server_error' } });
  try { await shim.ready; }
  catch (e) { return send(res, 503, { error: { message: String(e?.message || e), type: 'server_error' } }); }
  let forwarded = body;
  if (body && typeof body === 'object') {
    const settings = await readSettings();
    const outletId = settings.config?.regions?.cn?.pool?.targetModelId;
    if (outletId) forwarded = { ...body, model: outletId };
  }
  // 转发客户端所有请求头（含 x-session-affinity / x-session-id / x-client-request-id），
  // 原版据此生成稳定会话 ID 做 prompt cache；仅覆盖鉴权头与本机代理必填头。
  const reqHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined || ['authorization', 'host', 'content-length', 'connection', 'expect', 'transfer-encoding'].includes(key)) continue;
    reqHeaders[key] = value;
  }
  reqHeaders.authorization = `Bearer ${shim.token()}`;
  reqHeaders['content-type'] = 'application/json';
  if (!reqHeaders.accept) reqHeaders.accept = 'text/event-stream, application/json, */*';
  let upstream;
  try {
    upstream = await fetch(`${shim.baseUrl()}${path}`, {
      method: req.method,
      headers: reqHeaders,
      body: forwarded === undefined ? undefined : JSON.stringify(forwarded),
    });
  } catch (e) {
    const cause = e?.cause?.message || e?.cause?.code;
    return send(res, 502, { error: { message: String(e?.message || e) + (cause ? ` (${cause})` : ''), type: 'server_error' } });
  }
  const headers = {};
  for (const [key, value] of upstream.headers) {
    if (['content-length', 'transfer-encoding', 'connection'].includes(key)) continue;
    headers[key] = value;
  }
  headers['access-control-allow-origin'] = '*';
  res.writeHead(upstream.status, headers);
  if (!upstream.body) return res.end();
  for await (const chunk of upstream.body) res.write(chunk);
  return res.end();
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;

  if (req.method === 'GET' && (pathname === '/' || pathname.startsWith('/app/'))) {
    return serveStatic(res, pathname === '/' ? '/' : pathname.replace(/^\/app/, ''));
  }
  if (req.method === 'GET' && (
    ['/index.html', '/style.css', '/runtime.js', '/routes.js', '/dsh-client.js'].includes(pathname)
    || pathname.startsWith('/vendor/')
  )) {
    return serveStatic(res, pathname);
  }

  // 任一 API / 插件路由前先对齐磁盘配置，根治面板显示与 cordis.patch.yml 不一致。
  if (pathname !== '/api/ping') await syncLiveConfigFromDisk();

  if (req.method === 'GET' && pathname === '/api/settings') {
    return send(res, 200, await readSettings());
  }
  if (req.method === 'GET' && pathname === '/api/state') {
    return send(res, 200, await readSharedState());
  }
  if (req.method === 'GET' && pathname === '/api/health') {
    return send(res, 200, await health());
  }
  if (req.method === 'GET' && pathname === '/api/all') {
    const [settings, state, h] = await Promise.all([readSettings(), readSharedState(), health()]);
    // 用启动时的来源覆盖：文件一旦自建，后续 read 都返回 ok，但独立模式的事实要保留。
    if (bootConfigSource === 'self-created' && settings.source === 'ok') {
      settings.source = 'self-created';
      settings.note = '配置由面板自建，与 DSH 共用同一文件；凭据从桌面 WorkBuddy 自动扫描。';
    }
    return send(res, 200, { settings, state, health: h });
  }
  if (req.method === 'GET' && pathname === '/api/routes') {
    const [settings, dsh, outlet, bridgeHealth] = await Promise.all([
      readSettings(), probeDsh(), outletModel(), openaiBridge.health(),
    ]);
    const models = await readModelsFile();
    const written = models.filter((m) => String(m?.url || '').startsWith(SELF_BASE)).length;
    // CLI 路线用真实 CodeBuddy CLI（用户自行安装 https://www.codebuddy.cn/cli/）。
    // 探测原版插件认可的 bin/codebuddy 入口是否存在，以及是否已在配置里指定 binary。
    const configuredBinary = String(settings.config?.cliBridge?.binary || '');
    const cliInstalled = await detectRealCli(configuredBinary);
    let mcpRegistered = false;
    try {
      const mcp = JSON.parse(await readFile(join(CODEBUDDY_DIR, 'mcp.json'), 'utf8'));
      mcpRegistered = Boolean(mcp?.mcpServers?.['codebuddy-ask']);
    } catch { /* 无 mcp.json */ }
    return send(res, 200, {
      cli: {
        dshRunning: dsh.running,
        cliInstalled,
        mcpRegistered,
        configuredBinary,
        enabled: Boolean(settings.config?.cliBridge?.enabled),
      },
      openai: {
        reachable: bridgeHealth.ok,
        selfHosted: true,
        baseUrl: SELF_BASE,
        accounts: bridgeHealth.accounts,
        configSource: bridgeHealth.configSource,
        modelWritten: written > 0,
        writtenCount: written,
        modelsFile: MODELS_FILE,
        outlet,
      },
    });
  }
  // 选定「对外唯一出口」模型：写回原版配置 regions.cn.pool.targetModelId，
  // 与会话入口的 picker、原版账号池的目标模型共用同一份状态。
  if (req.method === 'POST' && pathname === '/api/outlet-model') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: String(e.message || e) }); }
    const modelId = String(body?.modelId || '');
    if (!modelId) return send(res, 400, { error: '缺少 modelId' });
    try {
      const settings = await readSettings();
      if (settings.source !== 'ok') return send(res, 400, { error: '配置源异常，禁止写回' });
      const catalog = settings.config?.regions?.cn?.lastCatalog || [];
      if (!catalog.some((m) => m && m.id === modelId)) return send(res, 400, { error: '模型不在当前目录' });
      // 只传改动的字段作为 patch，避免整块覆盖 DSH 并发写入的其它字段。
      await writeSettings({ regions: { cn: { pool: { targetModelId: modelId } } } });
      return send(res, 200, { ok: true, outlet: await outletModel() });
    } catch (e) {
      return send(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/routes/write-model') {
    try {
      const result = await writeWorkbuddyModels();
      return send(res, 200, { ok: true, ...result });
    } catch (e) {
      return send(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === 'PUT' && pathname === '/api/settings') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: String(e.message || e) }); }
    const config = body?.config;
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return send(res, 400, { error: 'config 必须是对象' });
    }
    try {
      // 先 diff 出真正变化的字段再写，避免传入旧快照整块覆盖 DSH 并发写入。
      // 需要强制整块替换时用 ?replace=1。
      const forceReplace = url.searchParams.get('replace') === '1';
      let payload = config;
      if (!forceReplace) {
        const current = (await readSettings()).config || {};
        payload = diffPatch(current, config);
        if (Object.keys(payload).length === 0) return send(res, 200, { ok: true, unchanged: true });
      }
      const result = await writeSettings(payload);
      const verify = await readSettings();
      return send(res, 200, { ok: true, ...result, verified: verify.source === 'ok' });
    } catch (e) {
      return send(res, 500, { error: String(e.message || e) });
    }
  }
  if (req.method === 'GET' && pathname === '/api/ping') {
    return send(res, 200, { ok: true, at: Date.now() });
  }

  // ===== 自建 OpenAI 兼容桥（脱离 DSH，供 CB 的 WorkbuddyConnector 使用）=====
  // 浏览器里的 OpenAI 兼容客户端会先发 CORS 预检，桥不校验 key，直接放行本机来源。
  if (req.method === 'OPTIONS' && /^\/(v1\/(models|chat\/completions)|healthz)\/?$/.test(pathname)) {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': req.headers['access-control-request-headers'] || 'authorization, content-type',
      'access-control-max-age': '86400',
    });
    return res.end();
  }
  if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/healthz/')) {
    return send(res, 200, await openaiBridge.health());
  }
  if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/v1/models/')) {
    return proxyToOriginalShim(req, res, pathname);
  }
  if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/v1/chat/completions/')) {
    let body;
    try { body = await readBody(req); }
    catch (e) {
      if (e?.code === 'PAYLOAD_TOO_LARGE') {
        return send(res, 413, { error: { message: String(e.message || e), type: 'invalid_request_error', code: 'request_too_large' } });
      }
      return send(res, 400, { error: { message: String(e.message || e), type: 'invalid_request_error' } });
    }
    return proxyToOriginalShim(req, res, pathname, body);
  }

  // ===== DSH 独立动作：直接调 WorkBuddy 官方 API，不依赖 DSH 进程 =====
  // 令牌只在 workbuddy-api 内部用于 Authorization；不显示、不写日志、不外传。
  if (pathname === '/api/actions/accounts') {
    const region = url.searchParams.get('region') || 'cn';
    return send(res, 200, await listAccounts(region));
  }
  if (pathname === '/api/actions/credits') {
    const region = url.searchParams.get('region') || 'cn';
    const accountId = url.searchParams.get('account') || undefined;
    try { return send(res, 200, await getCredits(region, accountId)); }
    catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
  }
  if (pathname === '/api/actions/checkin-status') {
    const region = url.searchParams.get('region') || 'cn';
    const accountId = url.searchParams.get('account') || undefined;
    try { return send(res, 200, await checkinStatus(region, accountId)); }
    catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
  }
  if (req.method === 'POST' && pathname === '/api/actions/checkin') {
    const region = url.searchParams.get('region') || 'cn';
    const accountId = url.searchParams.get('account') || undefined;
    try { return send(res, 200, await dailyCheckin(region, accountId)); }
    catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
  }
  if (req.method === 'POST' && pathname === '/api/actions/refresh-models') {
    const region = url.searchParams.get('region') || 'cn';
    try { return send(res, 200, await refreshModels(region)); }
    catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
  }
  if (req.method === 'POST' && pathname === '/api/actions/probe') {
    const region = url.searchParams.get('region') || 'cn';
    const modelId = url.searchParams.get('model') || '';
    const accountId = url.searchParams.get('account') || undefined;
    try { return send(res, 200, await probeModel(region, modelId, accountId)); }
    catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  // ===== 原版 client.js 约定的宿主路由（/plugins/dsh-connect-workbuddy/*）=====
  // 这些由原版卡片直接 fetch，形状与原版宿主一致，数据来自 DSH 独立 API。
  const HP = '/plugins/dsh-connect-workbuddy';
  if (pathname.startsWith(HP + '/')) {
    // 优先交给原版插件注册的路由（原版逻辑真正运行）
    const boot = await originalBoot;
    if (boot) {
      const entry = boot.routes.find((r) => r.path === pathname);
      if (entry) {
        // 原版 handler 自己处理 method 闸、loopback 校验、body 读取与 500。
        // 补一个默认 host（curl 直连时可能没有），其余交给真实 req/res。
        if (!req.headers.host) req.headers.host = '127.0.0.1:' + (process.env.BDY_CONNECT_PORT || '4179');
        // GET usage 做短时缓存 + 在途合并：下拉 N 个 label 的并发 fetch 只算一次，同帧返回。
        if (req.method === 'GET' && pathname === HP + '/usage') {
          try { return await cachedUsage(req, res, entry); }
          catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
        }
        try { return await entry.handler(req, res); }
        catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
      }
    }
    // 回退：原版未加载时的内置实现
    const sub = pathname.slice(HP.length + 1);
    const region = url.searchParams.get('region') || 'cn';
    const fast = url.searchParams.get('fast') === '1';
    try {
      if (req.method === 'GET' && sub === 'usage') return send(res, 200, await hostRoutes.usage(region, fast));
      if (req.method === 'GET' && sub === 'account-credits') return send(res, 200, await hostRoutes.accountCredits(region));
      if (req.method === 'GET' && sub === 'device-sdk') return send(res, 200, await hostRoutes.deviceSdk(region));
      if (req.method === 'GET' && sub === 'media-models') return send(res, 200, await hostRoutes.mediaModels(region));
      if (req.method === 'GET' && sub === 'models/multipliers') return send(res, 200, await hostRoutes.multipliers(region));
      if (req.method === 'POST' && sub === 'models/refresh') return send(res, 200, await hostRoutes.refreshModels(region));
      if (req.method === 'POST' && sub === 'probe') return send(res, 200, await hostRoutes.probe(region, url.searchParams.get('model') || ''));
      if (req.method === 'POST' && sub === 'tps') return send(res, 200, { ok: true, results: [] });
      if (req.method === 'POST' && sub === 'checkin') return send(res, 200, await hostRoutes.checkin(region, url.searchParams.get('account') || undefined));
      if (req.method === 'POST' && sub === 'benefit/claim') return send(res, 200, await hostRoutes.benefitClaim(region, url.searchParams.get('account') || url.searchParams.get('accountId') || undefined, url.searchParams.get('kind') || 'gift'));
      if (req.method === 'POST' && sub === 'accounts/refresh') return send(res, 200, { ok: true, accounts: await listAccounts(region) });
      if (req.method === 'POST' && sub === 'pool') return send(res, 200, await hostRoutes.poolAction(region, url.searchParams.get('action') || '', url.searchParams.get('account') || url.searchParams.get('accountId') || undefined, url.searchParams.get('model') || url.searchParams.get('modelId') || undefined));
      if (req.method === 'POST' && sub === 'device-sdk') return send(res, 200, await hostRoutes.deviceSdkAction(region, url.searchParams.get('action') || ''));
      if (req.method === 'POST' && sub === 'device-profile') return send(res, 200, { ok: false, error: '需 DSH 宿主会话' });
      if (req.method === 'POST' && sub === 'oauth') return send(res, 200, { ok: false, error: '需 DSH 宿主会话' });
      if (req.method === 'POST' && sub === 'transfer') return send(res, 200, { ok: false, error: '需 DSH 宿主会话' });
      if (req.method === 'POST' && sub === 'cli-live') return send(res, 200, { ok: false, running: false });
      if (req.method === 'POST' && sub === '__save') {
        let body;
        try { body = await readBody(req); } catch (e) { return send(res, 400, { error: String(e.message || e) }); }
        const result = await hostRoutes.saveField(body);
        if (result && result.error) return send(res, 500, result);
        return send(res, 200, result);
      }
      return send(res, 200, { ok: false, empty: true });
    } catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  return send(res, 404, { error: 'not found' });
}

export function startServer(port = 4179, host = '127.0.0.1') {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => send(res, 500, { error: String(e.message || e) }));
  });
  return new Promise((resolve) => {
    server.on('error', (e) => resolve({ server: null, error: e }));
    server.listen(port, host, () => resolve({ server, port: server.address().port, host }));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const port = Number(process.env.BDY_CONNECT_PORT || 4179);
  const { server, error } = await startServer(port);
  if (error) {
    console.error(`启动失败：${error.message}`);
    process.exit(1);
  }
  const infoFile = join(STATE_DIR, '.bdy-connect-server.json');
  await writeFile(infoFile, JSON.stringify({ pid: process.pid, port, host: '127.0.0.1', at: Date.now() }, null, 2));
  console.log(`bdy-connect 设置面板：http://127.0.0.1:${port}/`);
}
