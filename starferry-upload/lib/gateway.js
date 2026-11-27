// OpenAI-compatible chat gateway. Routes by model: claude-* -> Anthropic Messages API (translated), else -> OpenAI.
// Records every call in the usage table and enforces per-key / per-user / global limits, because every call
// spends the site owner's upstream credit.
import { resolveRequested, providerConfigured, costMicros, chargeMicros, PROVIDER_LABEL, COMPAT } from './models.js';

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2026-10-21';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const DEFAULT_MAX_TOKENS = 16000;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const enc = new TextEncoder();

export function oaiError(status, message, type = 'invalid_request_error', code = null) {
  return new Response(JSON.stringify({ error: { message, type, code } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const num = (v, d) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : d);

// Start of "today" in UTC+8 (the site's users are mostly in China).
function dayStart(now = Date.now()) {
  const off = 8 * 3600e3;
  return Math.floor((now + off) / 86400e3) * 86400e3 - off;
}

export const keyRpm = (env) => num(env.KEY_RPM, 60);

// Balance + limits for one account (shown on the console's 额度 tab and used by the checks below).
export async function quotaState(db, env, userId) {
  const user = await db.prepare('SELECT balance_micros, unlimited_rpm, is_admin FROM users WHERE id = ?').bind(userId).first();
  const today = await db
    .prepare('SELECT COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens FROM usage WHERE user_id = ? AND ts >= ?')
    .bind(userId, dayStart())
    .first();
  return {
    balance: (user && user.balance_micros) || 0, // micro-dollars
    spentToday: today.cost,
    tokensToday: today.tokens,
    unlimitedRpm: !!(user && user.unlimited_rpm),
    isAdmin: !!(user && user.is_admin),
    keyRpm: keyRpm(env),
  };
}

// Worst-case cost of one call, reserved from the balance before it is sent upstream and settled afterwards, so a
// nearly empty balance (or many calls at once) can never spend more than the account holds.
// Input is estimated generously (~2.5 chars per token); base64 images count as a flat 2000 tokens each.
export function estimateHold(priceModel, body, maxOut) {
  let chars = 0;
  JSON.stringify(body, (k, v) => {
    if (typeof v === 'string') chars += v.length > 20000 && !/\s/.test(v.slice(0, 2000)) ? 5000 : v.length;
    return v;
  });
  const out = Math.max(1, Math.min(parseInt(maxOut, 10) || DEFAULT_MAX_TOKENS, 128000));
  return chargeMicros(priceModel, Math.ceil(chars / 2.5), out);
}

// There is no free daily quota: every call needs enough balance for its worst-case cost (admins are exempt and
// never charged). Returns { error } or { hold } (micro-dollars reserved; pass it to record() to settle).
export async function checkLimits(db, env, userId, keyId, hold = 0) {
  const r = await checkLimitsInner(db, env, userId, keyId);
  if (r) return { error: r };
  const q = await db.prepare('SELECT is_admin FROM users WHERE id = ?').bind(userId).first();
  if (!q || q.is_admin || !(hold > 0)) return { hold: 0 };
  const held = await db
    .prepare('UPDATE users SET balance_micros = balance_micros - ? WHERE id = ? AND is_admin = 0 AND balance_micros >= ? RETURNING balance_micros')
    .bind(hold, userId, hold)
    .first();
  if (!held) {
    return { error: { status: 402, code: 'insufficient_balance', message: `余额不足以支付这次请求的最高可能费用（约 $${(hold / 1e6).toFixed(2)}）。请调小 max_tokens、缩短对话，或到控制台「额度」页充值。(Balance too low for this request's maximum cost; lower max_tokens or top up.)` } };
  }
  return { hold };
}

async function checkLimitsInner(db, env, userId, keyId) {
  const now = Date.now();
  const q = await quotaState(db, env, userId);
  if (keyId && !q.unlimitedRpm && !q.isAdmin) {
    const rpm = q.keyRpm;
    const r = await db.prepare('SELECT COUNT(*) AS n FROM usage WHERE key_id = ? AND ts > ?').bind(keyId, now - 60e3).first();
    if (r.n >= rpm) return { status: 429, message: `该 Key 每分钟最多 ${rpm} 次请求，请稍后再试（兑换码可解除此限制）`, code: 'rate_limit' };
  }
  if (!q.isAdmin && q.balance <= 0) {
    return { status: 402, message: '您的额度已用完，需要充值后才能继续使用：请到控制台「额度」页充值或使用兑换码。(Your balance is used up. Please top up in the console to continue.)', code: 'insufficient_balance' };
  }
  // Optional site-wide safety cap on total spend per day (off unless GLOBAL_DAILY_USD is set).
  const globalUsd = num(env.GLOBAL_DAILY_USD, 0);
  if (globalUsd > 0) {
    const g = await db.prepare('SELECT COALESCE(SUM(cost),0) AS cost FROM usage WHERE ts >= ?').bind(dayStart(now)).first();
    if (g.cost >= globalUsd * 1e6) return { status: 503, message: '中转站今日总额度已用完，请明天再试', code: 'global_quota_exceeded' };
  }
  return null;
}

export async function record(db, row, env = {}) {
  const prompt = row.prompt | 0, completion = row.completion | 0;
  const charge = prompt + completion ? chargeMicros(row.model, prompt, completion) : 0;
  const hold = row.hold > 0 ? row.hold : 0;
  // Settle first (give back the reserve, take the real cost), so a failed usage insert never loses money.
  try {
    if (hold > 0 || charge > 0) {
      await db.prepare('UPDATE users SET balance_micros = MAX(0, balance_micros + ? - ?) WHERE id = ? AND is_admin = 0').bind(hold, charge, row.userId).run();
    }
  } catch (e) {
    console.error('balance settle failed', e);
  }
  try {
    await db
      .prepare('INSERT INTO usage (ts, user_id, key_id, source, model, upstream, provider, prompt_tokens, completion_tokens, cost, status, latency_ms, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(row.ts, row.userId, row.keyId ?? null, row.source, row.model, row.upstream, row.provider, prompt, completion,
        charge, row.status, row.latency, row.error ? String(row.error).slice(0, 300) : null)
      .run();
  } catch (e) {
    console.error('usage record failed', e);
  }
}

// ---------------- OpenAI -> Anthropic request translation ----------------
function toClaudeContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new Error('消息 content 格式不正确');
  return content.map((part) => {
    if (part.type === 'text') return { type: 'text', text: String(part.text ?? '') };
    if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const m = /^data:([^;]+);base64,(.+)$/.exec(url || '');
      if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
      if (/^https?:\/\//.test(url || '')) return { type: 'image', source: { type: 'url', url } };
    }
    throw new Error(`不支持的内容类型：${part.type}`);
  });
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  return '';
}

export function toClaudeRequest(body, model, userId) {
  if (body.tools || body.functions) throw new Error('该模型暂不支持 tools / function calling');
  const system = [];
  const messages = [];
  for (const m of body.messages) {
    if (m.role === 'system' || m.role === 'developer') { system.push(textOf(m.content)); continue; }
    if (m.role !== 'user' && m.role !== 'assistant') throw new Error(`不支持的消息角色：${m.role}`);
    const content = toClaudeContent(m.content ?? '');
    const prev = messages[messages.length - 1];
    if (prev && prev.role === m.role) {
      // Merge consecutive same-role turns.
      const asBlocks = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);
      prev.content = [...asBlocks(prev.content), ...asBlocks(content)];
    } else messages.push({ role: m.role, content });
  }
  if (!messages.length || messages[0].role !== 'user') throw new Error('第一条非 system 消息必须是 user');

  const req = {
    model: model.id,
    max_tokens: Math.max(1, Math.min(parseInt(body.max_completion_tokens ?? body.max_tokens ?? DEFAULT_MAX_TOKENS, 10) || DEFAULT_MAX_TOKENS, 128000)),
    messages,
    metadata: { user_id: 'relay-user-' + userId },
  };
  if (system.length) req.system = system.join('\n\n');
  if (body.stop) req.stop_sequences = (Array.isArray(body.stop) ? body.stop : [body.stop]).slice(0, 8).map(String);
  const effort = body.reasoning_effort === 'minimal' ? 'low' : body.reasoning_effort;
  if (EFFORTS.includes(effort)) req.output_config = { effort };
  // temperature / top_p / top_k are rejected on API version 2026-10-21, so they are dropped.
  if (model.fallbacks) req.fallbacks = 'default';
  if (body.stream) req.stream = true;
  return req;
}

const FINISH = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', refusal: 'content_filter', tool_use: 'tool_calls', pause_turn: 'stop' };

function claudeHeaders(env, model) {
  if (model.provider === 'claude') {
    // Third-party Claude relay: Claude format only, classic API version.
    const key = COMPAT.claude.key(env);
    return { 'content-type': 'application/json', 'x-api-key': key, authorization: 'Bearer ' + key, 'anthropic-version': '2023-06-01' };
  }
  const h = { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': ANTHROPIC_VERSION };
  if (model.fallbacks) h['anthropic-beta'] = FALLBACK_BETA;
  return h;
}

async function upstreamError(res, provider) {
  let msg = '';
  try {
    const j = await res.json();
    msg = j?.error?.message || JSON.stringify(j).slice(0, 300);
  } catch {
    msg = res.statusText;
  }
  const status = res.status === 401 || res.status === 403 ? 502 : res.status; // never blame the caller for our upstream key
  return { status, message: `上游 ${provider} 返回错误（${res.status}）：${msg}` };
}

// SSE line reader over a fetch body.
async function* sseLines(body) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        yield line;
      }
    }
    if (buf) yield buf;
  } finally {
    reader.releaseLock();
  }
}

