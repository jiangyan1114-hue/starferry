// Claude-format API (/v1/messages, /v1/messages/count_tokens) so Claude Code (ANTHROPIC_BASE_URL + key) can use
// the relay. Requests go to DeepSeek's Claude-compatible endpoint (or to Anthropic when a real Claude key and
// model are in play), with the same limits, usage records and relay model names as the other endpoints.
import { resolveRequested, providerConfigured, COMPAT } from './models.js';
import { checkLimits, record, estimateHold } from './gateway.js';

const enc = new TextEncoder();

// Errors in Anthropic's shape, which Claude Code understands.
export function anthropicError(status, message, type = 'invalid_request_error') {
  return new Response(JSON.stringify({ type: 'error', error: { type, message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
const errType = (status) => (status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status === 404 ? 'not_found_error' : status >= 500 ? 'api_error' : 'invalid_request_error');

function upstreamFor(env, model) {
  if (model.provider === 'deepseek' && model.messages) {
    return {
      url: (env.DEEPSEEK_ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic').replace(/\/+$/, '') + '/v1/messages',
      headers: { 'x-api-key': env.DEEPSEEK_API_KEY },
      model: env.DEEPSEEK_MESSAGES_MODEL || model.messages.model,
      thinking: model.messages.thinking,
    };
  }
  if (model.provider === 'claude') {
    // The Claude relay speaks Claude format at <base>/messages (base already ends in /v1).
    const key = COMPAT.claude.key(env);
    return {
      url: COMPAT.claude.base(env).replace(/\/+$/, '') + '/messages',
      headers: { 'x-api-key': key, authorization: 'Bearer ' + key },
      model: model.id,
      thinking: null,
    };
  }
  if (model.provider === 'anthropic') {
    return { url: 'https://api.anthropic.com/v1/messages', headers: { 'x-api-key': env.ANTHROPIC_API_KEY }, model: model.id, thinking: null };
  }
  return null;
}

// Claude Code calls this to size its context; DeepSeek doesn't offer it, so estimate (~3.5 chars per token).
export function countTokens(body) {
  const text = JSON.stringify([body && body.system, body && body.messages, body && body.tools]);
  return new Response(JSON.stringify({ input_tokens: Math.max(1, Math.ceil(text.length / 3.5)) }), {
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

// ctx: { env, db, waitUntil, userId, keyId, source }
export async function createMessage(ctx, body, request) {
  const { env, db, userId, keyId, source } = ctx;
  if (!body || typeof body.model !== 'string' || !Array.isArray(body.messages)) return anthropicError(400, 'model 和 messages 为必填');

  const resolved = resolveRequested(body.model, env);
  if (!resolved) return anthropicError(404, `模型 ${body.model} 不存在`, 'not_found_error');
  const { pub, model } = resolved;
  const up = upstreamFor(env, model);
  if (!up || !providerConfigured(env, model.provider)) return anthropicError(503, '该模型暂不支持 Claude 格式调用', 'api_error');

  const lim = await checkLimits(db, env, userId, keyId, estimateHold(pub || model.id, [body.system, body.messages, body.tools], body.max_tokens));
  if (lim.error) return anthropicError(lim.error.status, lim.error.message, errType(lim.error.status));
  let hold = lim.hold; // settled by the first record only

  const req = { ...body, model: up.model };
  if (!(parseInt(req.max_tokens, 10) > 0) || req.max_tokens > 128000) req.max_tokens = Math.min(parseInt(req.max_tokens, 10) || 16000, 128000); // matches the reserved hold
  // relay-reasoner thinks by default; otherwise whatever the caller asked for is kept.
  if (up.thinking === true && !req.thinking) req.thinking = { type: 'enabled' };
  if (model.provider === 'deepseek' && Array.isArray(req.tools)) req.tools = req.tools.filter((t) => t.type !== 'custom'); // DeepSeek rejects custom tools

  const t0 = Date.now();
  const shown = (served) => pub || served;
  const done = (row) => {
    const served = row.model || up.model;
    const h = hold; hold = 0;
    ctx.waitUntil(record(db, { ts: t0, userId, keyId, source, provider: model.provider, latency: Date.now() - t0, ...row, hold: h, model: pub || served, upstream: served }, env));
  };
  const headers = { 'content-type': 'application/json', 'anthropic-version': request.headers.get('anthropic-version') || '2023-06-01', ...up.headers };
  const beta = request.headers.get('anthropic-beta');
  if (beta && (model.provider === 'anthropic' || model.provider === 'claude')) headers['anthropic-beta'] = beta;

  const ac = new AbortController();
  let res;
  try {
    res = await fetch(up.url, { method: 'POST', headers, body: JSON.stringify(req), signal: ac.signal });
  } catch (e) {
    done({ status: 502, error: e && e.message });
    return anthropicError(502, pub ? '模型服务暂时不可用，请稍后再试' : '上游连接失败', 'api_error');
  }
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = j?.error?.message || JSON.stringify(j).slice(0, 300); } catch { detail = res.statusText; }
    const status = res.status === 401 || res.status === 403 ? 502 : res.status;
    done({ status, error: `上游 ${model.provider} 返回错误（${res.status}）：${detail}` });
    // Request-shape problems are the caller's to fix, so pass those through; hide upstream identity otherwise.
    const msg = status === 400 || status === 422 ? detail : pub ? `模型服务暂时不可用（${status}），请稍后再试` : detail;
    return anthropicError(status, msg, errType(status));
  }

  if (!req.stream) {
    const j = await res.json();
    const u = j.usage || {};
    done({ status: 200, prompt: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), completion: u.output_tokens || 0, model: j.model });
    if (pub) j.model = pub;
    return new Response(JSON.stringify(j), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }

  // Stream: pass events through, reading usage and swapping the model name in message_start.
  let prompt = 0, completion = 0, served = up.model, error = null;
  const stream = new ReadableStream({
    async start(controller) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const emitLine = (line) => {
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          try {
            const ev = JSON.parse(data);
            if (ev.type === 'message_start' && ev.message) {
              served = ev.message.model || served;
              const u = ev.message.usage || {};
              prompt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
              if (pub) { ev.message.model = pub; line = 'data: ' + JSON.stringify(ev); }
            } else if (ev.type === 'message_delta' && ev.usage) {
              if (ev.usage.output_tokens != null) completion = ev.usage.output_tokens;
              if (ev.usage.input_tokens != null) {
                const u = ev.usage;
                prompt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
              }
            } else if (ev.type === 'error') {
              error = ev.error?.message || 'stream error';
              if (pub) { ev.error = { type: 'api_error', message: '模型服务暂时不可用，请稍后再试' }; line = 'data: ' + JSON.stringify(ev); }
            }
          } catch {}
        }
        controller.enqueue(enc.encode(line + '\n'));
      };
      try {
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).replace(/\r$/, '');
            buf = buf.slice(i + 1);
            emitLine(line);
          }
        }
        if (buf) emitLine(buf);
        controller.close();
      } catch (e) {
        error = error || (e && e.message) || 'stream aborted';
        try { controller.close(); } catch {}
      } finally {
        done({ status: error ? 502 : 200, prompt, completion, model: served, error });
      }
    },
    cancel() {
      error = error || 'client disconnected';
      ac.abort();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
}
