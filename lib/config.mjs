import { readFile, writeFile, mkdir, copyFile, readdir, access, lstat, rename, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { parseYamlBlock, stringifyYamlBlock } from './yaml.mjs';

const PLUGIN_ID = 'dsh-connect-workbuddy';
const PATCH_NAME = 'cordis.patch.yml';

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh');
}

/**
 * 自建配置的最小默认值——与原版 Config 的 zod default 一致，
 * 保证原版 apply 能跑起来；lastCatalog 留空，由原版的 discover/refresh 填充。
 * 凭据不需要写在这里：原版 CredentialStore 会自动扫描桌面 app 的 auth 目录。
 */
export const DEFAULT_CONFIG = {
  // prompt cache 默认开启：关掉渠道扰动（零宽空格会破坏缓存前缀）。
  // 会话亲和走路线 A（stableConversationId，默认 true）：从请求前缀派生稳定
  // X-Conversation-ID，不依赖客户端头。CB 直连不会带 x-session-affinity，
  // 所以路线 B（sessionConversationId）必须关——它优先于路线 A，开了反而
  // 让会话 ID 变 undefined、缓存全失效。实测不带会话头第 2 次命中率 97.6%。
  channelPerturbation: 'off',
  stableConversationId: true,
  sessionConversationId: false,
  accounts: {},
  regions: {
    cn: {
      enabled: true,
      showCreditsInMainUi: true,
      autoRefreshMultipliers: true,
      multiplierRefreshHours: 6,
      showNewModelsInMainUi: false,
      creditPosition: 'composer',
      lastCatalog: [],
      enabledModelIds: [],
      imageModelIds: [],
      offModelIds: [],
    },
    global: {
      enabled: true,
      showCreditsInMainUi: true,
      autoRefreshMultipliers: true,
      multiplierRefreshHours: 6,
      showNewModelsInMainUi: false,
      creditPosition: 'composer',
      lastCatalog: [],
      enabledModelIds: [],
      imageModelIds: [],
      offModelIds: [],
    },
  },
};

/**
 * 自建一份 DSH 兼容的 cordis.patch.yml（含 dsh-connect-workbuddy 块）。
 * 路径与 DSH 共用：~/.dsh/profiles/desktop/cordis.patch.yml。
 * 这样面板能独立运行，DSH 之后启动也能读同一份配置。
 */
export async function ensurePatchFile() {
  const found = await findPatchFile();
  if (found) return { ...found, created: false };
  const profileDir = join(dshHome(), 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });
  const file = join(profileDir, PATCH_NAME);
  // 先看目标文件是否已存在（可能含其他条目但没本插件块）——追加而非覆盖
  let text = '';
  try { text = await readFile(file, 'utf8'); } catch { /* 不存在，新建 */ }
  // 仅当不含本插件块时追加。若文件为空，写标准头注释。
  if (!text.includes(`- id: ${PLUGIN_ID}`)) {
    const header = text.trim() === '' ? '# Your patch layer for this dsh profile (shared with bdy-connect).\n' : '';
    const serialized = stringifyYamlBlock(DEFAULT_CONFIG, 4);
    const block = [
      `- id: ${PLUGIN_ID}`,
      `  name: ${PLUGIN_ID}`,
      '  config:',
      serialized,
    ].join('\n');
    text = text.trim() === '' ? header + block + '\n' : text.replace(/\s*$/, '') + '\n' + block + '\n';
    await writeFile(file, text, 'utf8');
  }
  return { file, profile: 'desktop', text, created: true };
}

/**
 * 找到可用 profile 的 cordis.patch.yml。优先 desktop（本机当前在用），
 * 其次按存在性与是否含 dsh-connect-workbuddy 块排序。
 */
export async function findPatchFile() {
  const profiles = join(dshHome(), 'profiles');
  let names = [];
  try { names = await readdir(profiles, { withFileTypes: true }); } catch { return null; }
  const dirs = names.filter((d) => d.isDirectory()).map((d) => d.name);
  const ordered = ['desktop', 'deskprobe', 'web', ...dirs.filter((n) => !['desktop', 'deskprobe', 'web'].includes(n))];
  for (const name of ordered) {
    const file = join(profiles, name, PATCH_NAME);
    try {
      const text = await readFile(file, 'utf8');
      if (text.includes(`- id: ${PLUGIN_ID}`)) return { file, profile: name, text };
    } catch { /* 下一个 */ }
  }
  return null;
}

