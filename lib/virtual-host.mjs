/**
 * 虚拟化 DSH 宿主服务，让原版 dsh-connect-workbuddy 的 index.js 真正运行。
 * 原版 apply(ctx, config) 会：
 *   - 用 ctx.inject([service], cb) 拿 webServer/tools/web/commands/sessionProjections/settings
 *   - 用 ctx.llm.registerAdapter/registerConfigurableProviders/registerModelDiscovery 注册模型
 *   - 用 ctx.settings.update 写配置
 *   - 用 ctx.effect 注册 disposer
 * 我们捕获 webServer.register 的路由，交给本地 HTTP server 分发。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const NOOP = () => {};

function dshHome() { return process.env.DSH_HOME || join(homedir(), '.dsh'); }

/** 虚拟 webServer：捕获原版注册的路由 */
export function createWebServer() {
  const routes = [];
  return {
    routes,
    register(entry) {
      // entry: { kind:'exact', path, method?, auth?, handler(req,res) }
      routes.push(entry);
      return () => {
        const i = routes.indexOf(entry);
        if (i >= 0) routes.splice(i, 1);
      };
    },
  };
}

/** 虚拟 settings scope：写操作落到 live config，并回调 onUpdate 持久化 */
function createSettingsScope(liveConfig, onUpdate) {
  return {
    update: async (ns, patch, ...rest) => {
      // Cordis settings.update(ns, patch) 把 patch 合入 config 子树
      if (patch && typeof patch === 'object' && liveConfig) {
        for (const [k, v] of Object.entries(patch)) {
          if (v !== undefined) liveConfig[k] = v;
        }
      }
      if (onUpdate) await onUpdate(liveConfig);
      return true;
    },
    get: (ns) => liveConfig || {},
    configure: () => NOOP,
    set: () => NOOP,
    whileServed: (candidates, cb) => { cb(new Set(candidates)); return NOOP; },
    // 原版 __save 路由走 settings.describe() + settings.mutate(ns, ops)。
    // 之前 ctx.get('settings') 没实现 describe，导致所有卡片写入（含国际版
    // 供应商开关）拿到 503「settings service unavailable to this fiber」。
    // 这里按 0.1.7 的契约补上：describe 返回本插件命名空间的配置子树，
    // mutate 应用 set 操作（ops 形如 {op:'set', path:[field], value}）并持久化。
    describe: () => [{ ns: 'workbuddy', value: liveConfig }],
    mutate: async (ns, ops = []) => {
      for (const op of ops) {
        if (op?.op !== 'set' || !Array.isArray(op.path) || op.path.length === 0) continue;
        let obj = liveConfig;
        for (let i = 0; i < op.path.length - 1; i++) {
          const k = op.path[i];
          if (!obj[k] || typeof obj[k] !== 'object') obj[k] = {};
          obj = obj[k];
        }
        obj[op.path[op.path.length - 1]] = op.value;
      }
      if (onUpdate) await onUpdate(liveConfig);
      return true;
    },
  };
}

