/**
 * 自建 OpenAI 兼容桥（脱离 DSH）。
 *
 * 直接把 CB 的 /v1/chat/completions 请求转成 WorkBuddy 官方
 * /v2/chat/completions 调用，凭据从 ~/.dsh/workbuddy-vault 读取，
 * 流式响应按 SSE 透传。不依赖 DSH 进程，不改任何原版插件逻辑。
 *
 * 关键：WorkBuddy 上游的 SSE 已经是合规的 OpenAI 分片（name 只在首个
 * tool_call delta 出现）。这里再做一次防御性归一化——每个 tool index
 * 的 function.name 只透传一次，后续 delta 只带 arguments——彻底杜绝
 * 客户端把 name 拼成 BashBash... 的重复工具名问题。
 */
import { readSettings } from './config.mjs';
import { chatStream, listAccounts } from './workbuddy-api.mjs';

const CN_CHAT_BASE = 'https://copilot.tencent.com';

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'access-control-allow-origin': '*',
  });
  res.end(text);
}

function isLoopbackHost(host) {
  if (!host) return true;
  const h = String(host).split(':')[0].replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.startsWith('127.');
}

/** 从配置读取当前出口目标模型（会话入口 picker 选定的那个）。 */
async function targetModel() {
  const settings = await readSettings();
  const cn = settings.config?.regions?.cn || {};
  const wanted = cn.pool?.targetModelId || '';
  const catalog = Array.isArray(cn.lastCatalog) ? cn.lastCatalog : [];
  if (wanted && catalog.some((m) => m && m.id === wanted)) return wanted;
  if (wanted) return wanted;
  return catalog[0]?.id || 'hy4flash-free';
}

/** 把 CB 的 model id 归一：剥掉 custom-local: 前缀（CB 可能已剥，防御性再剥一次）。 */
function normalizeModelId(raw) {
  const s = String(raw || '');
  return s.startsWith('custom-local:') ? s.slice('custom-local:'.length) : s;
}

/** /v1/models：只暴露单一出口 + 目录里的真实模型（供探测/兼容，CB 侧只见 Workbuddy连接器）。 */
export async function models() {
  const settings = await readSettings();
  const cn = settings.config?.regions?.cn || {};
  const catalog = Array.isArray(cn.lastCatalog) ? cn.lastCatalog : [];
  const target = await targetModel();
  const ids = new Set();
  ids.add(target);
  for (const m of catalog) if (m && m.id) ids.add(m.id);
  const data = Array.from(ids).map((id) => ({
    id,
    object: 'model',
    created: 0,
    owned_by: 'workbuddy',
  }));
  return { object: 'list', data };
}

/** 上游 SSE 分片 -> 防御性改写入参，保证 tool_call name 只发一次。 */
function sanitizeSsePayload(payload, namedTools) {
  let j;
  try { j = JSON.parse(payload); } catch { return null; }
  const choices = Array.isArray(j?.choices) ? j.choices : [];
  for (const c of choices) {
    const tcs = Array.isArray(c?.delta?.tool_calls) ? c.delta.tool_calls : [];
    for (const tc of tcs) {
      const idx = tc.index ?? 0;
      const fn = tc.function || {};
      if (fn.name) {
        if (namedTools.has(idx)) delete fn.name;
        else namedTools.add(idx);
      }
      tc.function = fn;
    }
  }
  return j;
}

/**
 * 把上游 SSE 流聚合成一条非流式 chat.completion（WorkBuddy 上游只支持 stream:true，
 * 但 CB 有时发 stream:false，这里在桥内聚合后返回标准非流式结构）。
 */
async function aggregateStream(upstreamRes, id, echoModel) {
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  const toolCalls = new Map();
  let finish = 'stop';
  let usage = null;

  const feed = (payload) => {
    if (!payload || payload === '[DONE]') return;
    let j;
    try { j = JSON.parse(payload); } catch { return; }
    if (j?.usage) usage = j.usage;
    for (const c of Array.isArray(j?.choices) ? j.choices : []) {
      if (c?.finish_reason) finish = c.finish_reason;
      const d = c?.delta || {};
      if (typeof d.content === 'string') content += d.content;
      if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
      for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
        const idx = tc.index ?? 0;
        let rec = toolCalls.get(idx);
        if (!rec) {
          rec = { id: tc.id || `call_${idx}`, type: 'function', function: { name: '', arguments: '' } };
          toolCalls.set(idx, rec);
        }
        if (tc.id) rec.id = tc.id;
        if (tc.function?.name) rec.function.name = tc.function.name;
        if (tc.function?.arguments) rec.function.arguments += tc.function.arguments;
      }
    }
  };

  for await (const raw of upstreamRes.body) {
    buffer += decoder.decode(raw, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      feed(line.slice(5).trim());
    }
  }
  if (buffer.trim().startsWith('data:')) feed(buffer.trim().slice(5).trim());

  const message = { role: 'assistant', content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.size) {
    message.tool_calls = Array.from(toolCalls.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, rec]) => rec);
  }
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: echoModel,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

