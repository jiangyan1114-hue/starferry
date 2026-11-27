// Public OpenAI-compatible API, shared by /v1/* and the root-level aliases (/responses, /chat/completions,
// /models) for clients whose base URL is set without /v1.
import { chatCompletion, oaiError } from './gateway.js';
import { createResponse } from './responses.js';
import { createMessage, countTokens, anthropicError } from './messages.js';
import { publicCatalog } from './models.js';
import codexTemplate from './codex-model-template.js';

// Codex's model catalog entry for each relay model, so Codex's /model picker lists only relay models.
function codexCatalog(list) {
  return list.map((m, i) => ({ ...codexTemplate, slug: m.id, display_name: m.label, description: m.description || null, priority: i }));
}

const MAX_BODY = 8 * 1024 * 1024; // Codex sends whole conversations with tool output

function corsHeaders(request) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    // Browser SDKs send extra headers (x-stainless-*, openai-beta, ...): allow whatever the preflight asks for.
    'access-control-allow-headers': request.headers.get('access-control-request-headers') || 'authorization, content-type, x-api-key',
    'access-control-max-age': '86400',
  };
}

function withHeaders(res, extra) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Key from "Authorization: Bearer sk-relay-..." or "x-api-key" / "api-key".
function readKey(request) {
  const auth = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
  const raw = (m ? m[1] : request.headers.get('x-api-key') || request.headers.get('api-key') || '').trim();
  return /^sk-relay-[a-f0-9]{40}$/.test(raw) ? raw : null;
}

async function authenticate(db, request) {
  const key = readKey(request);
  if (!key) return null;
  return db.prepare('SELECT id, user_id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL').bind(await sha256(key)).first();
}

// "v1/v1/responses" -> "responses", "/chat/completions/" -> "chat/completions"
export function normalizePath(path) {
  let p = String(path || '').replace(/^\/+|\/+$/g, '');
  while (p === 'v1' || p.startsWith('v1/')) p = p.slice(3);
  return p;
}

async function readJson(request) {
  if (parseInt(request.headers.get('content-length') || '0', 10) > MAX_BODY) return { error: oaiError(413, '请求体过大（上限 8MB）') };
  const encoding = (request.headers.get('content-encoding') || '').toLowerCase();
  try {
    if (encoding === 'gzip' || encoding === 'deflate') {
      const text = await new Response(request.body.pipeThrough(new DecompressionStream(encoding))).text();
      return { body: JSON.parse(text) };
    }
    if (encoding && encoding !== 'identity') return { error: oaiError(415, `不支持的请求压缩格式：${encoding}`) };
    return { body: await request.json() };
  } catch {
    return { error: oaiError(400, '请求体不是合法 JSON') };
  }
}

export async function handleV1(context, rawPath) {
  const { request } = context;
  const cors = corsHeaders(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  try {
    return withHeaders(await route(context, normalizePath(rawPath)), cors);
  } catch (e) {
    console.error(e);
    return withHeaders(oaiError(500, '服务器错误，请稍后重试', 'server_error'), cors);
  }
}

async function route({ request, env, waitUntil }, path) {
  const db = env.DB;

  // The model list is public: Codex fetches model_catalog_url without the user's key when it runs behind a
  // local proxy (CC Switch sends a placeholder token), and the list holds nothing secret.
  if (request.method === 'GET' && (path === 'models' || path.startsWith('models/'))) {
    const enabled = publicCatalog(env).filter((m) => m.enabled);
    // Fields for both OpenAI-style (object/owned_by) and Claude-style (type/display_name/created_at) clients.
    const list = enabled.map((m) => ({
      id: m.id, object: 'model', created: 0, owned_by: m.provider === 'relay' ? 'relay' : m.provider,
      type: 'model', display_name: m.label, created_at: '2026-01-01T00:00:00Z',
    }));
    if (path === 'models') {
      // Codex asks with ?client_version=... and reads `models`; other clients read `data`.
      const forCodex = new URL(request.url).searchParams.has('client_version');
      const page = { object: 'list', data: list, has_more: false, first_id: list[0]?.id ?? null, last_id: list[list.length - 1]?.id ?? null };
      return Response.json(forCodex ? { ...page, models: codexCatalog(enabled) } : page);
    }
    const one = list.find((m) => m.id === decodeURIComponent(path.slice(7)));
    return one ? Response.json(one) : oaiError(404, '模型不存在', 'invalid_request_error', 'model_not_found');
  }

  const claudeFormat = path === 'messages' || path === 'messages/count_tokens';
  const key = await authenticate(db, request);
  if (!key) {
    const msg = '无效的 API Key（请使用中转站控制台创建的 sk-relay-... Key）';
    return claudeFormat ? anthropicError(401, msg, 'authentication_error') : oaiError(401, msg, 'invalid_request_error', 'invalid_api_key');
  }
  waitUntil(db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(Date.now(), key.id).run());
  const ctx = { env, db, waitUntil, userId: key.user_id, keyId: key.id, source: 'api' };

  // Claude format (Claude Code: ANTHROPIC_BASE_URL=https://<site>, key in x-api-key or Authorization).
  if (request.method === 'POST' && claudeFormat) {
    const { body, error } = await readJson(request);
    if (error) return anthropicError(400, '请求体不是合法 JSON');
    return path === 'messages' ? createMessage(ctx, body, request) : countTokens(body);
  }

  if (request.method === 'POST' && (path === 'chat/completions' || path === 'responses')) {
    const { body, error } = await readJson(request);
    if (error) return error;
    return path === 'responses' ? createResponse(ctx, body) : chatCompletion(ctx, body);
  }

  const known = { embeddings: 'Embeddings', 'audio/speech': '语音合成', 'audio/transcriptions': '语音识别', 'images/generations': '图片生成', completions: '旧版 Completions' };
  if (known[path]) return oaiError(404, `中转站暂不支持 ${known[path]} 接口`, 'invalid_request_error', 'not_supported');
  return oaiError(404, `未知接口：${request.method} /v1/${path}`, 'invalid_request_error', 'not_found');
}
