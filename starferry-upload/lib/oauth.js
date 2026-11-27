// Third-party sign-in (OAuth 2.0 authorization-code flow): Google, Microsoft, GitHub, Gitee, Discord, LINUX DO, Hugging Face, Slack.
// Each provider is enabled when its <PREFIX>_CLIENT_ID and <PREFIX>_CLIENT_SECRET secrets are set; its callback
// URL (to register on the provider's side) is <site>/api/oauth/<provider>/callback.
export const STATE_COOKIE = 'relay_oauth_state';
const UA = 'relay-station-oauth'; // GitHub and Gitee reject API calls without a User-Agent

function b64urlJson(part) {
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((part.length + 3) % 4);
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function getJson(url, headers) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': UA, ...headers } });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

async function postForm(url, form, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': UA, ...headers },
    body: new URLSearchParams(form),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(`token ${res.status}: ${data.error_description || data.error || ''}`);
  return data;
}

// Each provider: env prefix, display label, authorize URL + scope, and fetchIdentity(code) ->
// { sub, email (verified, lowercase) | null, login }.
export const PROVIDERS = {
  google: {
    env: 'GOOGLE', label: 'Google',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth', scope: 'openid email profile', extra: { prompt: 'select_account' },
    async identity(cfg, code, redirectUri) {
      const data = await postForm('https://oauth2.googleapis.com/token', { code, client_id: cfg.id, client_secret: cfg.secret, redirect_uri: redirectUri, grant_type: 'authorization_code' });
      if (!data.id_token) throw new Error('no id_token');
      // Straight from Google's token endpoint over TLS with our secret, so the claims can be read without
      // re-checking the signature; issuer / audience / expiry are still checked.
      const c = b64urlJson(data.id_token.split('.')[1] || '');
      if (!['https://accounts.google.com', 'accounts.google.com'].includes(c.iss)) throw new Error('bad issuer');
      if (c.aud !== cfg.id) throw new Error('bad audience');
      if (!c.exp || c.exp * 1000 < Date.now() - 60e3) throw new Error('expired id_token');
      if (!c.sub || !c.email || c.email_verified !== true) throw new Error('email not verified');
      const email = String(c.email).toLowerCase();
      return { sub: String(c.sub), email, login: email.split('@')[0] };
    },
  },
  microsoft: {
    // Microsoft identity platform, "common" endpoint: personal Microsoft accounts plus work/school accounts.
    env: 'MICROSOFT', label: 'Microsoft',
    authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', scope: 'openid email profile', extra: { prompt: 'select_account' },
    async identity(cfg, code, redirectUri) {
      const data = await postForm('https://login.microsoftonline.com/common/oauth2/v2.0/token', { code, client_id: cfg.id, client_secret: cfg.secret, redirect_uri: redirectUri, grant_type: 'authorization_code', scope: 'openid email profile' });
      if (!data.id_token) throw new Error('no id_token');
      // Read straight from Microsoft's token endpoint over TLS with our secret; issuer / audience / expiry checked.
      const c = b64urlJson(data.id_token.split('.')[1] || '');
      if (!c.tid || c.iss !== `https://login.microsoftonline.com/${c.tid}/v2.0`) throw new Error('bad issuer');
      if (c.aud !== cfg.id) throw new Error('bad audience');
      if (!c.exp || c.exp * 1000 < Date.now() - 60e3) throw new Error('expired id_token');
      if (!c.sub) throw new Error('no sub');
      // Only personal Microsoft accounts (fixed consumer tenant) have an email Microsoft itself owns and verified;
      // a work/school tenant can put any address in that claim, so those accounts are created without an email.
      const consumer = c.tid === '9188040d-6c67-4c5b-b112-36a304b66dad';
      const email = consumer && c.email ? String(c.email).toLowerCase() : null;
      const handle = (c.preferred_username || c.email || '').split('@')[0];
      return { sub: `${c.tid}:${c.sub}`, email, login: handle || c.name };
    },
  },
  github: {
    env: 'GITHUB', label: 'GitHub',
    authorize: 'https://github.com/login/oauth/authorize', scope: 'read:user user:email', extra: { allow_signup: 'true' },
    async identity(cfg, code, redirectUri) {
      const t = await postForm('https://github.com/login/oauth/access_token', { code, client_id: cfg.id, client_secret: cfg.secret, redirect_uri: redirectUri });
      if (!t.access_token) throw new Error('no access_token');
      const auth = { authorization: 'Bearer ' + t.access_token };
      const user = await getJson('https://api.github.com/user', auth);
      let email = null;
      try {
        const emails = await getJson('https://api.github.com/user/emails', auth);
        const best = emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified);
        if (best) email = String(best.email).toLowerCase();
      } catch {}
      return { sub: String(user.id), email, login: user.login };
    },
  },
  gitee: {
    env: 'GITEE', label: 'Gitee',
    authorize: 'https://gitee.com/oauth/authorize', scope: 'user_info emails', extra: {},
    async identity(cfg, code, redirectUri) {
      const t = await postForm('https://gitee.com/oauth/token', { grant_type: 'authorization_code', code, client_id: cfg.id, client_secret: cfg.secret, redirect_uri: redirectUri });
      if (!t.access_token) throw new Error('no access_token');
      const q = '?access_token=' + encodeURIComponent(t.access_token);
      const user = await getJson('https://gitee.com/api/v5/user' + q);
      let email = null;
      try {
        // The Gitee app must have both "user_info" and "emails" ticked (the scope asks for both).
        const emails = await getJson('https://gitee.com/api/v5/emails' + q);
        const best = emails.find((e) => e.state === 'confirmed' && (e.scope || []).includes('primary')) || emails.find((e) => e.state === 'confirmed');
        if (best) email = String(best.email).toLowerCase();
      } catch {}
      return { sub: String(user.id), email, login: user.login };
    },
  },
  discord: {
    env: 'DISCORD', label: 'Discord',
    authorize: 'https://discord.com/oauth2/authorize', scope: 'identify email', extra: { prompt: 'none' },
    async identity(cfg, code, redirectUri) {
      const t = await postForm('https://discord.com/api/oauth2/token', { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: cfg.id, client_secret: cfg.secret });
      if (!t.access_token) throw new Error('no access_token');
      const user = await getJson('https://discord.com/api/users/@me', { authorization: 'Bearer ' + t.access_token });
      const email = user.email && user.verified === true ? String(user.email).toLowerCase() : null;
      return { sub: String(user.id), email, login: user.username };
    },
  },
  linuxdo: {
    env: 'LINUXDO', label: 'LINUX DO',
    authorize: 'https://connect.linux.do/oauth2/authorize', scope: '', extra: {},
    async identity(cfg, code, redirectUri) {
      const basic = 'Basic ' + btoa(`${cfg.id}:${cfg.secret}`);
      const t = await postForm('https://connect.linux.do/oauth2/token', { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: cfg.id, client_secret: cfg.secret }, { authorization: basic });
      if (!t.access_token) throw new Error('no access_token');
      const user = await getJson('https://connect.linux.do/api/user', { authorization: 'Bearer ' + t.access_token });
      if (user.active === false || user.silenced === true) throw new Error('linuxdo account inactive or silenced');
      // LINUX DO doesn't vouch for an email here, so these accounts are created without one.
      return { sub: String(user.id), email: null, login: user.username };
    },
  },
  huggingface: {
    env: 'HUGGINGFACE', label: 'Hugging Face',
    authorize: 'https://huggingface.co/oauth/authorize', scope: 'openid profile email', extra: {},
    async identity(cfg, code, redirectUri) {
      const basic = 'Basic ' + btoa(`${cfg.id}:${cfg.secret}`);
      const t = await postForm('https://huggingface.co/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: cfg.id }, { authorization: basic });
      if (!t.access_token) throw new Error('no access_token');
      const u = await getJson('https://huggingface.co/oauth/userinfo', { authorization: 'Bearer ' + t.access_token });
      if (!u.sub) throw new Error('no sub');
      const email = u.email && u.email_verified === true ? String(u.email).toLowerCase() : null;
      return { sub: String(u.sub), email, login: u.preferred_username || u.name };
    },
  },
  slack: {
    // "Sign in with Slack" (OpenID Connect). Slack answers HTTP 200 with { ok: false, error } on failure.
    env: 'SLACK', label: 'Slack',
    authorize: 'https://slack.com/openid/connect/authorize', scope: 'openid email profile', extra: {},
    async identity(cfg, code, redirectUri) {
      const t = await postForm('https://slack.com/api/openid.connect.token', { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: cfg.id, client_secret: cfg.secret });
      if (!t.ok || !t.access_token) throw new Error('slack token: ' + (t.error || 'no access_token'));
      const u = await getJson('https://slack.com/api/openid.connect.userInfo', { authorization: 'Bearer ' + t.access_token });
      if (!u.ok || !u.sub) throw new Error('slack userInfo: ' + (u.error || 'no sub'));
      const team = u['https://slack.com/team_id'] || '';
      const email = u.email && u.email_verified === true ? String(u.email).toLowerCase() : null;
      return { sub: team ? `${team}:${u.sub}` : String(u.sub), email, login: u.name || (email ? email.split('@')[0] : '') };
    },
  },
};

export function providerConfig(env, name) {
  const p = PROVIDERS[name];
  if (!p) return null;
  const id = env[p.env + '_CLIENT_ID'], secret = env[p.env + '_CLIENT_SECRET'];
  return id && secret ? { ...p, name, id, secret } : null;
}

export function enabledProviders(env) {
  const out = {};
  for (const name of Object.keys(PROVIDERS)) out[name] = !!providerConfig(env, name);
  return out;
}

export const redirectUri = (origin, name) => `${origin}/api/oauth/${name}/callback`;

export function authorizeUrl(cfg, origin, state) {
  const q = new URLSearchParams({ client_id: cfg.id, redirect_uri: redirectUri(origin, cfg.name), response_type: 'code', state, ...cfg.extra });
  if (cfg.scope) q.set('scope', cfg.scope);
  return `${cfg.authorize}?${q}`;
}

// A valid, unused username based on `base` (2–32 chars, no spaces/@, not all digits).
export async function pickUsername(db, base) {
  let name0 = String(base || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 24);
  if (name0.length < 2 || /^\d+$/.test(name0)) name0 = 'user' + name0;
  for (let i = 0; i < 20; i++) {
    const name = i === 0 ? name0 : name0 + String(1000 + Math.floor(Math.random() * 9000));
    const taken = await db.prepare('SELECT 1 FROM identifiers WHERE ident = ?').bind(name.toLowerCase()).first();
    if (!taken) return name;
  }
  return 'user' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
}
