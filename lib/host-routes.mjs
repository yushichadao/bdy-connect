import { readSettings, writeSettings } from './config.mjs';
import { readSharedState, readPoolProbes } from './state.mjs';
import * as api from './workbuddy-api.mjs';
import http from 'node:http';

/**
 * turnCredits 是 DSH 进程内累计的「本区已计价 N 轮 / X 积分」，不落盘。
 * 只在 DSH 运行时从其匿名 usage 路由读取；无 DSH 时用 0（面板仍可用）。
 */
async function dshTurnCredits(region) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port: 62744,
      path: `/plugins/dsh-connect-workbuddy/usage?region=${region}&fast=1`,
      method: 'GET', timeout: 1200, headers: { accept: 'application/json' },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { if (body.length < 8192) body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body).turnCredits); }
        catch { resolve(undefined); }
      });
    });
    req.on('error', () => resolve(undefined));
    req.on('timeout', () => { req.destroy(); resolve(undefined); });
    req.end();
  });
}

/**
 * 为原版 client.js 提供它与宿主约定的状态文档形状（token-free）。
 * 数据来自：共享配置 cordis.patch.yml + 共享状态 JSON + WorkBuddy 官方 API（DSH 独立）。
 */

function regionConfig(cfg, region) {
  const regions = cfg.regions && typeof cfg.regions === 'object' ? cfg.regions : {};
  return regions[region] && typeof regions[region] === 'object' ? regions[region] : {};
}

function toWebModel(m, budgets = {}) {
  const out = {
    id: m.id,
    name: m.name || m.id,
    contextWindow: (budgets[m.id] && budgets[m.id].contextWindow) || m.contextWindow || 0,
    nativeContextWindow: m.contextWindow || 0,
    maxTokens: m.maxTokens || 0,
  };
  if (typeof m.creditMultiplier === 'number') out.creditMultiplier = m.creditMultiplier;
  if (typeof m.supportsImages === 'boolean') out.supportsImages = m.supportsImages;
  if (typeof m.busyLevel === 'string') out.busyLevel = m.busyLevel;
  if (m.reasoning && typeof m.reasoning === 'object') {
    out.reasoning = {};
    if (Array.isArray(m.reasoning.supportedEfforts)) out.reasoning.supportedEfforts = m.reasoning.supportedEfforts;
    if (m.reasoning.defaultEffort !== undefined) out.reasoning.defaultEffort = m.reasoning.defaultEffort;
    if (m.reasoning.canDisableThinking !== undefined) out.reasoning.canDisableThinking = m.reasoning.canDisableThinking;
  }
  if (Array.isArray(m.promos)) out.promos = m.promos;
  return out;
}

function toWebAccount(a, selectedId) {
  return {
    id: a.accountId,
    accountName: a.nickname || '',
    domain: a.domain || '',
    source: 'vault',
    tokenExpiresAtMs: a.expiresAt ? a.expiresAt * 1000 : Date.now() + 86400000,
    selected: a.accountId === selectedId,
  };
}

