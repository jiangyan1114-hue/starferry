// Account API for 星渡 (StarFerry), running as a Cloudflare Pages Function backed by D1 (binding: DB).
// Sign-up and password reset are verified by email codes only.
import { emailConfigured, sendEmailCode } from '../../lib/senders.js';
import { providerConfig, enabledProviders, authorizeUrl, redirectUri, pickUsername, STATE_COOKIE } from '../../lib/oauth.js';
import { chatCompletion, quotaState } from '../../lib/gateway.js';
import { publicCatalog } from '../../lib/models.js';
import { b64url, verifyRegistration, verifyAssertion } from '../../lib/passkey.js';

const MAX_KEYS_PER_USER = 20;
const DAY = 86400e3;

const SESSION_TTL = 7 * 24 * 3600 * 1000;
const PBKDF2_ITER = 100000;
const COOKIE = 'relay_sid';
const CODE_TTL = 5 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const IP_SENDS_PER_HOUR = 8;
const DEFAULT_DAILY_CAP = 300;
const LOGIN_FAIL_WINDOW = 15 * 60 * 1000;
const LOGIN_FAILS_PER_IP = 20;
const LOGIN_FAILS_PER_ACCOUNT = 10;

const enc = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}
const fail = (error, status = 400) => json({ ok: false, error }, status);
// New accounts get a free starting balance (SIGNUP_BONUS_USD, default $5). To keep it from being farmed with
// throwaway accounts, one network (IP) gets at most SIGNUP_BONUS_PER_IP bonuses per day (default 2).
async function grantSignupBonus(db, env, request, userId) {
  const usd = Number.isFinite(parseFloat(env.SIGNUP_BONUS_USD)) ? parseFloat(env.SIGNUP_BONUS_USD) : 5;
  const amount = Math.round(usd * 1e6);
  if (amount <= 0) return 0;
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const perIp = parseInt(env.SIGNUP_BONUS_PER_IP, 10) || 2;
  const now = Date.now();
  const n = await db.prepare("SELECT COUNT(*) AS n FROM send_log WHERE channel = 'signup_bonus' AND ip = ? AND ts > ?").bind(ip, now - 86400e3).first();
  if (n.n >= perIp) return 0;
  await db.batch([
    db.prepare('UPDATE users SET balance_micros = balance_micros + ? WHERE id = ?').bind(amount, userId),
    db.prepare("INSERT INTO send_log (ts, ip, channel) VALUES (?, ?, 'signup_bonus')").bind(now, ip),
  ]);
  return amount;
}

