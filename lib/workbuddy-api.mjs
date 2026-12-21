import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

/**
 * DSH 独立的 WorkBuddy 上游客户端。
 *
 * 只读取 ~/.dsh/workbuddy-vault/<region>/*.json 里的 accessToken/uid/domain，
 * 仅向 WorkBuddy 官方域名发请求。令牌只在本模块内部用于 Authorization，
 * 绝不写入日志、不回传 UI、不发给第三方。
 */

const CN_CHAT_BASE = 'https://copilot.tencent.com';
const CN_BILLING_BASE = 'https://www.codebuddy.cn';
const GLOBAL_BASE = 'https://www.workbuddy.ai';
const CLIENT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0';
const TIMEOUT = 30_000;

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh');
}

function regionOf(domain) {
  const d = String(domain || '').toLowerCase();
  return d === 'workbuddy.ai' || d.endsWith('.workbuddy.ai') || d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai') ? 'global' : 'cn';
}

function baseOf(credential, kind) {
  if (regionOf(credential.domain) === 'global') return GLOBAL_BASE;
  return kind === 'billing' ? CN_BILLING_BASE : CN_CHAT_BASE;
}

function originOf(credential) {
  return regionOf(credential.domain) === 'global' ? GLOBAL_BASE : CN_BILLING_BASE;
}

/** 令牌内部使用，不在任何返回值里出现。 */
async function loadCredential(region, accountId) {
  const dir = join(dshHome(), 'workbuddy-vault', region === 'global' ? 'global' : 'cn');
  let files = [];
  try { files = (await readdir(dir)).filter((f) => f.endsWith('.json')); } catch { return null; }
  const target = accountId ? files.find((f) => f === `${accountId}.json`) : null;
  const chosen = target || files[0];
  if (!chosen) return null;
  try {
    const j = JSON.parse(await readFile(join(dir, chosen), 'utf8'));
    const token = j?.auth?.accessToken;
    if (typeof token !== 'string' || token.length === 0) return null;
    return {
      accessToken: token,
      uid: typeof j.account?.uid === 'string' ? j.account.uid : '',
      domain: typeof j.auth?.domain === 'string' ? j.auth.domain : '',
      enterpriseId: typeof j.auth?.enterpriseId === 'string' ? j.auth.enterpriseId : '',
      accountId: j.accountId || chosen.replace(/\.json$/, ''),
      nickname: typeof j.account?.nickname === 'string' ? j.account.nickname : '',
    };
  } catch { return null; }
}

async function listCredentials(region) {
  const dir = join(dshHome(), 'workbuddy-vault', region === 'global' ? 'global' : 'cn');
  let files = [];
  try { files = (await readdir(dir)).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) {
    try {
      const j = JSON.parse(await readFile(join(dir, f), 'utf8'));
      out.push({
        accountId: j.accountId || f.replace(/\.json$/, ''),
        nickname: typeof j.account?.nickname === 'string' ? j.account.nickname : '',
        domain: typeof j.auth?.domain === 'string' ? j.auth.domain : '',
        expiresAt: typeof j.auth?.expiresAt === 'number' ? j.auth.expiresAt : null,
      });
    } catch { /* 跳过坏文件 */ }
  }
  return out;
}

function commonHeaders(credential, kind = 'chat') {
  const origin = originOf(credential);
  const h = {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: origin,
    Referer: `${origin}/`,
    'User-Agent': CLIENT_UA,
    Authorization: `Bearer ${credential.accessToken}`,
  };
  if (credential.uid) h['X-User-Id'] = credential.uid;
  if (credential.enterpriseId) { h['X-Enterprise-Id'] = credential.enterpriseId; h['X-Tenant-Id'] = credential.enterpriseId; }
  if (credential.domain) h['X-Domain'] = credential.domain;
  if (kind === 'billing') h['Content-Type'] = 'application/json';
  return h;
}

async function request(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, ok: res.ok, json, text };
}

function envelope(json) {
  if (!json || typeof json !== 'object') return { code: -1, data: {}, msg: '' };
  return {
    code: typeof json.code === 'number' ? json.code : (json.retcode != null ? Number(json.retcode) : -1),
    data: json.data && typeof json.data === 'object' ? json.data : {},
    msg: typeof json.msg === 'string' ? json.msg : (typeof json.message === 'string' ? json.message : ''),
  };
}