/** GET /plugins/dsh-connect-workbuddy/usage?region=cn[&fast=1] */
export async function usage(region, fast = false) {
  const [settings, state] = await Promise.all([readSettings(), readSharedState()]);
  const cfg = settings.config || {};
  const rc = regionConfig(cfg, region);
  const pool = rc.pool && typeof rc.pool === 'object' ? rc.pool : {};
  const accounts = await api.listAccounts(region);
  const selectedId = (cfg.accounts && cfg.accounts[region]) || '';

  const catalog = Array.isArray(rc.lastCatalog) ? rc.lastCatalog : [];
  const budgets = rc.contextBudgets || {};
  const enabled = Array.isArray(rc.enabledModelIds) ? rc.enabledModelIds : [];
  const imageIds = Array.isArray(rc.imageModelIds) ? rc.imageModelIds : [];
  const offIds = Array.isArray(rc.offModelIds) ? rc.offModelIds : [];

  const doc = {
    status: accounts.length ? 'signed-in' : 'signed-out',
    enabled: rc.enabled === true,
    showCreditsInMainUi: rc.showCreditsInMainUi !== false,
    showNewModelsInMainUi: rc.showNewModels === true,
    creditPosition: rc.creditPosition || 'composer',
    imageToolEnabled: cfg.imageToolEnabled === true,
    videoToolEnabled: cfg.videoToolEnabled === true,
    preferredImageModel: rc.preferredImageModel || '',
    preferredVideoModels: rc.preferredVideoModels || {},
    cliBridgeEnabled: cfg.cliBridge?.enabled === true,
    sidebarPanelEnabled: cfg.sidebarPanel === true,
    webSearchEnabled: cfg.webSearch?.enabled === true,
    webSearchTakeover: cfg.webSearch?.takeover || 'not-attempted',
    pollIntervalMs: cfg.pollIntervalMs || 300000,
    cliBridgeModel: cfg.cliBridge?.model || '',
    cliBridgeEffort: cfg.cliBridge?.effort || '',
    cliBridgeRegionOrder: cfg.cliBridge?.regionOrder || '',
    dropForeignThinking: cfg.dropForeignThinking === true,
    busyLevels: {},
    accounts: accounts.map((a) => toWebAccount(a, selectedId)),
    models: catalog.map((m) => toWebModel(m, budgets)),
    enabledModelIds: enabled,
    imageModelIds: imageIds,
    offModelIds: offIds,
    contextBudgets: budgets,
    defaultThinkingEfforts: rc.defaultThinkingEfforts || {},
    diagVolatile: { regions: true, accounts: true, authFile: true },
    accountId: selectedId,
    region,
    turnCredits: (await dshTurnCredits(region)) || { total: 0, turns: 0, unknownTurns: 0, last: 0 },
    lastRefresh: Date.now(),
  };

  // 顶层当前账号字段（原版 ...account 展开，诊断 tab 会读）
  const sel = accounts.find((a) => a.accountId === selectedId) || accounts[0];
  doc.accountName = sel?.nickname || '';
  doc.domain = sel?.domain || '';
  doc.tokenExpiresAtMs = sel?.expiresAt ? sel.expiresAt * 1000 : Date.now() + 86400000;
  doc.refreshExpiresAtMs = Date.now() + 7 * 86400000;

  // 非 fast 时补实时积分/签到
  if (!fast && accounts.length) {
    try {
      const credits = await api.getCredits(region, selectedId || undefined);
      if (credits.ok) doc.credits = toCredits(credits);
    } catch { /* 忽略 */ }
    try {
      const st = await api.checkinStatus(region, selectedId || undefined);
      if (st.ok) doc.checkin = st;
    } catch { /* 忽略 */ }
  }

  doc.pool = await poolSection(region, cfg, accounts, state, selectedId, fast);
  // 顶层 accounts 也补每账号积分（composer 面板 creditsOf 之后按 id 合并）
  if (!fast) {
    const byId = new Map((doc.pool.accounts || []).map((a) => [a.accountId, a.credits]));
    for (const a of doc.accounts) if (byId.has(a.id)) a.credits = byId.get(a.id);
  }
  return doc;
}

function toCredits(c) {
  const packages = (c.packages || []).map((p) => ({
    packageName: p.name,
    remain: p.remain,
    size: p.size || 0,
    monthly: p.monthly === true,
    ...p.refreshAt ? { refreshAtMs: p.refreshAt } : {},
    ...p.expiresAt ? { expiresAtMs: p.expiresAt } : {},
  }));
  return {
    total: c.credit,
    packages,
    expiringSoon: 0,
    ...packages.length ? {} : {},
  };
}

