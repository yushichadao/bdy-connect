import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dshHome } from './config.mjs';

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}

function maskAccount(id) {
  if (!id) return '';
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

/**
 * 只读共享原版插件的状态文件。绝不读取/输出 accessToken、refreshToken 等凭据字段。
 */
/** 原始 probe / 签到完成列表（供原版 usage 文档组装，token-free）。 */
export async function readPoolProbes(region = 'cn') {
  const home = dshHome();
  const suffix = region === 'global' ? 'global' : 'cn';
  const pool = await readJson(join(home, `.workbuddy-pool.${suffix}.json`));
  const checkin = await readJson(join(home, `.workbuddy-auto-checkin.${suffix}.json`));
  return {
    probes: pool?.probes && typeof pool.probes === 'object' ? pool.probes : {},
    checkedInIds: Array.isArray(checkin?.regions?.[suffix]?.doneAccountIds) ? checkin.regions[suffix].doneAccountIds : [],
  };
}

export async function readSharedState() {
  const home = dshHome();
  const pool = await readJson(join(home, '.workbuddy-pool.cn.json'));
  const checkin = await readJson(join(home, '.workbuddy-auto-checkin.cn.json'));
  const heartbeat = await readJson(join(home, '.workbuddy-host-heartbeat.json'));
  const device = await readJson(join(home, '.workbuddy-device.json'));

  const probes = pool?.probes && typeof pool.probes === 'object' ? pool.probes : {};
  const accounts = Object.entries(probes).map(([id, p]) => ({
    id,
    masked: maskAccount(id),
    name: typeof p?.accountName === 'string' ? p.accountName : '',
    outcome: typeof p?.outcome === 'string' ? p.outcome : 'unknown',
    message: typeof p?.message === 'string' ? p.message : '',
    modelId: typeof p?.modelId === 'string' ? p.modelId : '',
    atMs: typeof p?.atMs === 'number' ? p.atMs : null,
  }));

  const cnCheckin = checkin?.regions?.cn || null;

  let vaultAccounts = 0;
  try {
    const dir = join(home, 'workbuddy-vault', 'cn');
    const files = await readdir(dir);
    vaultAccounts = files.filter((f) => f.endsWith('.json')).length;
  } catch { /* ignore */ }

  return {
    pluginVersion: heartbeat?.pluginVersion ?? null,
    hostRegisteredAt: heartbeat?.registeredAt ?? null,
    hostPid: heartbeat?.pid ?? null,
    deviceSaltReady: Boolean(device?.salt),
    vaultAccounts,
    accounts,
    checkin: cnCheckin ? {
      day: cnCheckin.day ?? null,
      doneCount: Array.isArray(cnCheckin.doneAccountIds) ? cnCheckin.doneAccountIds.length : 0,
      scopeSize: typeof cnCheckin.scopeSize === 'number' ? cnCheckin.scopeSize : null,
      failures: typeof cnCheckin.failures === 'number' ? cnCheckin.failures : 0,
      lastAttemptAtMs: typeof cnCheckin.lastAttemptAtMs === 'number' ? cnCheckin.lastAttemptAtMs : null,
    } : null,
  };
}