function redact(text) {
  return String(text || '').replace(/Bearer\s+\S+/gi, 'Bearer ***').slice(0, 200);
}

/** 模型目录（app 通道 /v3/config；国内 CN 也能用，带 promo/tier）。 */
export async function refreshModels(region = 'cn') {
  const credential = await loadCredential(region);
  if (!credential) return { ok: false, error: '未找到可用凭据' };
  const base = baseOf(credential, 'chat');
  const url = `${base}/v3/config`;
  const res = await request(url, {
    method: 'GET',
    headers: {
      ...commonHeaders(credential, 'chat'),
      'X-Product': 'SaaS',
      'X-Requested-With': 'XMLHttpRequest',
      Connection: 'close',
      'User-Agent': regionOf(credential.domain) === 'global' ? 'WorkBuddy/5.8.3' : CLIENT_UA,
    },
  });
  const env = envelope(res.json);
  if (!res.ok || env.code !== 0) return { ok: false, error: redact(res.text), status: res.status };
  const models = extractModels(env.data);
  return { ok: true, count: models.length, models, at: Date.now() };
}

function extractModels(data) {
  const out = [];
  const seen = new Set();
  const containers = [data?.models, data?.modelList, data?.data?.models, data?.config?.models];
  for (const c of containers) {
    if (!Array.isArray(c)) continue;
    for (const m of c) {
      const id = typeof m?.id === 'string' ? m.id : (typeof m?.model === 'string' ? m.model : '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name: typeof m.name === 'string' ? m.name : id,
        creditMultiplier: parseMultiplier(m.credits ?? m.creditMultiplier),
        supportsImages: Array.isArray(m.inputModalities) ? m.inputModalities.includes('image') : Boolean(m.supportsImages),
        reasoning: m.reasoning && typeof m.reasoning === 'object' ? { supportedEfforts: m.reasoning.supportedEfforts || [] } : undefined,
      });
    }
  }
  return out;
}

function parseMultiplier(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return undefined;
  const m = /x\s*([0-9]*\.?[0-9]+)/i.exec(v);
  return m ? Number(m[1]) : undefined;
}