// Redemption codes look like RELAY-7KQ2-M9XD-P4TW (no 0/O/1/I to avoid misreading).
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `RELAY-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}
const normalizeCode = (c) => String(c || '').trim().toUpperCase().replace(/\s+/g, '');

async function requireAdmin(db, request) {
  const user = await currentUser(db, request);
  if (!user) return fail('未登录', 401);
  if (!user.is_admin) return fail('没有权限', 403);
  return user;
}

// ---------- passkey helpers ----------
const PASSKEY_CHALLENGE_TTL = 5 * 60 * 1000;

async function newPasskeyChallenge(db, purpose, userId, username) {
  const cid = randomHex(16);
  const challenge = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await db.batch([
    db.prepare('DELETE FROM passkey_challenges WHERE expires_at < ?').bind(Date.now()),
    db.prepare('INSERT INTO passkey_challenges (id, challenge, purpose, user_id, username, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(cid, challenge, purpose, userId, username, Date.now() + PASSKEY_CHALLENGE_TTL),
  ]);
  return { cid, challenge };
}

// Each challenge can be used once.
async function takePasskeyChallenge(db, cid, purpose) {
  const row = await db.prepare('DELETE FROM passkey_challenges WHERE id = ? AND purpose = ? RETURNING *').bind(String(cid || ''), purpose).first();
  return row && row.expires_at > Date.now() ? row : null;
}

function registrationOptions(url, challenge, username, excludeIds) {
  return {
    challenge,
    rp: { name: '星渡 StarFerry', id: url.hostname },
    user: { id: b64url(crypto.getRandomValues(new Uint8Array(16))), name: username, displayName: username },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    attestation: 'none',
    timeout: 120000,
    excludeCredentials: excludeIds.map((id) => ({ type: 'public-key', id })),
  };
}

// A readable default name for a new passkey, from the browser's user agent.
function deviceName(request) {
  const ua = request.headers.get('user-agent') || '';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '设备';
  return os + ' 上的通行密钥';
}

// Back to the sign-in page with a reason the page can show (Google sign-in errors).
const redirectHome = (reason) => new Response(null, { status: 302, headers: { location: '/?login_error=' + reason, 'cache-control': 'no-store' } });

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randomHex(bytes) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function sha256(text) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}
async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER }, key, 256);
  return hex(bits);
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Phone-like input drops spaces/dashes/brackets; usernames and emails are only trimmed + lowercased.
function normalizeId(v) {
  const s = String(v || '').trim().toLowerCase();
  return /^\+?[\d\s\-()]+$/.test(s) ? s.replace(/[\s\-()]/g, '') : s;
}

function passwordOk(p) {
  return typeof p === 'string' && p.length >= 8 && p.length <= 128 && /[A-Z]/.test(p) && /[a-z]/.test(p) && /[0-9]/.test(p);
}

function usernameError(name) {
  if (!name) return '请输入用户名';
  if (name.length < 2 || name.length > 32) return '用户名需为 2–32 个字符';
  if (/[\s@]/.test(name)) return '用户名不能包含空格或 @';
  if (/^\+?\d+$/.test(name)) return '用户名不能是纯数字';
  return null;
}

// Sign-up is email only (phone verification was dropped). Returns null for a bad / non-email account.
function parseAccount(body) {
  if (body.mode && body.mode !== 'email') return null;
  const email = String(body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return null;
  return { value: email, ids: [email], target: { kind: 'email', email } };
}
const accountError = (body) => (body.mode && body.mode !== 'email' ? '目前只支持邮箱注册' : '请输入正确的邮箱');

// Delivery target for a stored account value; accounts without an email can't receive codes.
function targetFromAccount(account) {
  return account.includes('@') ? { kind: 'email', email: account } : null;
}

function maskTarget(t) {
  const [name, domain] = t.email.split('@');
  return (name.length <= 2 ? name[0] + '*' : name.slice(0, 2) + '***') + '@' + domain;
}

async function findUserByIdent(db, identifier) {
  const key = normalizeId(identifier);
  if (!key) return null;
  return db
    .prepare('SELECT u.* FROM identifiers i JOIN users u ON u.id = i.user_id WHERE i.ident = ?')
    .bind(key)
    .first();
}

async function identTaken(db, ids) {
  for (const id of ids) {
    if (await db.prepare('SELECT 1 FROM identifiers WHERE ident = ?').bind(id).first()) return true;
  }
  return false;
}

async function issueCode(db, env, request, scope, key, target) {
  if (!emailConfigured(env)) return fail('邮件验证暂未开通', 503);

  const now = Date.now();
  const prev = await db.prepare('SELECT issued_at FROM codes WHERE scope = ? AND target = ?').bind(scope, key).first();
  if (prev && now - prev.issued_at < RESEND_MS) return fail('请求过于频繁，请稍后再试', 429);

  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const perIp = await db.prepare("SELECT COUNT(*) AS n FROM send_log WHERE channel = 'email' AND ip = ? AND ts > ?").bind(ip, now - 3600e3).first();
  if (perIp.n >= IP_SENDS_PER_HOUR) return fail('获取验证码次数过多，请一小时后再试', 429);
  const daily = await db.prepare("SELECT COUNT(*) AS n FROM send_log WHERE channel = 'email' AND ts > ?").bind(now - 86400e3).first();
  if (daily.n >= (parseInt(env.DAILY_SEND_CAP, 10) || DEFAULT_DAILY_CAP)) return fail('今日验证码发送量已达上限，请明天再试', 429);

  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  try {
    await sendEmailCode(env, target.email, code);
  } catch (e) {
    console.error('send failed', e && e.message);
    return fail('邮件发送失败，请稍后再试', 502);
  }
  await db.batch([
    db.prepare('INSERT OR REPLACE INTO codes (scope, target, code_hash, issued_at, expires_at, attempts) VALUES (?, ?, ?, ?, ?, 0)')
      .bind(scope, key, await sha256(scope + ':' + key + ':' + code), now, now + CODE_TTL),
    db.prepare('INSERT INTO send_log (ts, ip, channel) VALUES (?, ?, ?)').bind(now, ip, 'email'),
    db.prepare('DELETE FROM send_log WHERE ts < ?').bind(now - 2 * 86400e3),
  ]);
  return json({ ok: true, channel: 'email', channelLabel: '邮件', sentTo: maskTarget(target), resendSeconds: RESEND_MS / 1000 });
}

async function checkCode(db, scope, key, value) {
  const row = await db.prepare('SELECT * FROM codes WHERE scope = ? AND target = ?').bind(scope, key).first();
  if (!row) return '请先获取验证码';
  if (Date.now() > row.expires_at) return '验证码已过期，请重新获取';
  if (row.attempts >= MAX_CODE_ATTEMPTS) return '验证码错误次数过多，请重新获取';
  const given = await sha256(scope + ':' + key + ':' + String(value || '').trim());
  if (!safeEqual(given, row.code_hash)) {
    await db.prepare('UPDATE codes SET attempts = attempts + 1 WHERE scope = ? AND target = ?').bind(scope, key).run();
    return '验证码不正确';
  }
  return null;
}

async function createSession(db, userId) {
  const token = randomHex(32);
  const expires = Date.now() + SESSION_TTL;
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()),
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(await sha256(token), userId, expires),
  ]);
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}`;
}