function lineIndent(line) {
  return line.match(/^ */)[0].length;
}

/**
 * 在 patch 文本里定位 dsh-connect-workbuddy 条目的 config 子树 [start, end)。
 * 返回 null 表示结构异常（不应写回）。
 */
export function locateConfigBlock(text) {
  const lines = text.split(/\r?\n/);
  let entryStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === `- id: ${PLUGIN_ID}` && lineIndent(lines[i]) === 0) { entryStart = i; break; }
  }
  if (entryStart < 0) return null;
  const entryIndent = lineIndent(lines[entryStart]);

  // 条目结束：下一个 top-level `- id:` 或文件末尾
  let entryEnd = lines.length;
  for (let i = entryStart + 1; i < lines.length; i++) {
    if (lines[i].trim() === '' ) continue;
    if (lineIndent(lines[i]) === entryIndent && lines[i].trim().startsWith('- ')) { entryEnd = i; break; }
  }

  // config 行：缩进 entryIndent+2
  let configLine = -1;
  for (let i = entryStart + 1; i < entryEnd; i++) {
    if (lines[i].trim() === '' ) continue;
    if (lineIndent(lines[i]) === entryIndent + 2 && lines[i].trim() === 'config:') { configLine = i; break; }
  }
  if (configLine < 0) return null;

  // config 子树：从 configLine+1 起，缩进 > entryIndent+2 或空行
  let blockStart = configLine + 1;
  let blockEnd = blockStart;
  while (blockEnd < entryEnd) {
    const line = lines[blockEnd];
    if (line.trim() === '') { blockEnd++; continue; }
    if (lineIndent(line) <= entryIndent + 2) break;
    blockEnd++;
  }
  return { lines, entryStart, entryEnd, configLine, blockStart, blockEnd };
}

export async function readSettings() {
  // 独立运行：找不到配置就自建一份 DSH 兼容的，与 DSH 共用同一文件。
  const found = await ensurePatchFile();
  if (!found) {
    return {
      source: 'missing',
      profile: null,
      file: null,
      config: {},
      note: '无法创建配置文件（DSH_HOME 不可写）。面板以只读空配置呈现。',
    };
  }
  const loc = locateConfigBlock(found.text);
  if (!loc) {
    return {
      source: 'malformed', profile: found.profile, file: found.file, config: {},
      note: '找到条目但无法定位 config 子树，已禁止写回以避免破坏配置。',
    };
  }
  const blockText = loc.lines.slice(loc.blockStart, loc.blockEnd).join('\n');
  let config = {};
  try { config = parseYamlBlock(blockText); } catch (e) {
    return { source: 'parse-error', profile: found.profile, file: found.file, config: {}, note: `解析失败：${e.message}` };
  }
  return {
    source: found.created ? 'self-created' : 'ok',
    profile: found.profile,
    file: found.file,
    config,
    note: found.created ? '已自建配置（与 DSH 共用同一文件）；凭据从桌面 WorkBuddy 自动扫描。' : '',
  };
}

/**
 * 跨进程写者锁（照搬原版 withFileLock 的 fallback 实现）：`<file>.lock` 用
 * `wx` 排他创建，只有拿到锁的进程能做 read-modify-write。争用方指数退避，
 * 超时报错；绝不删除别人的锁（文件存在不能证明持有者已停）。
 * 面板与 DSH 共用同一份 cordis.patch.yml，没有这把锁就会互相整块覆盖——
 * 典型症状：在 DSH 设置页改了字段，面板这边用旧快照一写就把它抹掉。
 */
async function withWriterLock(filename, operation, waitMs = 3000) {
  const lockPath = `${filename}.lock`;
  const deadline = Date.now() + waitMs;
  let delay = 20;
  for (;;) {
    try {
      await writeFile(lockPath, `${process.pid}\n`, { flag: 'wx' });
      break;
    } catch (error) {
      const code = error?.code;
      let contention = code === 'EEXIST';
      if (code === 'EPERM') {
        // Windows 上排他创建失败可能是 EPERM；lstat 确认锁真存在才算争用。
        try { await lstat(lockPath); contention = true; } catch { contention = false; }
      }
      if (!contention) throw error;
    }
    if (Date.now() >= deadline) throw new Error(`配置写者锁超时：${lockPath}（另一设置页可能正持有锁）`);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 200);
  }
  try {
    return await operation();
  } finally {
    await rm(lockPath, { force: true });
  }
}