/** 虚拟 ctx */
export function createCtx(webServer, liveConfig, onUpdate) {
  const services = {
    webServer,
    tools: { register: (t) => { /* 生图/生视频/codebuddy_ask 工具：本机面板不执行，记录即可 */ return NOOP; } },
    web: {},
    commands: { register: () => NOOP },
    sessionProjections: {},
    settings: createSettingsScope(liveConfig, onUpdate),
  };
  const effects = [];
  const logger = {
    info: (...a) => {}, warn: (...a) => {}, error: (...a) => console.error('[dsh]', ...a), debug: NOOP,
  };
  // 原版把注册返回值当 disposable + .replace() 用
  const disposable = () => ({ replace: NOOP, dispose: NOOP, [Symbol.dispose]: NOOP });
  const llm = {
    registerAdapter: () => disposable(),
    registerConfigurableProviders: () => disposable(),
    registerModelDiscovery: () => disposable(),
  };
  const ctx = {
    name: 'dsh-connect-workbuddy',
    logger,
    llm,
    settings: services.settings,
    effect(fn, label) {
      const r = fn();
      effects.push(r);
      return () => { if (typeof r === 'function') r(); };
    },
    get(name) {
      if (name === 'webServer') return webServer;
      if (name === 'settings') return services.settings;
      if (name === 'name') return 'dsh-connect-workbuddy';
      if (name === 'agentDefaultModel') return { currentSelection: () => undefined };
      return undefined;
    },
    on: () => NOOP,
    fiber: () => NOOP,
    inject(names, cb) {
      // 原版 inject(["tools"], cb) 里 cb 收到的是 { tools:<service>, effect, get, on ... }
      // —— 具名服务作为属性，基础 ctx 方法作为同级属性。
      const provided = Object.assign(Object.create(ctx), {
        effect: ctx.effect, get: ctx.get, on: ctx.on, fiber: ctx.fiber,
        logger, inject: ctx.inject, name: ctx.name,
      });
      for (const n of names) provided[n] = services[n];
      // Cordis 的 inject 回调是延迟执行的（当前同步 setup 完成后才跑），
      // 立即调用会触发 TDZ（writeDeviceSdkEnabled before initialization）。
      queueMicrotask(() => cb(provided));
      return NOOP;
    },
  };
  return ctx;
}

/**
 * 上游缺陷适配（只改运行期原型，保持 upstream/ 逐字节原样）：
 * WorkBuddyCredentialStore 在网关 401 时把凭据文件记进 edgeRejectedFiles，本意是
 * 「让同账号的其它凭据顶上，没有替代时再回退」。但 syncVault 对降级集合里的 vault
 * 文件直接 continue，而 rejectedById 只兜底桌面候选文件——于是仅存在于 vault 的账号
 * 被降级后会从 accounts() 里彻底消失，直到进程重启；面板便把它们误报成「在本机已不再登录」。
 *
 * 这里仅在 syncVault 期间临时移出 vault 目录内的降级项，保留上游「有替代凭据优先替代」
 * 的顺序，同时保证 vault-only 账号始终留在扫描结果中。
 */
let vaultDemotionPatched = false;
async function patchVaultDemotion(pluginDir) {
  if (vaultDemotionPatched) return;
  vaultDemotionPatched = true;
  const mod = await import(pathToFileURL(join(pluginDir, 'lib', 'host-heartbeat-DuUxAvcH.js')).href);
  const Store = mod.F;
  if (!Store?.prototype?.syncVault) return;
  const orig = Store.prototype.syncVault;
  const norm = (p) => String(p || '').replace(/\\/g, '/');
  Store.prototype.syncVault = async function (scan, dismissed) {
    const rejected = this.edgeRejectedFiles;
    const vaultDir = this.vaultDir?.();
    const suspended = [];
    if (rejected?.size && vaultDir) {
      const prefix = norm(vaultDir).replace(/\/+$/, '') + '/';
      for (const p of rejected) {
        if (norm(p).startsWith(prefix)) {
          rejected.delete(p);
          suspended.push(p);
        }
      }
    }
    try { return await orig.call(this, scan, dismissed); }
    finally { for (const p of suspended) rejected.add(p); }
  };
}

/** 加载并 apply 原版 index.js，返回捕获的路由 */
export async function bootOriginal(pluginDir, config = {}, onUpdate = null) {
  await patchVaultDemotion(pluginDir);
  const webServer = createWebServer();
  const ctx = createCtx(webServer, config, onUpdate);
  const entry = pathToFileURL(join(pluginDir, 'lib', 'index.js')).href;
  const mod = await import(entry);
  // config 是原版插件的真实配置（cordis.patch.yml 的 config 子树），
  // 原版从 config.regions[region].* 读账号池/模型/开关。传引用以保持 live。
  await mod.apply(ctx, config);
  // 等所有延迟的 inject 回调跑完（微任务 + setImmediate 让同步初始化全部完成）
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // applySelection 内部的 restampBusyLevels 是异步的（fetchModelBusy 走上游 API），
  // 给它一点时间填充 busyLevel 实时负载，让模型徽标显示真实拥堵状态。
  await new Promise((r) => setTimeout(r, 2500));
  return { mod, webServer, routes: webServer.routes };
}