/** 积分/资源（只读）。按原版 fetchCredits 的真实请求体与嵌套字段解析。 */
export async function getCredits(region = 'cn', accountId) {
  const credential = await loadCredential(region, accountId);
  if (!credential) return { ok: false, error: '未找到可用凭据' };
  const base = baseOf(credential, 'billing');
  const url = `${base}/v2/billing/meter/get-user-resource`;

  // 企业版：credit 是已花费，剩余 = limitNum - credit
  if (credential.enterpriseId) {
    const er = await request(`${base}/billing/meter/get-enterprise-user-usage`, {
      method: 'POST', headers: commonHeaders(credential, 'billing'), body: '{}',
    });
    const ee = envelope(er.json);
    if (er.ok && ee.code === 0) {
      const d = ee.data?.Data && typeof ee.data.Data === 'object' ? ee.data.Data : (ee.data || {});
      const limit = Number(d.limitNum ?? d.LimitNum ?? 0);
      const spent = Number(d.credit ?? d.Credit ?? 0);
      return { ok: true, credit: Math.max(0, limit - spent), accountId: credential.accountId, nickname: credential.nickname, enterprise: true };
    }
  }

  const now = new Date();
  const fmt = (d) => [
    d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'),
  ].join('-') + ' ' + [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':');
  const body = JSON.stringify({
    PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3],
    PackageEndTimeRangeBegin: fmt(now),
    PackageEndTimeRangeEnd: fmt(new Date(now.getTime() + 3185136e6)),
  });
  const res = await request(url, { method: 'POST', headers: commonHeaders(credential, 'billing'), body });
  const env = envelope(res.json);
  if (!res.ok || env.code !== 0) return { ok: false, error: redact(res.text), status: res.status };

  const wrapper = env.data && typeof env.data === 'object' ? env.data : {};
  const data = wrapper.Response && typeof wrapper.Response === 'object' ? wrapper.Response : {};
  const inner = data.Data && typeof data.Data === 'object' ? data.Data : {};
  const rawAccounts = Array.isArray(inner.Accounts) ? inner.Accounts : [];
  const nowMs = Date.now();
  const parseDate = (raw) => {
    if (typeof raw === 'number' && raw > 0xe8d4a51000) return raw;
    if (typeof raw === 'string' && raw !== '') { const p = Date.parse(raw); if (!Number.isNaN(p)) return p; }
    return undefined;
  };
  const precise = (a, key) => {
    const v = a[`${key}Precise`];
    if (typeof v === 'string' && v !== '') { const n = Number.parseFloat(v); if (Number.isFinite(n)) return n; }
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    return typeof a[key] === 'number' ? a[key] : 0;
  };
  let total = 0;
  const packages = [];
  for (const a of rawAccounts) {
    if (!a || typeof a !== 'object') continue;
    const monthly = a.CapacityType === 4;
    const remain = a.CycleCapacityRemain !== undefined || a.CycleCapacityRemainPrecise !== undefined
      ? precise(a, 'CycleCapacityRemain') : precise(a, 'CapacityRemain');
    const capped = remain < 0 ? 0 : remain;
    const cycleEnd = parseDate(a.CycleEndTime);
    const expires = monthly ? undefined : (parseDate(a.ExpiredTime) ?? cycleEnd);
    if (!monthly && (capped <= 0 || (expires !== undefined && expires <= nowMs))) continue;
    total += capped;
    packages.push({
      name: typeof a.PackageName === 'string' ? a.PackageName : '(unnamed)',
      remain: capped,
      monthly,
      expiresAt: expires ?? null,
      refreshAt: monthly && cycleEnd !== undefined ? cycleEnd + 1000 : null,
    });
  }
  return { ok: true, credit: total, packages, accountId: credential.accountId, nickname: credential.nickname };
}

/** 签到状态（只读）。 */
export async function checkinStatus(region = 'cn', accountId) {
  const credential = await loadCredential(region, accountId);
  if (!credential) return { ok: false, error: '未找到可用凭据' };
  const base = baseOf(credential, 'billing');
  const url = `${base}/v2/billing/meter/checkin-activity-status`;
  const res = await request(url, { method: 'POST', headers: commonHeaders(credential, 'billing'), body: '{}' });
  const env = envelope(res.json);
  if (!res.ok || env.code !== 0) return { ok: false, error: redact(res.text), status: res.status };
  const d = env.data || {};
  return {
    ok: true,
    active: d.active === true,
    todayCheckedIn: d.today_checked_in === true,
    streakDays: typeof d.streak_days === 'number' ? d.streak_days : 0,
  };
}

/** 每日签到（写操作，真实消耗/领取）。 */
export async function dailyCheckin(region = 'cn', accountId) {
  const credential = await loadCredential(region, accountId);
  if (!credential) return { ok: false, error: '未找到可用凭据' };
  const base = baseOf(credential, 'billing');
  const url = `${base}/v2/billing/meter/daily-checkin`;
  const res = await request(url, { method: 'POST', headers: commonHeaders(credential, 'billing'), body: '{}' });
  const env = envelope(res.json);
  if (!res.ok || env.code !== 0) return { ok: false, error: redact(res.text), status: res.status };
  const d = env.data || {};
  return { ok: true, credit: typeof d.credit === 'number' ? d.credit : 0, streakDays: typeof d.streak_days === 'number' ? d.streak_days : 0 };
}

/** 模型可用性探测（最小 chat 请求，真实花费极少积分）。 */
export async function probeModel(region = 'cn', modelId, accountId) {
  if (!modelId) return { ok: false, error: '缺少 modelId' };
  const credential = await loadCredential(region, accountId);
  if (!credential) return { ok: false, error: '未找到可用凭据' };
  const base = baseOf(credential, 'chat');
  const url = `${base}/v2/chat/completions`;
  const body = JSON.stringify({
    model: modelId,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 1,
    stream: true,
  });
  const res = await request(url, { method: 'POST', headers: commonHeaders(credential, 'chat'), body });
  // SSE：只要拿到一个 data: {...} 且无 error 即视为可用
  let sawData = false;
  let err = '';
  for (const line of String(res.text || '').split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const j = JSON.parse(payload);
      if (j?.error) err = String(j.error?.message || j.error);
      else sawData = true;
    } catch { /* 忽略非 JSON 分片 */ }
  }
  const out = { ok: res.ok && sawData && !err, status: res.status, modelId };
  if (!out.ok) out.message = err ? redact(err) : redact(res.text);
  return out;
}