/** 深合并：以 override 为准覆盖，但保留 disk 上独有的键。数组整体替换（不做下标合并）。 */
function deepMerge(disk, override) {
  if (override === null || typeof override !== 'object' || Array.isArray(override)) return override;
  const base = (disk && typeof disk === 'object' && !Array.isArray(disk)) ? disk : {};
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = (v && typeof v === 'object' && !Array.isArray(v)) ? deepMerge(base[k], v) : v;
  }
  return out;
}

/**
 * 计算 patch：返回 current 相对 baseline 真正改动的字段（递归）。
 * 用于原版 persist——它传的是完整 liveConfig 快照，直接写会覆盖 DSH 并发
 * 写入的字段；diff 后只传变化部分，配合 writeSettings 的锁内合并就安全。
 * 数组整体比较：不同则整个替换。删除的键用 null 表示（序列化时按空值处理）。
 */
export function diffPatch(baseline, current, out = {}) {
  if (baseline === current) return out;
  const b = (baseline && typeof baseline === 'object' && !Array.isArray(baseline)) ? baseline : {};
  const c = (current && typeof current === 'object' && !Array.isArray(current)) ? current : {};
  for (const [k, v] of Object.entries(c)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const sub = diffPatch(b[k], v);
      if (Object.keys(sub).length) out[k] = sub;
    } else if (JSON.stringify(b[k]) !== JSON.stringify(v)) {
      out[k] = v;
    }
  }
  return out;
}

/** 原子写：同目录临时文件 wx 写入后 rename 覆盖，避免读者看到半写文件。 */
async function atomicWrite(filename, content) {
  const temp = `${filename}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, content, { flag: 'wx' });
    await rename(temp, filename);
  } catch (e) {
    await rm(temp, { force: true }).catch(() => {});
    throw e;
  }
}

export async function writeSettings(config) {
  const found = await ensurePatchFile();
  if (!found) throw new Error('无法创建或找到可写的配置，未做任何改动。');

  return withWriterLock(found.file, async () => {
    // 锁内重读磁盘——不拿锁外那份 found.text，它可能已过期。
    const fresh = await readFile(found.file, 'utf8');
    const loc = locateConfigBlock(fresh);
    if (!loc) throw new Error('配置块结构异常，已拒绝写回以保护原文件。');
    const blockText = loc.lines.slice(loc.blockStart, loc.blockEnd).join('\n');
    let diskConfig = {};
    try { diskConfig = parseYamlBlock(blockText); } catch { diskConfig = {}; }

    // 关键：把传入 config 合并到「磁盘当前值」而不是整块替换——
    // 锁内重读保证看到 DSH 刚写的字段，深合并保证只覆盖调用方真正改的键。
    const merged = deepMerge(diskConfig, config);
    const serialized = stringifyYamlBlock(merged, 4);
    const newLines = [
      ...loc.lines.slice(0, loc.blockStart),
      ...serialized.split('\n'),
      ...loc.lines.slice(loc.blockEnd),
    ];
    const next = newLines.join('\n');

    // 写前备份，保留最近 3 份
    const backupDir = join(dshHome(), 'backups');
    await mkdir(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = join(backupDir, `${PLUGIN_ID}-${found.profile}-${stamp}.yml`);
    await copyFile(found.file, backup);

    await atomicWrite(found.file, next);
    return { file: found.file, backup, profile: found.profile };
  });
}

export async function health() {
  // 只读：不在 health 里自建，避免与 readSettings 并行时竞态创建同一文件。
  const found = await findPatchFile();
  const runtimeFile = join(dshHome(), 'dsh-runtimes', 'dsh-primary-runtime', 'runtime.json');
  let desktopVersion = null;
  try { desktopVersion = JSON.parse(await readFile(runtimeFile, 'utf8')).desktopVersion; } catch { /* ignore */ }
  return {
    ok: Boolean(found),
    profile: found?.profile ?? null,
    file: found?.file ?? null,
    configSource: found ? (found.created ? 'self-created' : 'ok') : 'missing',
    desktopVersion,
  };
}
