// OpenAI Responses API (/v1/responses) on top of the chat-completions gateway, so Codex
// ("Sign in with API key" + openai_base_url) can use the relay. Requests are translated to chat format,
// sent through chatCompletion (same limits, usage records and relay model names), and the chat stream is
// translated back into the Responses event stream that Codex parses.
import { chatCompletion, oaiError } from './gateway.js';

const enc = new TextEncoder();
const rid = (p) => p + '_' + crypto.randomUUID().replace(/-/g, '');
const REASONING_PREFIX = 'relay1:'; // our "encrypted_content": base64 of the reasoning text, echoed back by Codex

function b64encode(text) {
  const bytes = enc.encode(text);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64decode(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (typeof c === 'string' ? c : c.text ?? '')).filter(Boolean).join('\n');
}

function toChatContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const c of content) {
    if (c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') parts.push({ type: 'text', text: c.text ?? '' });
    else if (c.type === 'input_image' && c.image_url) parts.push({ type: 'image_url', image_url: { url: c.image_url } });
  }
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => p.text).join('\n');
  return parts;
}

function toolOutputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) return contentToText(output);
  if (output && typeof output === 'object') return output.content != null ? toolOutputText(output.content) : JSON.stringify(output);
  return String(output ?? '');
}

// ---------- Responses request -> chat request ----------
export function toChatRequest(body) {
  const messages = [];
  const customTools = new Set();
  if (body.instructions) messages.push({ role: 'system', content: String(body.instructions) });

  let pendingReasoning = null; // reasoning text to attach to the next assistant turn
  const lastAssistant = () => {
    const m = messages[messages.length - 1];
    if (m && m.role === 'assistant') return m;
    const fresh = { role: 'assistant', content: null };
    if (pendingReasoning) { fresh.reasoning_content = pendingReasoning; pendingReasoning = null; }
    messages.push(fresh);
    return fresh;
  };

  const input = typeof body.input === 'string' ? [{ type: 'message', role: 'user', content: body.input }] : Array.isArray(body.input) ? body.input : [];
  for (const item of input) {
    const type = item.type || (item.role ? 'message' : '');
    if (type === 'message') {
      const role = item.role === 'developer' ? 'system' : item.role;
      if (role === 'assistant') {
        const a = lastAssistant();
        const text = contentToText(item.content);
        a.content = a.content ? a.content + text : text;
      } else if (role === 'user' || role === 'system') {
        messages.push({ role, content: toChatContent(item.content) });
      }
    } else if (type === 'reasoning') {
      const enc64 = item.encrypted_content;
      if (typeof enc64 === 'string' && enc64.startsWith(REASONING_PREFIX)) {
        try { pendingReasoning = b64decode(enc64.slice(REASONING_PREFIX.length)); } catch {}
      }
    } else if (type === 'function_call' || type === 'custom_tool_call') {
      const a = lastAssistant();
      a.tool_calls = a.tool_calls || [];
      a.tool_calls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: type === 'custom_tool_call' ? JSON.stringify({ input: item.input ?? '' }) : String(item.arguments ?? '{}') },
      });
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: toolOutputText(item.output) });
    }
    // local_shell_call, web_search_call, image_generation_call, compaction, ... have no chat equivalent: skipped.
  }

  const tools = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (t.type === 'function') {
      tools.push({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } } });
    } else if (t.type === 'custom') {
      // Freeform tools (e.g. apply_patch) become a function with one string argument.
      customTools.add(t.name);
      const fmt = t.format && t.format.definition ? `\n\nThe input must follow this ${t.format.syntax || ''} grammar:\n${t.format.definition}` : '';
      tools.push({
        type: 'function',
        function: {
          name: t.name,
          description: (t.description || '') + fmt,
          parameters: { type: 'object', properties: { input: { type: 'string', description: 'The raw tool input.' } }, required: ['input'] },
        },
      });
    }
    // Built-in hosted tools (web_search, local_shell, image_generation, ...) are not available upstream.
  }

  const chat = { model: body.model, messages, stream: true, stream_options: { include_usage: true } };
  if (tools.length) {
    chat.tools = tools;
    if (body.parallel_tool_calls != null) chat.parallel_tool_calls = !!body.parallel_tool_calls;
    const tc = body.tool_choice;
    if (tc === 'auto' || tc === 'none' || tc === 'required') chat.tool_choice = tc;
    else if (tc && tc.type === 'function' && tc.name) chat.tool_choice = { type: 'function', function: { name: tc.name } };
  }
  if (body.max_output_tokens) chat.max_tokens = body.max_output_tokens;
  if (body.temperature != null) chat.temperature = body.temperature;
  if (body.top_p != null) chat.top_p = body.top_p;
  return { chat, customTools };
}