const sse = (obj) => enc.encode(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`);
const streamHeaders = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' };

// ---------------- main entry ----------------
// ctx: { env, db, waitUntil, userId, keyId, source }
export async function chatCompletion(ctx, body) {
  const { env, db, userId, keyId, source } = ctx;
  if (!body || typeof body.model !== 'string' || !body.model) return oaiError(400, '缺少 model 参数');
  if (!Array.isArray(body.messages) || !body.messages.length) return oaiError(400, 'messages 不能为空');
  if (body.messages.length > 500) return oaiError(400, 'messages 过多');
  if (body.n && body.n !== 1) return oaiError(400, '只支持 n = 1');

  const resolved = resolveRequested(body.model, env);
  if (!resolved) return oaiError(404, `模型 ${body.model} 不存在`, 'invalid_request_error', 'model_not_found');
  const { pub, model } = resolved;
  if (!providerConfigured(env, model.provider)) {
    return oaiError(503, pub ? '该模型暂不可用' : `${PROVIDER_LABEL[model.provider]} 渠道暂未开通`, 'service_unavailable', 'channel_disabled');
  }
  const lim = await checkLimits(db, env, userId, keyId, estimateHold(pub || model.id, body.messages, body.max_completion_tokens ?? body.max_tokens));
  if (lim.error) return oaiError(lim.error.status, lim.error.message, lim.error.status === 402 ? 'insufficient_quota' : 'rate_limit_error', lim.error.code);

  // For a relay-branded name (pub), callers only ever see that name: model fields, ids and error texts are
  // rewritten, while the usage table keeps the real upstream model for the site owner.
  const t0 = Date.now();
  const base = { ts: t0, userId, keyId, source, provider: model.provider };
  let hold = lim.hold; // settled by the first record only
  const done = (row) => {
    const served = row.model || model.id;
    const h = hold; hold = 0;
    ctx.waitUntil(record(db, { ...base, latency: Date.now() - t0, ...row, hold: h, model: pub || served, upstream: served }, env));
  };
  const view = {
    pub,
    model: (served) => pub || served,
    id: (upstreamId) => (pub || !upstreamId ? 'chatcmpl-' + crypto.randomUUID().replace(/-/g, '') : upstreamId),
    error: (detail, status) => (pub ? `模型服务暂时不可用（${status}），请稍后再试` : detail),
  };
  const upBody = { ...body, model: model.id };

  try {
    return model.provider === 'anthropic' || model.provider === 'claude' ? await viaClaude(ctx, upBody, model, done, view) : await viaCompat(ctx, upBody, model, done, view);
  } catch (e) {
    const message = e && e.message ? e.message : '请求失败';
    const bad = /不支持|不正确|必须|格式/.test(message);
    done({ status: bad ? 400 : 502, error: message });
    return oaiError(bad ? 400 : 502, bad ? message : view.error(message, 502), bad ? 'invalid_request_error' : 'upstream_error');
  }
}

async function viaClaude(ctx, body, model, done, view) {
  const req = toClaudeRequest(body, model, ctx.userId);
  const ac = new AbortController();
  const url = model.provider === 'claude' ? COMPAT.claude.base(ctx.env).replace(/\/+$/, '') + '/messages' : ANTHROPIC_URL;
  const res = await fetch(url, { method: 'POST', headers: claudeHeaders(ctx.env, model), body: JSON.stringify(req), signal: ac.signal });
  if (!res.ok) {
    const err = await upstreamError(res, 'Anthropic');
    done({ status: err.status, error: err.message });
    return oaiError(err.status, view.error(err.message, err.status), 'upstream_error');
  }
  const created = Math.floor(Date.now() / 1000);

  if (!req.stream) {
    const msg = await res.json();
    const u = msg.usage || {};
    const prompt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    const completion = u.output_tokens || 0;
    const text = (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    const servedBy = msg.model || model.id;
    done({ status: 200, prompt, completion, model: servedBy });
    return new Response(JSON.stringify({
      id: view.id(msg.id && 'chatcmpl-' + msg.id),
      object: 'chat.completion',
      created,
      model: view.model(servedBy),
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: FINISH[msg.stop_reason] || 'stop' }],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
    }), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }

  const wantUsage = !!body.stream_options?.include_usage;
  let id = view.id(null);
  let servedBy = model.id;
  let prompt = 0;
  let completion = 0;
  let finish = null;
  let error = null;
  const chunk = (delta, fin = null) => ({ id, object: 'chat.completion.chunk', created, model: view.model(servedBy), choices: [{ index: 0, delta, finish_reason: fin }] });

  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const line of sseLines(res.body)) {
          if (!line.startsWith('data:')) continue;
          let ev;
          try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
          if (ev.type === 'message_start') {
            const m = ev.message || {};
            if (!view.pub && m.id) id = 'chatcmpl-' + m.id;
            servedBy = m.model || servedBy;
            const u = m.usage || {};
            prompt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
            controller.enqueue(sse(chunk({ role: 'assistant', content: '' })));
          } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
            controller.enqueue(sse(chunk({ content: ev.delta.text })));
          } else if (ev.type === 'message_delta') {
            if (ev.delta?.stop_reason) finish = FINISH[ev.delta.stop_reason] || 'stop';
            if (ev.usage?.output_tokens != null) completion = ev.usage.output_tokens;
            if (ev.usage?.input_tokens != null) {
              const u = ev.usage;
              prompt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
            }
          } else if (ev.type === 'error') {
            error = ev.error?.message || 'upstream stream error';
            controller.enqueue(sse({ error: { message: view.error('上游 Anthropic 流式错误：' + error, 502), type: 'upstream_error' } }));
          }
          // thinking / fallback / other block types are not part of the OpenAI format and are skipped.
        }
        if (!error) {
          controller.enqueue(sse(chunk({}, finish || 'stop')));
          if (wantUsage) controller.enqueue(sse({ id, object: 'chat.completion.chunk', created, model: view.model(servedBy), choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } }));
        }
        controller.enqueue(sse('[DONE]'));
        controller.close();
      } catch (e) {
        error = error || (e && e.message) || 'stream aborted';
        try { controller.close(); } catch {}
      } finally {
        done({ status: error ? 502 : 200, prompt, completion, model: servedBy, error });
      }
    },
    cancel() {
      error = error || 'client disconnected';
      ac.abort();
    },
  });
  return new Response(stream, { headers: streamHeaders });
}

// OpenAI-compatible upstreams (OpenAI, DeepSeek): the request is forwarded as-is.
async function viaCompat(ctx, body, model, done, view) {
  const up = COMPAT[model.provider];
  const name = PROVIDER_LABEL[model.provider];
  const base = up.base(ctx.env).replace(/\/+$/, '');
  const wantUsage = !!body.stream_options?.include_usage;
  const req = { ...body };
  delete req.user;
  if (req.stream) req.stream_options = { ...(req.stream_options || {}), include_usage: true };
  const ac = new AbortController();
  const res = await fetch(base + '/chat/completions', {
    signal: ac.signal,
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + up.key(ctx.env) },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const err = await upstreamError(res, name);
    done({ status: err.status, error: err.message });
    return oaiError(err.status, view.error(err.message, err.status), 'upstream_error');
  }

  // Relay-branded names: one id for the whole response, our model name, no upstream fingerprint.
  const relayId = view.pub ? view.id(null) : null;
  const rebrand = (j) => {
    if (!view.pub) return j;
    if ('model' in j) j.model = view.pub;
    if ('id' in j) j.id = relayId;
    delete j.system_fingerprint;
    return j;
  };

  if (!req.stream) {
    const j = await res.json();
    done({ status: 200, prompt: j.usage?.prompt_tokens, completion: j.usage?.completion_tokens, model: j.model || model.id });
    return new Response(JSON.stringify(rebrand(j)), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }

  let prompt = 0, completion = 0, servedBy = model.id, error = null;
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const line of sseLines(res.body)) {
          if (!line.startsWith('data:')) continue;
          let data = line.slice(5).trim();
          if (data !== '[DONE]') {
            try {
              const j = JSON.parse(data);
              if (j.model) servedBy = j.model;
              if (j.usage) { prompt = j.usage.prompt_tokens || 0; completion = j.usage.completion_tokens || 0; }
              // We always ask upstream for usage; hide the usage-only chunk from callers that didn't ask.
              if (!wantUsage && j.usage && Array.isArray(j.choices) && !j.choices.length) continue;
              if (j.error) {
                error = j.error.message || 'upstream error';
                if (view.pub) j.error = { message: view.error(error, 502), type: 'upstream_error' };
              }
              if (view.pub) data = JSON.stringify(rebrand(j));
            } catch {}
          }
          controller.enqueue(enc.encode(`data: ${data}\n\n`));
        }
        controller.close();
      } catch (e) {
        error = error || (e && e.message) || 'stream aborted';
        try { controller.close(); } catch {}
      } finally {
        done({ status: error ? 502 : 200, prompt, completion, model: servedBy, error });
      }
    },
    cancel() {
      error = error || 'client disconnected';
      ac.abort();
    },
  });
  return new Response(stream, { headers: streamHeaders });
}