async function poolSection(region, cfg, accounts, state, selectedId, fast) {
  const rc = regionConfig(cfg, region);
  const pool = rc.pool && typeof rc.pool === 'object' ? rc.pool : {};
  const members = Array.isArray(pool.memberAccountIds) ? pool.memberAccountIds : [];
  const order = Array.isArray(pool.orderAccountIds) ? pool.orderAccountIds : [];
  const listed = new Set(accounts.map((a) => a.accountId));
  const { probes, checkedInIds } = await readPoolProbes(region);
  // 目标模型解析（原版 resolveProbeModel）：saved id 在目录→preferred；不在→stale；无→free/none
  const catalogModels = rc.lastCatalog || [];
  const savedTarget = typeof pool.targetModelId === 'string' ? pool.targetModelId : '';
  let target;
  if (savedTarget !== '') {
    target = catalogModels.some((m) => m.id === savedTarget)
      ? { modelId: savedTarget, source: 'preferred' }
      : { staleModelId: savedTarget, source: 'stale' };
  } else {
    const free = catalogModels.find((m) => m.creditMultiplier === 0);
    target = free ? { modelId: free.id, source: 'free' } : { source: 'none' };
  }

  // 每个账号的真实积分（原版 workBuddyWebPool 就是逐账号读；fast 首屏省掉）
  const creditsById = new Map();
  if (!fast && accounts.length) {
    const results = await Promise.all(accounts.map(async (a) => {
      try { return [a.accountId, await api.getCredits(region, a.accountId)]; }
      catch { return [a.accountId, null]; }
    }));
    for (const [id, r] of results) if (r && r.ok) creditsById.set(id, r);
  }

  const poolAccounts = accounts.map((a) => {
    const c = creditsById.get(a.accountId);
    const nearest = c?.packages?.reduce((m, p) => (p.expiresAt && (!m || p.expiresAt < m) ? p.expiresAt : m), null);
    const raw = probes[a.accountId];
    // 原版每行探测状态：✓可用 · credit 0 · 测试于… · 9小时前；以及签到勾
    const probe = raw ? {
      outcome: typeof raw.outcome === 'string' ? raw.outcome : 'unknown',
      ...typeof raw.atMs === 'number' ? { atMs: raw.atMs } : {},
      ...typeof raw.message === 'string' ? { message: raw.message } : {},
      ...typeof raw.modelId === 'string' ? { modelId: raw.modelId } : {},
      source: typeof raw.source === 'string' ? raw.source : 'test-batch',
    } : undefined;
    return {
      id: a.accountId,
      accountId: a.accountId,
      accountName: a.nickname || '',
      nickname: a.nickname || '',
      domain: a.domain || '',
      source: 'vault',
      selected: a.accountId === selectedId,
      tokenExpiresAtMs: a.expiresAt ? a.expiresAt * 1000 : Date.now() + 86400000,
      credits: c ? c.credit : undefined,
      ...nearest ? { nextExpiry: { amount: c.packages.filter((p) => p.expiresAt === nearest).reduce((s, p) => s + p.remain, 0), atMs: nearest } } : {},
      ...probe ? { probe } : {},
      checkedInToday: checkedInIds.includes(a.accountId),
      checkinSupported: true,
      current: a.accountId === selectedId,
      isMember: members.includes(a.accountId),
    };
  });
  return {
    enabled: pool.enabled === true,
    ...typeof pool.creditFloor === 'number' && pool.creditFloor !== 0 ? { creditFloor: pool.creditFloor } : {},
    ...pool.autoCheckin === true ? { autoCheckin: true } : {},
    ...pool.growthRedeem === true ? { growthRedeem: true } : {},
    ...pool.growthActivity === true ? { growthActivity: true } : {},
    ...target.modelId !== undefined ? { targetModelId: target.modelId } : {},
    ...target.staleModelId !== undefined ? { staleTargetModelId: target.staleModelId } : {},
    targetModelSource: target.source,
    catalog: rc.lastCatalog || [],
    memberAccountIds: members,
    // 原版 effectiveMembers=dirty? draft : savedEffective；必须提供，否则批量按钮全禁用
    effectiveMemberAccountIds: members.filter((id) => listed.has(id)),
    ...order.length ? { orderAccountIds: order.filter((id) => listed.has(id)) } : {},
    accounts: poolAccounts,
    checkinSupported: true,
    ...pool.enabled === true && selectedId ? { currentAccountId: selectedId } : {},
  };
}

/** GET /plugins/dsh-connect-workbuddy/account-credits?region=cn */
export async function accountCredits(region) {
  const accounts = await api.listAccounts(region);
  const out = [];
  for (const a of accounts) {
    try {
      const c = await api.getCredits(region, a.accountId);
      out.push({
        id: a.accountId,
        accountName: a.nickname || '',
        selected: false,
        credits: c.ok ? c.credit : 0,
        expiringSoon: 0,
        nearestExpiryMs: null,
      });
    } catch { /* 忽略 */ }
  }
  return { accounts: out };
}

/** POST /plugins/dsh-connect-workbuddy/models/refresh?region=cn */
export async function refreshModels(region) {
  const r = await api.refreshModels(region);
  return { ok: r.ok, count: r.count || 0, models: r.models || [], error: r.error || null };
}

/** POST /plugins/dsh-connect-workbuddy/probe?region=cn&model=... */
export async function probe(region, modelId) {
  return api.probeModel(region, modelId);
}

/** POST /plugins/dsh-connect-workbuddy/checkin?region=cn&account=... */
export async function checkin(region, accountId) {
  return api.dailyCheckin(region, accountId);
}

/**
 * POST /plugins/dsh-connect-workbuddy/pool?region=cn&action=...[&accountId=...&modelId=...]
 * 原版 client 的签到/兑换/点亮/测试/删除全部走这里。
 * 返回 { action, rows:[{accountId,accountName,status,credit?,message?}] }。
 */