function readCookie(request) {
  const m = (request.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`));
  return m ? m[1] : null;
}

async function currentUser(db, request) {
  const token = readCookie(request);
  if (!token) return null;
  return db
    .prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?')
    .bind(await sha256(token), Date.now())
    .first();
}

const routes = {
  'GET me': async ({ db, request }) => {
    const user = await currentUser(db, request);
    return user ? json({ ok: true, username: user.username }) : fail('未登录', 401);
  },

  // Which sign-up / sign-in methods are live.
  'GET channels': async ({ env }) => json({ ok: true, email: emailConfigured(env), ...enabledProviders(env) }),

  'GET username': async ({ db, url }) => {
    const name = String(url.searchParams.get('name') || '').trim();
    const err = usernameError(name);
    if (err) return json({ ok: true, available: false, reason: err });
    const taken = await identTaken(db, [name.toLowerCase()]);
    return json({ ok: true, available: !taken, reason: taken ? '该用户名已被注册' : null });
  },

  'POST code': async ({ db, env, request, body }) => {
    if (body.scope === 'register') {
      const account = parseAccount(body);
      if (!account) return fail(accountError(body));
      if (await identTaken(db, account.ids)) return fail('该邮箱已被注册', 409);
      return issueCode(db, env, request, 'register', account.value, account.target);
    }
    if (body.scope === 'forgot') {
      if (!String(body.account || '').trim()) return fail('请先填写账号');
      const user = await findUserByIdent(db, body.account);
      if (!user) return fail('未找到该账号', 404);
      const target = targetFromAccount(user.account);
      if (!target) return fail('该账号无法接收验证码', 400);
      return issueCode(db, env, request, 'forgot', user.account, target);
    }
    return fail('参数错误');
  },

  'POST register': async ({ db, env, request, body }) => {
    const account = parseAccount(body);
    if (!account) return fail(accountError(body));
    const username = String(body.username || '').trim();
    const uErr = usernameError(username);
    if (uErr) return fail(uErr);
    if (await identTaken(db, [username.toLowerCase()])) return fail('该用户名已被注册', 409);
    if (!passwordOk(body.password)) return fail('您的密码不符合要求');
    const codeErr = await checkCode(db, 'register', account.value, body.code);
    if (codeErr) return fail(codeErr);
    if (await identTaken(db, account.ids)) return fail('该邮箱已被注册', 409);

    const salt = randomHex(16);
    const hash = await hashPassword(body.password, salt);
    let user;
    try {
      user = await db
        .prepare('INSERT INTO users (username, account, pwd_hash, pwd_salt, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
        .bind(username, account.value, hash, salt, new Date().toISOString())
        .first();
      const stmts = [username.toLowerCase(), ...account.ids].map((id) =>
        db.prepare('INSERT INTO identifiers (ident, user_id) VALUES (?, ?)').bind(id, user.id)
      );
      stmts.push(db.prepare('DELETE FROM codes WHERE scope = ? AND target = ?').bind('register', account.value));
      await db.batch(stmts);
    } catch (e) {
      if (user) await db.prepare('DELETE FROM users WHERE id = ?').bind(user.id).run();
      return fail('该用户名或账号已被注册', 409);
    }
    const bonus = await grantSignupBonus(db, env, request, user.id);
    return json({ ok: true, username, bonus: bonus / 1e6 }, 200, { 'set-cookie': await createSession(db, user.id) });
  },

  'POST login': async ({ db, body, request }) => {
    const identifier = String(body.account || '').trim();
    if (!identifier || !body.password) return fail('请输入账号和密码');
    if (String(body.password).length > 256) return fail('密码不正确', 401);
    // Password guessing: at most LOGIN_FAILS_PER_IP wrong tries per network and LOGIN_FAILS_PER_ACCOUNT per
    // account within LOGIN_FAIL_WINDOW.
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const since = Date.now() - LOGIN_FAIL_WINDOW;
    const ipFails = await db.prepare("SELECT COUNT(*) AS n FROM send_log WHERE channel = 'login_fail' AND ip = ? AND ts > ?").bind(ip, since).first();
    if (ipFails.n >= LOGIN_FAILS_PER_IP) return fail('密码错误次数过多，请 15 分钟后再试，或用「忘记密码」重置', 429);
    const user = await findUserByIdent(db, identifier);
    if (!user) {
      await db.prepare("INSERT INTO send_log (ts, ip, channel) VALUES (?, ?, 'login_fail')").bind(Date.now(), ip).run();
      return fail('未找到该账号，请使用注册时的用户名或邮箱', 404);
    }
    const acctKey = 'user:' + user.id;
    const acctFails = await db.prepare("SELECT COUNT(*) AS n FROM send_log WHERE channel = 'login_fail_acct' AND ip = ? AND ts > ?").bind(acctKey, since).first();
    if (acctFails.n >= LOGIN_FAILS_PER_ACCOUNT) return fail('这个账号密码错误次数过多，请 15 分钟后再试，或用「忘记密码」重置', 429);
    const hash = await hashPassword(String(body.password), user.pwd_salt);
    if (!safeEqual(hash, user.pwd_hash)) {
      const now = Date.now();
      await db.batch([
        db.prepare("INSERT INTO send_log (ts, ip, channel) VALUES (?, ?, 'login_fail')").bind(now, ip),
        db.prepare("INSERT INTO send_log (ts, ip, channel) VALUES (?, ?, 'login_fail_acct')").bind(now, acctKey),
        db.prepare('DELETE FROM send_log WHERE ts < ?').bind(now - 2 * 86400e3),
      ]);
      return fail('密码不正确', 401);
    }
    return json({ ok: true, username: user.username }, 200, { 'set-cookie': await createSession(db, user.id) });
  },

  // ---------- passkeys (fingerprint / face sign-in) ----------
  // register/options: add a passkey to the signed-in account. signup/options: new account from a username + passkey.
  // Both finish at register/verify.
  'POST passkey/register/options': async ({ db, request, url }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('请先登录，再在「账号安全」里添加通行密钥', 401);
    const existing = (await db.prepare('SELECT id FROM passkeys WHERE user_id = ?').bind(user.id).all()).results;
    if (existing.length >= 10) return fail('最多添加 10 个通行密钥');
    const { cid, challenge } = await newPasskeyChallenge(db, 'register', user.id, null);
    return json({
      ok: true, cid,
      options: registrationOptions(url, challenge, user.username, existing.map((k) => k.id)),
    });
  },

  'POST passkey/signup/options': async ({ db, body, url }) => {
    // The username is optional: left empty, one is made up (user + 6 hex chars) and shown after sign-up.
    let username = String(body.username || '').trim();
    if (!username) username = await pickUsername(db, 'user' + randomHex(3));
    const uErr = usernameError(username);
    if (uErr) return fail(uErr);
    if (await identTaken(db, [username.toLowerCase()])) return fail('该用户名已被注册', 409);
    const { cid, challenge } = await newPasskeyChallenge(db, 'register', null, username);
    return json({ ok: true, cid, options: registrationOptions(url, challenge, username, []) });
  },

  'POST passkey/register/verify': async ({ db, env, request, body, url }) => {
    const ch = await takePasskeyChallenge(db, body.cid, 'register');
    if (!ch) return fail('操作已过期，请再试一次');
    let cred;
    try {
      cred = await verifyRegistration(body.credential || {}, { challenge: ch.challenge, origin: url.origin, rpId: url.hostname });
    } catch (e) {
      console.error('passkey register failed', e && e.message);
      return fail('通行密钥验证失败，请再试一次');
    }
    if (await db.prepare('SELECT 1 FROM passkeys WHERE id = ?').bind(cred.id).first()) return fail('这个通行密钥已经添加过了', 409);

    let userId = ch.user_id, username = null, bonus = 0;
    if (!userId) {
      // Sign-up: the username could have been taken while the fingerprint prompt was open.
      username = ch.username;
      if (await identTaken(db, [username.toLowerCase()])) return fail('该用户名已被注册', 409);
      const salt = randomHex(16);
      const hash = await hashPassword(randomHex(32), salt); // no password; sign in with the passkey
      try {
        const u = await db
          .prepare('INSERT INTO users (username, account, pwd_hash, pwd_salt, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
          .bind(username, 'passkey:' + cred.id, hash, salt, new Date().toISOString())
          .first();
        userId = u.id;
        await db.prepare('INSERT INTO identifiers (ident, user_id) VALUES (?, ?)').bind(username.toLowerCase(), userId).run();
      } catch {
        if (userId) await db.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
        return fail('该用户名已被注册', 409);
      }
      bonus = await grantSignupBonus(db, env, request, userId);
    }
    const name = String(body.name || '').slice(0, 40) || deviceName(request);
    await db.prepare('INSERT INTO passkeys (id, user_id, public_key, alg, sign_count, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(cred.id, userId, cred.publicKey, cred.alg, cred.signCount, name, Date.now()).run();
    if (!username) return json({ ok: true });
    return json({ ok: true, username, bonus: bonus / 1e6 }, 200, { 'set-cookie': await createSession(db, userId) });
  },

  'POST passkey/login/options': async ({ db, url }) => {
    const { cid, challenge } = await newPasskeyChallenge(db, 'login', null, null);
    return json({ ok: true, cid, options: { challenge, rpId: url.hostname, userVerification: 'required', timeout: 120000 } });
  },

  'POST passkey/login/verify': async ({ db, body, url }) => {
    const ch = await takePasskeyChallenge(db, body.cid, 'login');
    if (!ch) return fail('操作已过期，请再试一次');
    const cred = body.credential || {};
    const stored = await db.prepare('SELECT * FROM passkeys WHERE id = ?').bind(String(cred.id || '')).first();
    if (!stored) return fail('这个通行密钥没有绑定任何账号（可能已被删除）', 404);
    let count;
    try {
      count = await verifyAssertion(cred, stored, { challenge: ch.challenge, origin: url.origin, rpId: url.hostname });
    } catch (e) {
      console.error('passkey login failed', e && e.message);
      return fail('通行密钥验证失败，请再试一次', 401);
    }
    await db.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').bind(count, Date.now(), stored.id).run();
    const user = await db.prepare('SELECT username FROM users WHERE id = ?').bind(stored.user_id).first();
    if (!user) return fail('账号不存在', 404);
    return json({ ok: true, username: user.username }, 200, { 'set-cookie': await createSession(db, stored.user_id) });
  },

  'GET passkeys': async ({ db, request }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('未登录', 401);
    const r = await db.prepare('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at').bind(user.id).all();
    return json({ ok: true, passkeys: r.results, passwordless: String(user.account || '').startsWith('passkey:') });
  },

  // Reset a forgotten password with a code sent to the account's email.
  'POST forgot': async ({ db, body }) => {
    if (!String(body.account || '').trim()) return fail('请输入账号');
    const user = await findUserByIdent(db, body.account);
    if (!user) return fail('未找到该账号', 404);
    if (!passwordOk(body.password)) return fail('您的密码不符合要求');
    const codeErr = await checkCode(db, 'forgot', user.account, body.code);
    if (codeErr) return fail(codeErr);
    const salt = randomHex(16);
    const hash = await hashPassword(body.password, salt);
    await db.batch([
      db.prepare('UPDATE users SET pwd_hash = ?, pwd_salt = ? WHERE id = ?').bind(hash, salt, user.id),
      db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
      db.prepare('DELETE FROM codes WHERE scope = ? AND target = ?').bind('forgot', user.account),
    ]);
    return json({ ok: true });
  },

  // Change password while signed in; needs the current password.
  'POST password': async ({ db, request, body }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('登录已失效，请重新登录', 401);
    const oldHash = await hashPassword(String(body.oldPassword || ''), user.pwd_salt);
    if (!safeEqual(oldHash, user.pwd_hash)) return fail('当前密码不正确', 401);
    if (!passwordOk(body.password)) return fail('您的密码不符合要求');
    const salt = randomHex(16);
    const hash = await hashPassword(body.password, salt);
    // Keep this session, sign out every other device.
    await db.batch([
      db.prepare('UPDATE users SET pwd_hash = ?, pwd_salt = ? WHERE id = ?').bind(hash, salt, user.id),
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(user.id, await sha256(readCookie(request))),
    ]);
    return json({ ok: true });
  },

  // ---------- console: API keys ----------
  'GET keys': async ({ db, request }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('未登录', 401);
    const { results } = await db
      .prepare('SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY id DESC')
      .bind(user.id)
      .all();
    return json({ ok: true, keys: results });
  },

  'POST keys': async ({ db, request, body }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('未登录', 401);
    const name = String(body.name || '').trim().slice(0, 40) || '未命名';
    const count = await db.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ? AND revoked_at IS NULL').bind(user.id).first();
    if (count.n >= MAX_KEYS_PER_USER) return fail(`最多只能有 ${MAX_KEYS_PER_USER} 个 Key，请先删除不用的`, 400);
    const key = 'sk-relay-' + randomHex(20);
    const row = await db
      .prepare('INSERT INTO api_keys (user_id, name, key_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id, created_at')
      .bind(user.id, name, await sha256(key), key.slice(0, 13) + '…' + key.slice(-4), Date.now())
      .first();
    return json({ ok: true, id: row.id, name, key, created_at: row.created_at });
  },

  // ---------- console: models + usage ----------
  'GET models': async ({ env }) => {
    const n = (v, d) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : d); // same defaults as lib/gateway.js
    return json({
      ok: true,
      models: publicCatalog(env),
      limits: { keyRpm: n(env.KEY_RPM, 60), signupBonusUsd: n(env.SIGNUP_BONUS_USD, 5) },
    });
  },

  'GET usage': async ({ db, request, url }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('未登录', 401);
    const days = Math.min(Math.max(parseInt(url.searchParams.get('days'), 10) || 7, 1), 90);
    const off = 8 * 3600e3; // report days in UTC+8
    const since = Math.floor((Date.now() + off) / DAY) * DAY - off - (days - 1) * DAY;
    const agg = 'COUNT(*) AS calls, SUM(prompt_tokens) AS prompt, SUM(completion_tokens) AS completion, SUM(cost) AS cost, SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors, SUM(CASE WHEN cost IS NULL AND status < 400 THEN 1 ELSE 0 END) AS unpriced';
    const [total, byDay, byModel, byKey, recent] = await db.batch([
      db.prepare(`SELECT ${agg} FROM usage WHERE user_id = ? AND ts >= ?`).bind(user.id, since),
      db.prepare(`SELECT CAST((ts + ?) / ? AS INTEGER) AS day, ${agg} FROM usage WHERE user_id = ? AND ts >= ? GROUP BY day ORDER BY day`).bind(off, DAY, user.id, since),
      db.prepare(`SELECT model, ${agg} FROM usage WHERE user_id = ? AND ts >= ? GROUP BY model ORDER BY calls DESC`).bind(user.id, since),
      db.prepare(`SELECT u.key_id, COALESCE(k.name, CASE WHEN u.key_id IS NULL THEN '在线调试' ELSE '已删除的 Key' END) AS name, ${agg} FROM usage u LEFT JOIN api_keys k ON k.id = u.key_id WHERE u.user_id = ? AND u.ts >= ? GROUP BY u.key_id ORDER BY calls DESC`).bind(user.id, since),
      // No upstream / error columns here: those are for the site owner, not shown to users.
      db.prepare('SELECT ts, model, source, prompt_tokens, completion_tokens, cost, status, latency_ms FROM usage WHERE user_id = ? ORDER BY id DESC LIMIT 20').bind(user.id),
    ]);
    return json({
      ok: true, days, since,
      total: total.results[0],
      byDay: byDay.results.map((r) => ({ ...r, day: r.day * DAY - off })),
      byModel: byModel.results,
      byKey: byKey.results,
      recent: recent.results,
    });
  },

  // ---------- quota + redemption codes ----------
  'GET quota': async ({ db, env, request }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('未登录', 401);
    return json({ ok: true, ...(await quotaState(db, env, user.id)) });
  },

  // A code can be redeemed up to max_uses times in total (default 10), once per account.
  'POST redeem': async ({ db, request, body }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('登录已失效，请重新登录', 401);
    const code = normalizeCode(body.code);
    if (!code) return fail('请输入兑换码');
    const row = await db.prepare('SELECT * FROM redeem_codes WHERE code = ?').bind(code).first();
    if (!row || row.disabled_at) return fail('兑换码无效', 404);
    if (await db.prepare('SELECT 1 FROM redemptions WHERE code = ? AND user_id = ?').bind(code, user.id).first()) {
      return fail('你已经兑换过这个兑换码了', 409);
    }
    const claimed = await db
      .prepare('UPDATE redeem_codes SET uses = uses + 1 WHERE code = ? AND uses < max_uses AND disabled_at IS NULL RETURNING amount_micros, unlimited_rpm')
      .bind(code)
      .first();
    if (!claimed) return fail('这个兑换码的兑换次数已用完', 409);
    try {
      await db.batch([
        db.prepare('INSERT INTO redemptions (code, user_id, created_at) VALUES (?, ?, ?)').bind(code, user.id, Date.now()),
        db.prepare('UPDATE users SET balance_micros = balance_micros + ?, unlimited_rpm = MAX(unlimited_rpm, ?) WHERE id = ?')
          .bind(claimed.amount_micros, claimed.unlimited_rpm ? 1 : 0, user.id),
      ]);
    } catch (e) {
      // Lost a race with a second redeem by the same account: give the use back.
      await db.prepare('UPDATE redeem_codes SET uses = uses - 1 WHERE code = ?').bind(code).run();
      return fail('你已经兑换过这个兑换码了', 409);
    }
    return json({ ok: true, amount: claimed.amount_micros / 1e6, unlimitedRpm: !!claimed.unlimited_rpm });
  },

  // ---------- top-up orders ----------
  // Payment providers plug in here. Only "mock" (a simulated checkout) exists for now, and only admins can use
  // it, so nobody can mint balance on the live site; real providers (PayPal, ...) will complete orders the same way.
  'POST pay/create': async ({ db, env, request, body }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('登录已失效，请重新登录', 401);
    const usd = Math.round((parseFloat(body.amount) || 0) * 100) / 100;
    if (!(usd >= 1 && usd <= 500)) return fail('充值金额需在 $1 到 $500 之间');
    const provider = String(body.provider || 'mock');
    if (provider !== 'mock') return fail('这个支付方式还没开通', 400);
    if (!user.is_admin && env.PAYMENT_MOCK !== '1') return fail('在线支付尚未开通，请联系站长转账后获取兑换码', 403);
    const id = 'ord_' + randomHex(12);
    await db.prepare("INSERT INTO orders (id, user_id, amount_micros, provider, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)")
      .bind(id, user.id, Math.round(usd * 1e6), provider, Date.now()).run();
    return json({ ok: true, id, amount: usd, checkoutUrl: '/pay.html?order=' + id });
  },

  'GET pay/order': async ({ db, request, url }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('未登录', 401);
    const o = await db.prepare('SELECT id, amount_micros, provider, status, created_at, paid_at FROM orders WHERE id = ? AND user_id = ?')
      .bind(url.searchParams.get('id') || '', user.id).first();
    return o ? json({ ok: true, order: { ...o, amount: o.amount_micros / 1e6 } }) : fail('订单不存在', 404);
  },

  'GET pay/orders': async ({ db, request }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('未登录', 401);
    const { results } = await db.prepare('SELECT id, amount_micros, provider, status, created_at, paid_at FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 20')
      .bind(user.id).all();
    return json({ ok: true, orders: results.map((o) => ({ ...o, amount: o.amount_micros / 1e6 })) });
  },

  // Simulated checkout result (the mock "payment provider"). Paying credits the balance exactly once.
  'POST pay/mock/complete': async ({ db, env, request, body }) => {
    const user = await currentUser(db, request);
    if (!user) return fail('登录已失效，请重新登录', 401);
    if (!user.is_admin && env.PAYMENT_MOCK !== '1') return fail('模拟支付未开启', 403);
    const id = String(body.id || '');
    if (body.result === 'cancel') {
      await db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status = 'pending'").bind(id, user.id).run();
      return json({ ok: true, status: 'cancelled' });
    }
    const paid = await db
      .prepare("UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ? AND user_id = ? AND provider = 'mock' AND status = 'pending' RETURNING amount_micros")
      .bind(Date.now(), id, user.id).first();
    if (!paid) return fail('订单不存在或已处理', 409);
    await db.prepare('UPDATE users SET balance_micros = balance_micros + ? WHERE id = ?').bind(paid.amount_micros, user.id).run();
    return json({ ok: true, status: 'paid', amount: paid.amount_micros / 1e6 });
  },

  // ---------- admin: redemption codes ----------
  // Admin: which models the OpenAI-compatible upstream (OPENAI_BASE_URL) offers with our key. Ids only, never the key.
  'GET admin/upstream/models': async ({ db, env, request }) => {
    const admin = await requireAdmin(db, request);
    if (admin instanceof Response) return admin;
    const base = (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    if (!env.OPENAI_API_KEY) return fail('还没有设置 OPENAI_API_KEY');
    const res = await fetch(base + '/models', { headers: { authorization: 'Bearer ' + env.OPENAI_API_KEY, accept: 'application/json' } });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { return fail(`上游返回的不是 JSON（HTTP ${res.status}）`, 502); }
    if (!res.ok) return fail(`上游返回 HTTP ${res.status}：${(data.error && (data.error.message || data.error)) || ''}`, 502);
    const ids = (data.data || []).map((m) => m.id).filter(Boolean).sort();
    return json({ ok: true, base, count: ids.length, claude: ids.filter((id) => /claude/i.test(id)), all: ids });
  },

  // Admin: one tiny real call to the Claude relay in OpenAI format and in Claude format (a few tokens each).
  'GET admin/upstream/test': async ({ db, env, request, url }) => {
    const admin = await requireAdmin(db, request);
    if (admin instanceof Response) return admin;
    const base = (env.CLAUDE_BASE_URL || env.OPENAI_BASE_URL || '').replace(/\/+$/, '');
    const key = env.CLAUDE_API_KEY || env.OPENAI_API_KEY;
    if (!base || !key) return fail('还没有设置上游地址或 Key');
    const model = url.searchParams.get('model') || 'claude-haiku-4-5-20251001';
    const prompt = [{ role: 'user', content: 'Reply with just: OK' }];
    async function attempt(path, body, headers) {
      const t0 = Date.now();
      try {
        const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        const text = await res.text();
        let reply = text.slice(0, 200);
        try {
          const j = JSON.parse(text);
          reply = j.choices?.[0]?.message?.content ?? j.content?.find?.((c) => c.type === 'text')?.text ?? j.error?.message ?? reply;
        } catch {}
        return { status: res.status, ms: Date.now() - t0, reply: String(reply).slice(0, 200) };
      } catch (e) {
        return { status: 0, error: String(e && e.message) };
      }
    }
    const [openaiFormat, claudeFormat] = await Promise.all([
      attempt('/chat/completions', { model, messages: prompt, max_tokens: 16 }, { authorization: 'Bearer ' + key }),
      attempt('/messages', { model, messages: prompt, max_tokens: 16 }, { 'x-api-key': key, authorization: 'Bearer ' + key, 'anthropic-version': '2023-06-01' }),
    ]);
    // The site's own OpenAI-format endpoint for this model (what CC Switch / Codex users hit), charged to the admin.
    const pending = [];
    const t0 = Date.now();
    let relayOpenai;
    try {
      const res = await chatCompletion({ env, db, waitUntil: (p) => pending.push(p), userId: admin.id, keyId: null, source: 'playground' }, { model, messages: prompt, max_tokens: 16 });
      const j = await res.json();
      relayOpenai = { status: res.status, ms: Date.now() - t0, reply: String(j.choices?.[0]?.message?.content ?? j.error?.message ?? '').slice(0, 200) };
    } catch (e) {
      relayOpenai = { status: 0, error: String(e && e.message) };
    }
    await Promise.allSettled(pending);
    return json({ ok: true, model, openaiFormat, claudeFormat, relayOpenai });
  },

  'GET admin/codes': async ({ db, request }) => {
    const admin = await requireAdmin(db, request);
    if (admin instanceof Response) return admin;
    const { results } = await db
      .prepare('SELECT code, amount_micros, unlimited_rpm, max_uses, uses, note, created_at, disabled_at FROM redeem_codes ORDER BY created_at DESC LIMIT 200')
      .all();
    return json({ ok: true, codes: results.map((c) => ({ ...c, amount: c.amount_micros / 1e6 })) });
  },

  'POST admin/codes': async ({ db, request, body }) => {
    const admin = await requireAdmin(db, request);
    if (admin instanceof Response) return admin;
    const usd = Math.max(0, Math.min(Math.round((parseFloat(body.amount) || 0) * 100) / 100, 10000));
    const amountMicros = Math.round(usd * 1e6);
    const unlimitedRpm = body.unlimitedRpm ? 1 : 0;
    if (!amountMicros && !unlimitedRpm) return fail('兑换码至少要增加余额或解除频率限制其中一项');
    const maxUses = Math.max(1, Math.min(parseInt(body.maxUses, 10) || 10, 10));
    const count = Math.max(1, Math.min(parseInt(body.count, 10) || 1, 50));
    const note = String(body.note || '').trim().slice(0, 60) || null;
    const now = Date.now();
    const codes = Array.from({ length: count }, newCode);
    await db.batch(codes.map((c) =>
      db.prepare('INSERT INTO redeem_codes (code, tokens, amount_micros, unlimited_rpm, max_uses, uses, note, created_by, created_at) VALUES (?, 0, ?, ?, ?, 0, ?, ?, ?)')
        .bind(c, amountMicros, unlimitedRpm, maxUses, note, admin.id, now)
    ));
    return json({ ok: true, codes, amount: usd, unlimitedRpm: !!unlimitedRpm, maxUses });
  },

  'POST admin/codes/disable': async ({ db, request, body }) => {
    const admin = await requireAdmin(db, request);
    if (admin instanceof Response) return admin;
    const r = await db.prepare('UPDATE redeem_codes SET disabled_at = ? WHERE code = ? AND disabled_at IS NULL').bind(Date.now(), normalizeCode(body.code)).run();
    return r.meta?.changes ? json({ ok: true }) : fail('兑换码不存在或已停用', 404);
  },

  'POST logout': async ({ db, request }) => {
    const token = readCookie(request);
    if (token) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
    return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
  },
};

// Routes with a path parameter or a streaming body.
// ---------- third-party sign-in: /api/oauth/<provider>/start and /callback ----------
async function oauthStart(env, name, url) {
  const cfg = providerConfig(env, name);
  if (!cfg) return redirectHome(name + '_disabled');
  const state = randomHex(16);
  return new Response(null, {
    status: 302,
    headers: {
      location: authorizeUrl(cfg, url.origin, state),
      'set-cookie': `${STATE_COOKIE}=${state}; Path=/api/oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      'cache-control': 'no-store',
    },
  });
}

