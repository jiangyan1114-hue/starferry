// Model catalog and pricing (USD per 1M tokens).
// Claude prices: Anthropic first-party API list rates as of 2026-11. Re-check https://www.anthropic.com/pricing before relying on them.
// OpenAI and DeepSeek prices are NOT filled in: set them yourself, otherwise cost shows as unknown (token caps still apply).
export const MODELS = [
  // `messages`: how this model is called on DeepSeek's Claude-format API (/anthropic/v1/messages), used by /v1/messages.
  { id: 'deepseek-chat', provider: 'deepseek', label: 'DeepSeek Chat', input: null, output: null, messages: { model: 'deepseek-flash', thinking: false } },
  { id: 'deepseek-reasoner', provider: 'deepseek', label: 'DeepSeek Reasoner（推理）', input: null, output: null, messages: { model: 'deepseek-flash', thinking: true } },
  // Claude models via the OpenAI/Claude-compatible relay at CLAUDE_BASE_URL (falls back to OPENAI_BASE_URL / OPENAI_API_KEY).
  { id: 'claude-fable-5-2', provider: 'claude', label: 'Claude Fable 5.2', input: 8, output: 40 },
  { id: 'claude-fable-5-1', provider: 'claude', label: 'Claude Fable 5.1', input: 10, output: 50 },
  { id: 'claude-fable-5', provider: 'claude', label: 'Claude Fable 5', input: 10, output: 50 },
  { id: 'claude-opus-5-5', provider: 'claude', label: 'Claude Opus 5.5', input: 4, output: 20 },
  { id: 'claude-opus-5', provider: 'claude', label: 'Claude Opus 5', input: 5, output: 25 },
  { id: 'claude-opus-4-8', provider: 'claude', label: 'Claude Opus 4.8', input: 5, output: 25 },
  { id: 'claude-opus-4-7', provider: 'claude', label: 'Claude Opus 4.7', input: 5, output: 25 },
  { id: 'claude-opus-4-6', provider: 'claude', label: 'Claude Opus 4.6', input: 5, output: 25 },
  { id: 'claude-opus-4-5-20251101', provider: 'claude', label: 'Claude Opus 4.5', input: 5, output: 25 },
  { id: 'claude-sonnet-5-5', provider: 'claude', label: 'Claude Sonnet 5.5', input: 2, output: 10 },
  { id: 'claude-sonnet-5', provider: 'claude', label: 'Claude Sonnet 5', input: 2, output: 10 },
  { id: 'claude-sonnet-4-6', provider: 'claude', label: 'Claude Sonnet 4.6', input: 3, output: 15 },
  { id: 'claude-sonnet-4-5-20250929', provider: 'claude', label: 'Claude Sonnet 4.5', input: 3, output: 15 },
  { id: 'claude-haiku-5-5', provider: 'claude', label: 'Claude Haiku 5.5', input: 0.1, output: 0.5 },
  { id: 'claude-haiku-4-5-20251001', provider: 'claude', label: 'Claude Haiku 4.5', input: 1, output: 5 },
  { id: 'gpt-5', provider: 'openai', label: 'GPT-5', input: null, output: null },
  { id: 'gpt-5-mini', provider: 'openai', label: 'GPT-5 mini', input: null, output: null },
];

export const PROVIDER_LABEL = { claude: 'Claude', anthropic: 'Claude', openai: 'OpenAI', deepseek: 'DeepSeek' };