export async function poolAction(region, action, accountId, modelId) {
  const settings = await readSettings();
  const rc = regionConfig(settings.config || {}, region);
  const pool = rc.pool && typeof rc.pool === 'object' ? rc.pool : {};
  const members = Array.isArray(pool.memberAccountIds) ? pool.memberAccountIds : [];
  const targets = accountId ? [accountId] : members;

  if (action === 'checkin') {
    const rows = [];
    for (const id of targets) rows.push(await api.claimCheckin(region, id));
    return { action: 'checkin', rows };
  }
  if (action === 'growth-redeem') {
    const rows = [];
    for (const id of targets) rows.push(await api.claimGrowthRedeem(region, id));
    return { action, rows };
  }
  if (action === 'growth-activity') {
    const rows = [];
    const model = modelId || pool.targetModelId || 'hy4flash-free';
    for (const id of targets) rows.push(await api.markGrowthActivity(region, id, model));
    return { action, rows };
  }
  if (action === 'test') {
    const model = modelId || pool.targetModelId;
    if (!model) return { action: 'test', modelId: undefined, reason: 'no-target-model', error: '请先在账号池选择目标模型' };
    const rows = targets.length ? await api.testAccounts(region, model, targets) : [];
    return { action: 'test', modelId: model, rows };
  }
  if (action === 'remove') {
    return { action: 'remove', ok: true, message: '账号删除需在原版 DSH 中操作（涉及凭据文件）', accountId };
  }
  return { ok: false, error: 'unsupported action: ' + action };
}

/** GET /plugins/dsh-connect-workbuddy/device-sdk?region=cn */
export async function deviceSdk(region) {
  return { state: 'virtual', tier: 'virtual', available: false, hint: '设备 SDK 状态由 DSH 宿主提供，本面板以虚拟值展示' };
}

/** POST /plugins/dsh-connect-workbuddy/device-sdk?region=cn&action=enable|disable */
export async function deviceSdkAction(region, action) {
  return { state: 'virtual', tier: 'virtual', available: false, action, ok: false, hint: '设备档位写入需 DSH 宿主，本面板不支持' };
}

/** GET /plugins/dsh-connect-workbuddy/media-models?region=cn */
export async function mediaModels(region) {
  const r = await api.refreshModels(region);
  const media = (r.models || []).filter((m) => m.supportsImages);
  return { models: media.map((m) => ({ id: m.id, name: m.name, tags: ['text-to-image'] })), error: r.error || null };
}

/** POST /plugins/dsh-connect-workbuddy/benefit/claim?region=cn&account=<id>&kind=compensation|gift */
export async function benefitClaim(region, accountId, kind) {
  if (!accountId) return { error: 'accountId is required' };
  if (kind !== 'compensation' && kind !== 'gift') return { error: 'kind must be compensation or gift' };
  const r = await api.claimBenefit(region, accountId, kind);
  if (!r.ok) return { error: r.error || 'claim failed' };
  const status = await api.benefitStatus(region, accountId);
  return { claimed: true, benefit: status.find((b) => b.kind === kind) || { kind, claimed: true } };
}

/** GET /plugins/dsh-connect-workbuddy/models/multipliers?region=cn */
export async function multipliers(region) {
  const r = await api.refreshModels(region);
  return { models: (r.models || []).map((m) => ({ id: m.id, creditMultiplier: m.creditMultiplier })), error: r.error || null };
}

/**
 * POST /plugins/dsh-connect-workbuddy/__save
 * 原版 client 所有设置写入都先走这里：body = { field, value }。
 * 真正写回 cordis.patch.yml 并回读确认，返回 { value: <已落盘的值> }。
 */
export async function saveField(body) {
  const field = body?.field;
  const value = body?.value;
  if (typeof field !== 'string' || !field) return { error: 'missing field' };
  const settings = await readSettings();
  if (settings.source !== 'ok') return { error: '配置源异常，禁止写回' };
  // 只传改动的字段作为 patch。writeSettings 内部会在锁内重读磁盘并深合并，
  // 避免用旧快照整块覆盖掉 DSH 同时写入的其它字段（并发竞态）。
  try {
    await writeSettings({ [field]: value });
    // 回读确认
    const verify = await readSettings();
    const committed = verify.config && verify.config[field] !== undefined ? verify.config[field] : value;
    return { ok: true, value: committed };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}