async function oauthCallback(db, env, request, name, url) {
  const cfg = providerConfig(env, name);
  if (!cfg) return redirectHome(name + '_disabled');
  if (url.searchParams.get('error')) return redirectHome(name + '_cancelled');
  const state = url.searchParams.get('state') || '';
  const m = (request.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${STATE_COOKIE}=([a-f0-9]{32})`));
  if (!m || !safeEqual(m[1], state)) return redirectHome(name + '_state');

  let who;
  try {
    who = await cfg.identity(cfg, url.searchParams.get('code') || '', redirectUri(url.origin, name));
  } catch (e) {
    console.error(name + ' sign-in failed', e && e.message);
    return redirectHome(name + '_failed');
  }

  const link = await db.prepare('SELECT user_id FROM oauth_accounts WHERE provider = ? AND subject = ?').bind(name, who.sub).first();
  let userId = link && link.user_id;
  if (!userId) {
    // A verified email that's already registered here -> link to that account instead of making a second one.
    const existing = who.email ? await findUserByIdent(db, who.email) : null;
    if (existing) {
      userId = existing.id;
    } else {
      const username = await pickUsername(db, who.login || (who.email || '').split('@')[0]);
      const salt = randomHex(16);
      const hash = await hashPassword(randomHex(32), salt); // unknown password; can be set later via 忘记密码 (if there's an email)
      const account = who.email || `oauth:${name}:${who.sub}`;
      const user = await db
        .prepare('INSERT INTO users (username, account, pwd_hash, pwd_salt, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
        .bind(username, account, hash, salt, new Date().toISOString())
        .first();
      userId = user.id;
      const ids = [db.prepare('INSERT OR IGNORE INTO identifiers (ident, user_id) VALUES (?, ?)').bind(username.toLowerCase(), userId)];
      if (who.email) ids.push(db.prepare('INSERT OR IGNORE INTO identifiers (ident, user_id) VALUES (?, ?)').bind(who.email, userId));
      await db.batch(ids);
      await grantSignupBonus(db, env, request, userId);
    }
    await db.prepare('INSERT OR IGNORE INTO oauth_accounts (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(name, who.sub, userId, who.email, Date.now()).run();
  }

  const headers = new Headers({ location: '/', 'cache-control': 'no-store' });
  headers.append('set-cookie', await createSession(db, userId));
  headers.append('set-cookie', `${STATE_COOKIE}=; Path=/api/oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  return new Response(null, { status: 302, headers });
}

async function special(request, env, path, waitUntil) {
  const db = env.DB;
  const oauth = /^oauth\/([a-z]+)\/(start|callback)$/.exec(path);
  if (oauth && request.method === 'GET') {
    const url = new URL(request.url);
    return oauth[2] === 'start' ? oauthStart(env, oauth[1], url) : oauthCallback(db, env, request, oauth[1], url);
  }
  const pk = /^passkeys\/([A-Za-z0-9_-]{1,700})$/.exec(path);
  if (pk && request.method === 'DELETE') {
    const user = await currentUser(db, request);
    if (!user) return fail('未登录', 401);
    // A passkey-only account must keep at least one passkey, or it could never sign in again.
    if (String(user.account || '').startsWith('passkey:')) {
      const n = await db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').bind(user.id).first();
      if (n.n <= 1) return fail('这是你唯一的登录方式，不能删除', 400);
    }
    const r = await db.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(pk[1], user.id).run();
    return r.meta?.changes ? json({ ok: true }) : fail('通行密钥不存在', 404);
  }
  const del = /^keys\/(\d+)$/.exec(path);
  if (del && request.method === 'DELETE') {
    const user = await currentUser(db, request);
    if (!user) return fail('未登录', 401);
    const r = await db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL').bind(Date.now(), +del[1], user.id).run();
    return r.meta?.changes ? json({ ok: true }) : fail('Key 不存在', 404);
  }
  // Console playground: same gateway, authenticated by the login session instead of an API key.
  if (path === 'playground' && request.method === 'POST') {
    const user = await currentUser(db, request);
    if (!user) return fail('登录已失效，请重新登录', 401);
    if (!(request.headers.get('content-type') || '').includes('application/json')) return fail('参数错误', 415);
    let body;
    try { body = await request.json(); } catch { return fail('参数错误'); }
    return chatCompletion({ env, db, waitUntil, userId: user.id, keyId: null, source: 'playground' }, {
      model: body.model, messages: body.messages, stream: true, reasoning_effort: body.reasoning_effort,
    });
  }
  return null;
}

export async function onRequest({ request, env, params, waitUntil }) {
  const path = Array.isArray(params.path) ? params.path.join('/') : String(params.path || '');
  if (!env.DB) return fail('服务端未绑定数据库', 500);
  try {
    const res = await special(request, env, path, waitUntil);
    if (res) return res;
  } catch (e) {
    console.error(e);
    return fail('服务器错误，请稍后重试', 500);
  }
  const handler = routes[`${request.method} ${path}`];
  if (!handler) return fail('Not found', 404);

  let body = {};
  if (request.method === 'POST') {
    // Same-origin JSON only (blocks cross-site form posts).
    if (!(request.headers.get('content-type') || '').includes('application/json')) return fail('参数错误', 415);
    try {
      body = (await request.json()) || {};
    } catch {
      return fail('参数错误');
    }
  }
  try {
    return await handler({ db: env.DB, env, request, body, url: new URL(request.url) });
  } catch (e) {
    console.error(e);
    return fail('服务器错误，请稍后重试', 500);
  }
}