// OpenAI-compatible upstreams: base URL + the secret holding its key.
export const COMPAT = {
  openai: { base: (env) => env.OPENAI_BASE_URL || 'https://api.openai.com/v1', key: (env) => env.OPENAI_API_KEY },
  claude: { base: (env) => env.CLAUDE_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1', key: (env) => env.CLAUDE_API_KEY || env.OPENAI_API_KEY },
  deepseek: { base: (env) => env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com', key: (env) => env.DEEPSEEK_API_KEY },
};

// Relay-branded model names. Callers only see `id`; requests go to `target` (a real upstream model above).
// input/output here are the prices YOU charge (USD per 1M tokens) and drive the usage page and daily $ caps.
// Add a line to offer another model under your own name, e.g. { id: 'relay-pro', label: 'Relay Pro', target: 'claude-opus-5-5', ... }.
export const ALIASES = [
  // Default selling price = DeepSeek's peak list price for deepseek-flash (2026-11: $0.30 in / $1.20 out per 1M).
  { id: 'relay-chat', label: 'Relay Chat', description: '快速回答，适合日常编码', target: 'deepseek-chat', input: 0.3, output: 1.2 },
  { id: 'relay-reasoner', label: 'Relay Reasoner（推理）', description: '先思考再回答，适合复杂问题', target: 'deepseek-reasoner', input: 0.3, output: 1.2 },
  // Claude models under their real names, sold at Anthropic's first-party list prices (2026-11).
  ...MODELS.filter((m) => m.provider === 'claude').map((m) => ({ id: m.id, label: m.label, description: 'Anthropic Claude', target: m.id, input: m.input, output: m.output })),
];
const ALIAS_BY_ID = new Map(ALIASES.map((a) => [a.id, a]));

// Real upstream model names are hidden from callers unless EXPOSE_UPSTREAM_MODELS = "1".
export const exposeUpstream = (env) => env.EXPOSE_UPSTREAM_MODELS === '1';

// Maps a requested model name to { pub, model }: pub is the relay name shown to callers (null when the caller
// used a real upstream name), model is the upstream model to call.
// Unknown names (gpt-5.x from Codex defaults, claude-* from other tools, ...) go to the default relay model
// (DEFAULT_MODEL, else the first alias), so clients work whatever model they ask for.
// STRICT_MODELS = "1" turns that off and unknown names return null (-> 404).
export function resolveRequested(id, env) {
  id = String(id || '').replace(/\[\d+[km]\]$/i, ''); // Claude Code's context-window hint, e.g. "relay-chat[1m]"
  const alias = ALIAS_BY_ID.get(id);
  if (alias) return { pub: alias.id, model: resolveModel(alias.target), mapped: false };
  if (exposeUpstream(env) && (BY_ID.has(id) || /^(claude|deepseek|gpt|o\d)/.test(id))) {
    const model = resolveModel(id);
    if (providerConfigured(env, model.provider)) return { pub: null, model, mapped: false };
  }
  if (env.STRICT_MODELS === '1') return null;
  const fallback = ALIAS_BY_ID.get(env.DEFAULT_MODEL) || ALIASES[0];
  return { pub: fallback.id, model: resolveModel(fallback.target), mapped: true };
}

// What callers can see: relay aliases, plus upstream models when exposed.
export function publicCatalog(env) {
  const list = ALIASES.map((a) => {
    const t = resolveModel(a.target);
    return { id: a.id, label: a.label, description: a.description, provider: 'relay', input: a.input, output: a.output, enabled: providerConfigured(env, t.provider) };
  });
  if (exposeUpstream(env)) {
    for (const m of MODELS) list.push({ id: m.id, label: m.label, provider: m.provider, input: m.input, output: m.output, enabled: providerConfigured(env, m.provider) });
  }
  return list;
}

const BY_ID = new Map(MODELS.map((m) => [m.id, m]));

// claude-* -> Anthropic, deepseek-* -> DeepSeek, anything else -> OpenAI (new models work without a code change).
export function resolveModel(id) {
  const known = BY_ID.get(id);
  if (known) return known;
  const provider = /^claude-/.test(id) ? 'anthropic' : /^deepseek-/.test(id) ? 'deepseek' : 'openai';
  return { id, provider, label: id, input: null, output: null };
}

export function providerConfigured(env, provider) {
  if (provider === 'anthropic') return !!env.ANTHROPIC_API_KEY;
  return !!(COMPAT[provider] && COMPAT[provider].key(env));
}

// Cost in micro-dollars (integer), or null when the model has no price configured.
export function costMicros(model, promptTokens, completionTokens) {
  const m = ALIAS_BY_ID.get(model) || resolveModel(model);
  if (m.input == null || m.output == null) return null;
  return Math.round(promptTokens * m.input + completionTokens * m.output); // (tokens / 1e6 * $) * 1e6
}

// What a call is charged: its price, or the first relay model's price when the model has none (never free).
export function chargeMicros(model, promptTokens, completionTokens) {
  const c = costMicros(model, promptTokens, completionTokens);
  if (c != null) return c;
  const d = ALIASES[0];
  return Math.round(promptTokens * d.input + completionTokens * d.output);
}