export async function listAccounts(region = 'cn') {
  return listCredentials(region);
}

/**
 * 流式 chat 到 WorkBuddy 官方 /v2/chat/completions，供自建 OpenAI 桥使用。
 * 按 accountIds 顺序做账号故障转移：429/403（频率限制）、401（令牌失效）
 * 或网络异常时换下一个账号，拿到其他响应后把可读流交给调用方。令牌只用于 Authorization，不进返回值。
 */
export async function chatStream(region, payload, accountIds) {
  const ids = Array.isArray(accountIds) && accountIds.length ? accountIds : [undefined];
  let last = null;
  for (const id of ids) {
    const credential = await loadCredential(region, id);
    if (!credential) continue;
    const base = baseOf(credential, 'chat');
    let res;
    try {
      res = await fetch(`${base}/v2/chat/completions`, {
        method: 'POST',
        headers: {
          ...commonHeaders(credential, 'chat'),
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json, */*',
        },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      last = { ok: false, error: String(e?.message || e) };
      continue;
    }
    if (res.status === 429 || res.status === 403 || res.status === 401) {
      try { await res.text(); } catch { /* 丢弃限流/失效响应体 */ }
      last = { ok: false, status: res.status };
      continue;
    }
    return { ok: res.ok, status: res.status, res, accountId: credential.accountId, nickname: credential.nickname };
  }
  return last || { ok: false, error: '未找到可用凭据' };
}

// ===== 批量动作（账号池：签到 / 兑换 / 点亮 / 测试）=====

/** 单个账号签到；返回 checkin-shaped row。 */
export async function claimCheckin(region, accountId) {
  const credential = await loadCredential(region, accountId);
  if (!credential) return { accountId, status: 'failed', message: 'no credential' };
  const base = baseOf(credential, 'billing');
  const name = credential.nickname;
  try {
    // 先读状态，已签到不重复领
    const st = await request(`${base}/v2/billing/meter/checkin-activity-status`, {
      method: 'POST', headers: commonHeaders(credential, 'billing'), body: '{}',
    });
    const sj = envelope(st.json);
    if (st.ok && sj.code === 0 && sj.data?.today_checked_in === true) {
      return { accountId, accountName: name, status: 'already' };
    }
    const r = await request(`${base}/v2/billing/meter/daily-checkin`, {
      method: 'POST', headers: commonHeaders(credential, 'billing'), body: '{}',
    });
    const j = envelope(r.json);
    if (!r.ok || j.code !== 0) return { accountId, accountName: name, status: 'failed', message: redact(r.text) };
    return { accountId, accountName: name, status: 'claimed', credit: j.data?.credit || 0, streakDays: j.data?.streak_days || 0 };
  } catch (e) {
    return { accountId, accountName: name, status: 'failed', message: redact(e.message || e) };
  }
}

/** 成长福利兑换：读 streak 找出可领档位，逐个 redeem。 */
export async function claimGrowthRedeem(region, accountId) {
  const credential = await loadCredential(region, accountId);
  if (!credential) return { accountId, status: 'failed', message: 'no credential' };
  const base = baseOf(credential, 'billing');
  const name = credential.nickname;
  try {
    const sr = await request(`${base}/activity/growth/streak`, {
      method: 'POST', headers: commonHeaders(credential, 'billing'), body: '{}',
    });
    const sj = envelope(sr.json);
    const redemption = sj.data?.redemption_status || {};
    // 可领但未领的档位
    const tiers = Object.keys(redemption).filter((k) => {
      const v = redemption[k];
      return v && typeof v === 'object' && v.claimable === true && v.claimed !== true;
    });
    if (!tiers.length) return { accountId, accountName: name, status: 'already' };
    let credit = 0;
    for (const tier of tiers) {
      const { randomUUID } = await import('node:crypto');
      const r = await request(`${base}/activity/growth/redeem`, {
        method: 'POST', headers: commonHeaders(credential, 'billing'),
        body: JSON.stringify({ tier, client_token: randomUUID() }),
      });
      const j = envelope(r.json);
      if (r.ok && j.code === 0) credit += (j.data?.credit_granted || j.data?.credit || 0);
    }
    return { accountId, accountName: name, status: 'claimed', credit };
  } catch (e) {
    return { accountId, accountName: name, status: 'failed', message: redact(e.message || e) };
  }
}

/** 点亮（成长活动）：读 heatmap，今日未活跃则发一条极短 chat 使其活跃。 */
export async function markGrowthActivity(region, accountId, modelId) {
  const credential = await loadCredential(region, accountId);
  if (!credential) return { accountId, status: 'failed', message: 'no credential' };
  const baseB = baseOf(credential, 'billing');
  const baseC = baseOf(credential, 'chat');
  const name = credential.nickname;
  try {
    const hr = await request(`${baseB}/activity/growth/heatmap`, {
      method: 'POST', headers: commonHeaders(credential, 'billing'), body: '{}',
    });
    const hj = envelope(hr.json);
    if (hr.ok && hj.code === 0 && hj.data?.today?.is_active === true) {
      return { accountId, accountName: name, status: 'already' };
    }
    // 发一条最小 chat 点亮今日活跃
    const model = modelId || 'hy4flash-free';
    const r = await request(`${baseC}/v2/chat/completions`, {
      method: 'POST', headers: commonHeaders(credential, 'chat'),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: '你好' }], max_tokens: 1, stream: true }),
    });
    let err = '';
    for (const line of String(r.text || '').split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const p = line.slice(5).trim();
      if (!p || p === '[DONE]') continue;
      try { const j = JSON.parse(p); if (j?.error) err = String(j.error?.message || j.error); } catch {}
    }
    if (!r.ok || err) return { accountId, accountName: name, status: 'failed', message: err ? redact(err) : redact(r.text) };
    return { accountId, accountName: name, status: 'claimed' };
  } catch (e) {
    return { accountId, accountName: name, status: 'failed', message: redact(e.message || e) };
  }
}