export async function health() {
  const [settings, accounts] = await Promise.all([readSettings(), listAccounts('cn').catch(() => [])]);
  return {
    ok: true,
    service: 'bdy-connect',
    selfHosted: true,
    configSource: settings.source,
    accounts: accounts.length,
  };
}

/**
 * 解析账号池成员，遵循原版 dsh-connect-workbuddy 的规则：
 * 1) `pool.enabled !== true`：池关闭，请求只走当前登录账号（config.accounts.cn）；
 * 2) `pool.enabled === true` 但 `memberAccountIds` 为空：池覆盖不到任何账号
 *    （原版 schema 原文 "empty means the pool covers nothing"），同样只走当前账号；
 * 3) 显式勾选了成员：按成员顺序换号，不自动把 vault 里的账号拉进池。
 */
function poolAccountIds(cn, config) {
  const pool = cn?.pool || {};
  const active = typeof config?.accounts?.cn === 'string' ? config.accounts.cn : '';
  if (pool.enabled !== true) return active ? [active] : [];
  const members = Array.isArray(pool.memberAccountIds)
    ? pool.memberAccountIds.filter((id) => typeof id === 'string' && id)
    : [];
  return members.length ? members : (active ? [active] : []);
}

/** 处理 POST /v1/chat/completions。body 已由 server 解析。 */
export async function chat(req, res, body) {
  if (!isLoopbackHost(req.headers.host)) {
    return json(res, 403, { error: { message: 'Host must be loopback', type: 'invalid_request_error' } });
  }

  const settings = await readSettings();
  if (settings.source !== 'ok') {
    return json(res, 503, { error: { message: '配置源异常，桥不工作', type: 'server_error' } });
  }
  const cn = settings.config?.regions?.cn || {};
  const memberIds = poolAccountIds(cn, settings.config);

  // 出口模型由连接器配置决定（会话入口 picker），不受 CB 传来的 model 影响。
  // 但回显给 CB 的 model 保持它请求的值，避免客户端困惑。
  const echoModel = normalizeModelId(body?.model) || (await targetModel());
  const upstreamModel = await targetModel();

  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const payload = {
    model: upstreamModel,
    messages,
    max_tokens: body?.max_tokens || body?.max_completion_tokens || undefined,
    temperature: body?.temperature,
    top_p: body?.top_p,
    stop: Array.isArray(body?.stop) ? body.stop : body?.stop ? [body.stop] : undefined,
    tools: Array.isArray(body?.tools) ? body.tools : undefined,
    tool_choice: body?.tool_choice,
    stream: true, // WorkBuddy 上游只支持流式；非流式在桥内聚合
  };
  if (typeof body?.system === 'string') payload.system = body.system;

  const upstream = await chatStream('cn', payload, memberIds);
  if (!upstream || !upstream.ok || !upstream.res) {
    const msg = upstream?.error || `上游返回 ${upstream?.status || '未知状态'}`;
    return json(res, 502, { error: { message: msg, type: 'server_error' } });
  }

  const wantStream = body?.stream === true;
  const id = `chatcmpl-${Date.now().toString(36)}`;
  const created = Math.floor(Date.now() / 1000);

  if (!wantStream) {
    try {
      return json(res, 200, await aggregateStream(upstream.res, id, echoModel));
    } catch (e) {
      return json(res, 502, { error: { message: String(e?.message || e), type: 'server_error' } });
    }
  }

  // SSE 流式透传：逐行解析上游 data: 分片，做防御性归一化后回写。
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'access-control-allow-origin': '*',
  });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const namedTools = new Set();

  // 首帧：role=assistant（与 DSH 桥一致，部分客户端需要）
  send({
    id,
    object: 'chat.completion.chunk',
    created,
    model: echoModel,
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  });

  const decoder = new TextDecoder();
  let buffer = '';
  let finish = 'stop';
  let usage = null;
  try {
    for await (const raw of upstream.res.body) {
      buffer += decoder.decode(raw, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') continue; // 末尾统一发一次 [DONE]
        const j = sanitizeSsePayload(payload, namedTools);
        if (!j) continue;
        // 上游把 usage 混在带 finish_reason 的末帧里。摘出来，下面单独发一帧——
        // 标准 OpenAI 流式要求 usage 是独立帧（choices:[]），很多客户端只认这种格式，
        // 否则界面上"消耗积分/token"一片空白。credit/quota 扩展字段一并保留。
        if (j.usage) { usage = j.usage; delete j.usage; }
        for (const c of Array.isArray(j.choices) ? j.choices : []) {
          if (c?.finish_reason) finish = c.finish_reason;
        }
        j.id = id;
        j.model = echoModel;
        send(j);
      }
    }
  } catch (e) {
    send({ error: { message: String(e?.message || e), type: 'server_error' } });
  }
  send({
    id,
    object: 'chat.completion.chunk',
    created,
    model: echoModel,
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
  });
  // 独立 usage 帧：标准 token 字段 + 上游的 credit/original_credit/quota 扩展。
  // 放在 finish 帧之后、[DONE] 之前，CB 才能解析出这次回复的消耗。
  if (usage) {
    send({
      id,
      object: 'chat.completion.chunk',
      created,
      model: echoModel,
      choices: [],
      usage,
    });
  }
  res.write('data: [DONE]\n\n');
  res.end();
}