// ---------- chat stream -> Responses events ----------
async function* chatEvents(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try { yield JSON.parse(data); } catch {}
    }
  }
}

function usageOf(u) {
  if (!u) return null;
  const input = u.prompt_tokens || 0;
  const output = u.completion_tokens || 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: u.completion_tokens_details?.reasoning_tokens ?? 0 },
    total_tokens: u.total_tokens ?? input + output,
  };
}

// Drives the translation; emit(type, payload) receives each Responses event. Returns the final response object.
async function translate(chatRes, ctx, emit) {
  const created_at = Math.floor(Date.now() / 1000);
  const response = { id: rid('resp'), object: 'response', created_at, status: 'in_progress', model: ctx.model, output: [], usage: null };
  const snapshot = () => ({ ...response, output: response.output.slice() });
  emit('response.created', { response: snapshot() });
  emit('response.in_progress', { response: snapshot() });

  let reasoning = null; // { item, index, text }
  let message = null;   // { item, index, text }
  const calls = new Map(); // chat tool_call index -> { index, item, args, name, callId }
  let finish = null;
  let usage = null;
  let error = null;

  const closeReasoning = () => {
    if (!reasoning) return;
    const { item, index, text } = reasoning;
    emit('response.reasoning_summary_text.done', { item_id: item.id, output_index: index, summary_index: 0, text });
    emit('response.reasoning_summary_part.done', { item_id: item.id, output_index: index, summary_index: 0, part: { type: 'summary_text', text } });
    item.summary = [{ type: 'summary_text', text }];
    item.encrypted_content = REASONING_PREFIX + b64encode(text);
    emit('response.output_item.done', { output_index: index, item });
    reasoning = null;
  };
  const closeMessage = () => {
    if (!message) return;
    const { item, index, text } = message;
    const part = { type: 'output_text', text, annotations: [] };
    emit('response.output_text.done', { item_id: item.id, output_index: index, content_index: 0, text });
    emit('response.content_part.done', { item_id: item.id, output_index: index, content_index: 0, part });
    item.status = 'completed';
    item.content = [part];
    emit('response.output_item.done', { output_index: index, item });
    message = null;
  };
  const addItem = (item) => {
    const index = response.output.length;
    response.output.push(item);
    emit('response.output_item.added', { output_index: index, item: { ...item } });
    return index;
  };

  for await (const chunk of chatEvents(chatRes)) {
    if (chunk.error) { error = chunk.error.message || 'upstream error'; break; }
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices && chunk.choices[0];
    if (!choice) continue;
    const d = choice.delta || {};

    if (d.reasoning_content) {
      if (!reasoning) {
        const item = { type: 'reasoning', id: rid('rs'), summary: [] };
        reasoning = { item, index: addItem(item), text: '' };
        emit('response.reasoning_summary_part.added', { item_id: item.id, output_index: reasoning.index, summary_index: 0, part: { type: 'summary_text', text: '' } });
      }
      reasoning.text += d.reasoning_content;
      emit('response.reasoning_summary_text.delta', { item_id: reasoning.item.id, output_index: reasoning.index, summary_index: 0, delta: d.reasoning_content });
    }

    if (d.content) {
      closeReasoning();
      if (!message) {
        const item = { type: 'message', id: rid('msg'), status: 'in_progress', role: 'assistant', content: [] };
        message = { item, index: addItem(item), text: '' };
        emit('response.content_part.added', { item_id: item.id, output_index: message.index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      }
      message.text += d.content;
      emit('response.output_text.delta', { item_id: message.item.id, output_index: message.index, content_index: 0, delta: d.content });
    }

    if (Array.isArray(d.tool_calls)) {
      closeReasoning();
      closeMessage();
      for (const tc of d.tool_calls) {
        const key = tc.index ?? 0;
        let call = calls.get(key);
        if (!call) {
          call = { callId: tc.id || rid('call'), name: tc.function?.name || '', args: '', item: null, index: -1 };
          calls.set(key, call);
        }
        if (tc.id) call.callId = tc.id;
        if (tc.function?.name && !call.name) call.name = tc.function.name;
        if (!call.item && call.name) {
          const custom = ctx.customTools.has(call.name);
          call.item = custom
            ? { type: 'custom_tool_call', id: rid('ctc'), status: 'in_progress', call_id: call.callId, name: call.name, input: '' }
            : { type: 'function_call', id: rid('fc'), status: 'in_progress', call_id: call.callId, name: call.name, arguments: '' };
          call.index = addItem(call.item);
        }
        if (tc.function?.arguments) {
          call.args += tc.function.arguments;
          if (call.item && call.item.type === 'function_call') {
            emit('response.function_call_arguments.delta', { item_id: call.item.id, output_index: call.index, delta: tc.function.arguments });
          }
        }
      }
    }

    if (choice.finish_reason) finish = choice.finish_reason;
  }

  closeReasoning();
  closeMessage();
  for (const call of calls.values()) {
    if (!call.item) continue; // a tool call that never got a name is dropped
    call.item.status = 'completed';
    if (call.item.type === 'custom_tool_call') {
      let input = call.args;
      try { const j = JSON.parse(call.args); if (j && typeof j.input === 'string') input = j.input; } catch {}
      call.item.input = input;
      emit('response.custom_tool_call_input.done', { item_id: call.item.id, output_index: call.index, input });
    } else {
      call.item.arguments = call.args || '{}';
      emit('response.function_call_arguments.done', { item_id: call.item.id, output_index: call.index, arguments: call.item.arguments });
    }
    emit('response.output_item.done', { output_index: call.index, item: call.item });
  }

  response.usage = usageOf(usage);
  if (error) {
    response.status = 'failed';
    response.error = { code: 'server_error', message: error };
    emit('response.failed', { response: snapshot() });
  } else if (finish === 'length' || finish === 'content_filter') {
    response.status = 'incomplete';
    response.incomplete_details = { reason: finish === 'length' ? 'max_output_tokens' : 'content_filter' };
    emit('response.incomplete', { response: snapshot() });
  } else {
    response.status = 'completed';
    emit('response.completed', { response: snapshot() });
  }
  return response;
}

// Entry point. ctx: same as chatCompletion ({ env, db, waitUntil, userId, keyId, source }).
export async function createResponse(ctx, body) {
  if (!body || typeof body.model !== 'string' || !body.model) return oaiError(400, '缺少 model 参数');
  if (body.previous_response_id) {
    return oaiError(400, '中转站不保存历史响应，请不要使用 previous_response_id（Codex 默认就不用）', 'invalid_request_error', 'previous_response_not_supported');
  }
  const { chat, customTools } = toChatRequest(body);
  if (!chat.messages.some((m) => m.role === 'user')) return oaiError(400, 'input 里没有用户消息');

  const chatRes = await chatCompletion(ctx, chat);
  const ct = chatRes.headers.get('content-type') || '';
  if (!chatRes.ok || !ct.includes('text/event-stream')) return chatRes; // limit / auth / upstream errors pass straight through

  const tctx = { model: body.model, customTools };
  if (body.stream === false) {
    const response = await translate(chatRes, tctx, () => {});
    return new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }

  let seq = 0;
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (type, payload) => {
        controller.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...payload })}\n\n`));
      };
      try {
        await translate(chatRes, tctx, emit);
      } catch (e) {
        emit('response.failed', { response: { id: rid('resp'), object: 'response', status: 'failed', error: { code: 'server_error', message: (e && e.message) || 'stream error' } } });
      }
      controller.close();
    },
    cancel() {
      chatRes.body?.cancel().catch(() => {});
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
}