/** 批量测试账号（同模型逐个 probe）。onRow 可选回调用于 ndjson，这里直接返回 rows。 */
export async function testAccounts(region, modelId, accountIds) {
  const rows = [];
  for (const id of accountIds) {
    const r = await probeModel(region, modelId, id);
    rows.push({
      accountId: id,
      outcome: r.ok ? 'ok' : 'unavailable',
      message: r.ok ? (r.message || 'ok') : (r.message || 'probe failed'),
      status: r.ok ? 'ok' : 'failed',
    });
  }
  return rows;
}

/** 福利状态（compensation / gift）与领取。 */
export async function benefitStatus(region, accountId) {
  const credential = await loadCredential(region, accountId);
  if (!credential) return [];
  const base = baseOf(credential, 'billing');
  const out = [];
  for (const [kind, path] of [['compensation', '/billing/meter/compensation-status'], ['gift', '/billing/meter/check-gift-claimed']]) {
    try {
      const r = await request(`${base}${path}`, { method: 'POST', headers: commonHeaders(credential, 'billing'), body: '{}' });
      const j = envelope(r.json);
      if (r.ok && j.code === 0) out.push({ kind, active: true, claimed: j.data?.claimed === true || j.data?.is_claimed === true });
    } catch {}
  }
  return out;
}

export async function claimBenefit(region, accountId, kind) {
  const credential = await loadCredential(region, accountId);
  if (!credential) return { ok: false, error: 'no credential' };
  const base = baseOf(credential, 'billing');
  const path = kind === 'compensation' ? '/billing/meter/claim-compensation' : '/billing/meter/claim-gift';
  const r = await request(`${base}${path}`, { method: 'POST', headers: commonHeaders(credential, 'billing'), body: '{}' });
  const j = envelope(r.json);
  return { ok: r.ok && j.code === 0, error: r.ok ? '' : redact(r.text) };
}
