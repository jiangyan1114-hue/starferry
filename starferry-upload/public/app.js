(function () {
  'use strict';

  var PWD_RULE = '至少 8 位，需含大写字母、小写字母和数字';
  var currentUser = '';
  var timers = { register: null, forgot: null };

  function $(id) { return document.getElementById(id); }

  function api(method, path, body) {
    var opts = { method: method, credentials: 'same-origin', headers: {} };
    if (body) {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch('/api/' + path, opts)
      .then(function (res) {
        return res.json().catch(function () { return { ok: false, error: '服务器响应异常' }; });
      })
      .catch(function () { return { ok: false, error: '网络错误，请检查网络后重试' }; });
  }

  function setStatus(el, text, kind) {
    el.textContent = text;
    el.className = 'hint' + (kind ? ' ' + kind : '');
  }
  function setMsg(el, text, kind) {
    el.textContent = text;
    el.className = 'msg' + (kind ? ' ' + kind : '');
  }
  function clearMsgs() {
    var list = document.querySelectorAll('.msg');
    for (var i = 0; i < list.length; i++) { list[i].textContent = ''; list[i].className = 'msg'; }
  }
  function busy(form, on) {
    var btn = form.querySelector('button[type=submit]');
    if (btn) { btn.disabled = on; btn.style.opacity = on ? '.6' : ''; }
  }

  // ---- verification codes ----
  function codeUI(scope) {
    if (scope === 'register') return { button: $('btn-reg-code'), status: $('reg-code-status'), input: $('reg-code') };
    return { button: $('btn-forgot-code'), status: $('forgot-code-status'), input: $('forgot-code') };
  }

  function startCountdown(scope, seconds) {
    var button = codeUI(scope).button;
    if (timers[scope]) clearInterval(timers[scope]);
    var left = seconds;
    button.disabled = true;
    button.textContent = left + 's 后重发';
    timers[scope] = setInterval(function () {
      left -= 1;
      if (left <= 0) {
        clearInterval(timers[scope]);
        timers[scope] = null;
        button.disabled = false;
        button.textContent = '重新获取';
      } else {
        button.textContent = left + 's 后重发';
      }
    }, 1000);
  }

  function resetCode(scope) {
    var ui = codeUI(scope);
    if (timers[scope]) { clearInterval(timers[scope]); timers[scope] = null; }
    ui.button.disabled = false;
    ui.button.textContent = '获取验证码';
    ui.input.value = '';
    setStatus(ui.status, '', '');
  }

  function requestCode(scope, body) {
    var ui = codeUI(scope);
    ui.button.disabled = true;
    ui.button.textContent = '发送中…';
    setStatus(ui.status, '', '');
    api('POST', 'code', body).then(function (r) {
      if (!r.ok) {
        ui.button.disabled = false;
        ui.button.textContent = '获取验证码';
        setStatus(ui.status, r.error, 'error');
        return;
      }
      setStatus(ui.status, '验证码已发送至 ' + r.sentTo + '，5 分钟内有效（没收到请看看垃圾邮件）', 'ok');
      startCountdown(scope, r.resendSeconds || 60);
      ui.input.focus();
    });
  }

  // Returns { code } for the request, or null after showing an error.
  function proof(scope, msg) {
    var input = codeUI(scope).input;
    if (/^\d{6}$/.test(input.value.trim())) return { code: input.value.trim() };
    setMsg(msg, '请输入 6 位验证码', 'error');
    return null;
  }

  // ---- passwords ----
  function passwordError(p) {
    if (typeof p !== 'string' || p.length < 8 || !/[A-Z]/.test(p) || !/[a-z]/.test(p) || !/[0-9]/.test(p)) {
      return '您的密码不符合要求';
    }
    return null;
  }

  function bindPasswordPair(pwdId, pwdStatusId, confirmId, confirmStatusId) {
    var pwd = $(pwdId);
    var confirm = $(confirmId);
    function checkPwd() {
      if (!pwd.value) { setStatus($(pwdStatusId), PWD_RULE, ''); return; }
      var err = passwordError(pwd.value);
      if (err) setStatus($(pwdStatusId), err, 'error');
      else setStatus($(pwdStatusId), '密码符合要求', 'ok');
    }
    function checkConfirm() {
      if (!confirm.value) { setStatus($(confirmStatusId), '', ''); return; }
      if (confirm.value !== pwd.value) setStatus($(confirmStatusId), '两次输入的密码不一致', 'error');
      else setStatus($(confirmStatusId), '两次输入一致', 'ok');
    }
    pwd.addEventListener('input', function () { checkPwd(); checkConfirm(); });
    pwd.addEventListener('blur', checkPwd);
    confirm.addEventListener('input', checkConfirm);
    confirm.addEventListener('blur', checkConfirm);
  }

  function checkNewPassword(pwdId, pwdStatusId, confirmId, confirmStatusId, msg) {
    var password = $(pwdId).value;
    var err = passwordError(password);
    if (err) { setStatus($(pwdStatusId), err, 'error'); setMsg(msg, err, 'error'); return false; }
    if (password !== $(confirmId).value) {
      setStatus($(confirmStatusId), '两次输入的密码不一致', 'error');
      setMsg(msg, '两次输入的密码不一致', 'error');
      return false;
    }
    return true;
  }

  // ---- views ----
  function clearForms() {
    var ids = ['login-account', 'login-password', 'reg-email', 'reg-username', 'reg-password', 'reg-confirm',
      'forgot-account', 'forgot-password', 'forgot-confirm', 'pw-old', 'pw-new', 'pw-confirm'];
    for (var i = 0; i < ids.length; i++) $(ids[i]).value = '';
    setStatus($('username-status'), '', '');
    setStatus($('password-status'), PWD_RULE, '');
    setStatus($('confirm-status'), '', '');
    setStatus($('forgot-password-status'), PWD_RULE, '');
    setStatus($('forgot-confirm-status'), '', '');
    setStatus($('pw-new-status'), PWD_RULE, '');
    setStatus($('pw-confirm-status'), '', '');
    resetCode('register');
    resetCode('forgot');
  }

  function show(view, notice) {
    var views = ['login', 'register', 'forgot', 'home', 'password'];
    for (var i = 0; i < views.length; i++) $('view-' + views[i]).hidden = views[i] !== view;
    clearMsgs();
    if (view === 'login' || view === 'home') clearForms();
    if (notice) setMsg($(view === 'home' ? 'home-msg' : 'login-msg'), notice.text, notice.type || 'ok');
    if (view === 'home') $('home-username').textContent = currentUser;
    if (view === 'password' && typeof loadPasskeys === 'function') loadPasskeys();
    // The console is a wide layout; every other view is the narrow card.
    document.querySelector('.app').classList.toggle('wide', view === 'home');
    document.body.classList.toggle('console', view === 'home');
    if (window.relayConsole) {
      if (view === 'home') window.relayConsole.open();
      if (view === 'login') window.relayConsole.reset();
    }
  }

  function signedIn(username, notice) {
    currentUser = username || '';
    show('home', notice);
    if (window.relayBg) window.relayBg.pulse();
  }

  var navButtons = document.querySelectorAll('[data-go]');
  for (var n = 0; n < navButtons.length; n++) {
    navButtons[n].addEventListener('click', function () { show(this.getAttribute('data-go')); });
  }

  // ---- register ----
  $('reg-username').addEventListener('blur', function () {
    var name = this.value.trim();
    var el = $('username-status');
    if (!name) { setStatus(el, '', ''); return; }
    api('GET', 'username?name=' + encodeURIComponent(name)).then(function (r) {
      if ($('reg-username').value.trim() !== name) return;
      if (!r.ok) setStatus(el, r.error, 'error');
      else if (r.available) setStatus(el, '用户名可用', 'ok');
      else setStatus(el, r.reason || '该用户名不可用', 'error');
    });
  });
  $('reg-username').addEventListener('input', function () { setStatus($('username-status'), '', ''); });

  $('reg-email').addEventListener('input', function () { resetCode('register'); });

  $('btn-reg-code').addEventListener('click', function () {
    requestCode('register', { scope: 'register', mode: 'email', email: $('reg-email').value });
  });

  bindPasswordPair('reg-password', 'password-status', 'reg-confirm', 'confirm-status');

  $('form-register').addEventListener('submit', function (e) {
    e.preventDefault();
    var form = this;
    var msg = $('register-msg');
    setMsg(msg, '', '');
    var p = proof('register', msg);
    if (!p) return;
    if (!checkNewPassword('reg-password', 'password-status', 'reg-confirm', 'confirm-status', msg)) return;
    busy(form, true);
    api('POST', 'register', Object.assign({
      mode: 'email',
      email: $('reg-email').value,
      username: $('reg-username').value.trim(),
      password: $('reg-password').value
    }, p)).then(function (r) {
      busy(form, false);
      if (!r.ok) { setMsg(msg, r.error, 'error'); return; }
      signedIn(r.username);
    });
  });

  // ---- login ----
  $('form-login').addEventListener('submit', function (e) {
    e.preventDefault();
    var form = this;
    var msg = $('login-msg');
    setMsg(msg, '', '');
    var account = $('login-account').value.trim();
    var password = $('login-password').value;
    if (!account || !password) { setMsg(msg, '请输入账号和密码', 'error'); return; }
    busy(form, true);
    api('POST', 'login', { account: account, password: password }).then(function (r) {
      busy(form, false);
      if (!r.ok) { setMsg(msg, r.error, 'error'); return; }
      signedIn(r.username);
    });
  });

  // ---- forgot password ----
  $('forgot-account').addEventListener('input', function () { resetCode('forgot'); });
  $('btn-forgot-code').addEventListener('click', function () {
    var account = $('forgot-account').value.trim();
    if (!account) { setStatus($('forgot-code-status'), '请先填写账号', 'error'); return; }
    requestCode('forgot', { scope: 'forgot', account: account });
  });
  bindPasswordPair('forgot-password', 'forgot-password-status', 'forgot-confirm', 'forgot-confirm-status');

  $('form-forgot').addEventListener('submit', function (e) {
    e.preventDefault();
    var form = this;
    var msg = $('forgot-msg');
    setMsg(msg, '', '');
    if (!$('forgot-account').value.trim()) { setMsg(msg, '请输入账号', 'error'); return; }
    var p = proof('forgot', msg);
    if (!p) return;
    if (!checkNewPassword('forgot-password', 'forgot-password-status', 'forgot-confirm', 'forgot-confirm-status', msg)) return;
    busy(form, true);
    api('POST', 'forgot', Object.assign({
      account: $('forgot-account').value.trim(),
      password: $('forgot-password').value
    }, p)).then(function (r) {
      busy(form, false);
      if (!r.ok) { setMsg(msg, r.error, 'error'); return; }
      show('login', { text: '密码已重置，请使用新密码登录', type: 'ok' });
    });
  });

  // ---- change password (signed in) ----
  bindPasswordPair('pw-new', 'pw-new-status', 'pw-confirm', 'pw-confirm-status');
  $('form-password').addEventListener('submit', function (e) {
    e.preventDefault();
    var form = this;
    var msg = $('password-msg');
    setMsg(msg, '', '');
    if (!$('pw-old').value) { setMsg(msg, '请输入当前密码', 'error'); return; }
    if (!checkNewPassword('pw-new', 'pw-new-status', 'pw-confirm', 'pw-confirm-status', msg)) return;
    busy(form, true);
    api('POST', 'password', { oldPassword: $('pw-old').value, password: $('pw-new').value }).then(function (r) {
      busy(form, false);
      if (!r.ok) {
        if (r.error === '登录已失效，请重新登录') { show('login', { text: r.error, type: 'error' }); return; }
        setMsg(msg, r.error, 'error');
        return;
      }
      show('home', { text: '密码已修改，其他设备上的登录已失效', type: 'ok' });
    });
  });

  // ---- passkeys (fingerprint / face) ----
  var passkeyOk = !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create);
  function b64uToBuf(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    var bin = atob(s + '==='.slice((s.length + 3) % 4));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }
  function bufToB64u(buf) {
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  // Errors from the browser's fingerprint prompt, in plain words.
  function passkeyError(err) {
    var n = err && err.name;
    if (n === 'NotAllowedError' || n === 'AbortError') return '已取消，或等待超时';
    if (n === 'InvalidStateError') return '这台设备上已经有这个账号的通行密钥了';
    if (n === 'NotSupportedError') return '这个浏览器或设备不支持通行密钥';
    if (n === 'SecurityError') return '当前网址不支持通行密钥';
    return '通行密钥出错了，请再试一次';
  }
  // Creates a passkey from server options and sends it to register/verify.
  function createPasskey(r) {
    var o = r.options;
    o.challenge = b64uToBuf(o.challenge);
    o.user.id = b64uToBuf(o.user.id);
    o.excludeCredentials = (o.excludeCredentials || []).map(function (c) { return { type: c.type, id: b64uToBuf(c.id) }; });
    return navigator.credentials.create({ publicKey: o }).then(function (cred) {
      return api('POST', 'passkey/register/verify', {
        cid: r.cid,
        credential: {
          id: cred.id,
          clientDataJSON: bufToB64u(cred.response.clientDataJSON),
          attestationObject: bufToB64u(cred.response.attestationObject)
        }
      });
    });
  }

  $('btn-passkey-login').hidden = !passkeyOk;
  $('passkey-login-hint').hidden = !passkeyOk;
  $('passkey-signup').hidden = !passkeyOk;

  $('btn-passkey-login').addEventListener('click', function () {
    var btn = this, msg = $('login-msg');
    setMsg(msg, '', '');
    btn.disabled = true;
    api('POST', 'passkey/login/options', {}).then(function (r) {
      if (!r.ok) throw { message: r.error };
      var o = r.options;
      o.challenge = b64uToBuf(o.challenge);
      return navigator.credentials.get({ publicKey: o }).then(function (cred) {
        return api('POST', 'passkey/login/verify', {
          cid: r.cid,
          credential: {
            id: cred.id,
            clientDataJSON: bufToB64u(cred.response.clientDataJSON),
            authenticatorData: bufToB64u(cred.response.authenticatorData),
            signature: bufToB64u(cred.response.signature)
          }
        });
      });
    }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) { setMsg(msg, r.error, 'error'); return; }
      signedIn(r.username);
    }, function (err) {
      btn.disabled = false;
      // Most often: this device has no passkey for the site yet (first visit), and the user closed the prompt.
      if (err && err.name === 'NotAllowedError') {
        setMsg(msg, '没有完成验证。第一次用？点下面「注册新账号」，可以一键用指纹 / 面容注册', 'error');
        return;
      }
      setMsg(msg, err && err.message && !err.name ? err.message : passkeyError(err), 'error');
    });
  });

  $('btn-passkey-signup').addEventListener('click', function () {
    var btn = this, msg = $('register-msg');
    setMsg(msg, '', '');
    var username = $('reg-username').value.trim(); // optional: the server makes one up when empty
    btn.disabled = true;
    api('POST', 'passkey/signup/options', { username: username }).then(function (r) {
      if (!r.ok) throw { message: r.error };
      return createPasskey(r);
    }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) { setMsg(msg, r.error, 'error'); return; }
      signedIn(r.username, { text: '注册成功，你的用户名是 ' + r.username + (r.bonus ? '，已赠送 $' + r.bonus + ' 体验额度' : ''), type: 'ok' });
    }, function (err) {
      btn.disabled = false;
      setMsg(msg, err && err.message && !err.name ? err.message : passkeyError(err), 'error');
    });
  });

  function fmtDate(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }
  function loadPasskeys() {
    var list = $('passkey-list');
    $('btn-passkey-add').hidden = !passkeyOk;
    api('GET', 'passkeys').then(function (r) {
      if (!r.ok) return;
      list.textContent = '';
      if (!r.passkeys.length) {
        var e = document.createElement('li');
        e.className = 'empty';
        e.textContent = passkeyOk ? '还没有通行密钥' : '这个浏览器不支持通行密钥';
        list.appendChild(e);
      }
      r.passkeys.forEach(function (k) {
        var li = document.createElement('li');
        var info = document.createElement('div');
        info.textContent = k.name || '通行密钥';
        var sub = document.createElement('small');
        sub.textContent = '添加于 ' + fmtDate(k.created_at) + (k.last_used_at ? ' · 上次使用 ' + fmtDate(k.last_used_at) : '');
        info.appendChild(sub);
        var del = document.createElement('button');
        del.type = 'button'; del.className = 'link'; del.textContent = '删除';
        del.addEventListener('click', function () {
          if (!confirm('删除「' + info.firstChild.textContent + '」？删除后这台设备就不能用它登录了。')) return;
          api('DELETE', 'passkeys/' + k.id).then(function (d) {
            if (!d.ok) { setMsg($('passkey-msg'), d.error, 'error'); return; }
            loadPasskeys();
          });
        });
        li.appendChild(info); li.appendChild(del);
        list.appendChild(li);
      });
      // Passkey-only accounts have no password to change.
      var noPw = !!r.passwordless;
      $('form-password').hidden = noPw;
      $('pw-lede').textContent = noPw ? '你的账号是用通行密钥注册的，没有密码。' : '输入当前密码，设置新密码';
    });
  }

  $('btn-passkey-add').addEventListener('click', function () {
    var btn = this, msg = $('passkey-msg');
    setMsg(msg, '', '');
    btn.disabled = true;
    api('POST', 'passkey/register/options', {}).then(function (r) {
      if (!r.ok) throw { message: r.error };
      return createPasskey(r);
    }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) { setMsg(msg, r.error, 'error'); return; }
      setMsg(msg, '已添加，下次可以直接用指纹 / 面容登录', 'ok');
      loadPasskeys();
    }, function (err) {
      btn.disabled = false;
      setMsg(msg, err && err.message && !err.name ? err.message : passkeyError(err), 'error');
    });
  });

  $('btn-logout').addEventListener('click', function () {
    api('POST', 'logout', {}).then(function () {
      currentUser = '';
      show('login', { text: '已登出', type: 'ok' });
    });
  });

  show('login');

  // Third-party sign-in: show a button per configured provider; explain failures sent back by the server.
  var PROVIDER_LABEL = { google: 'Google', microsoft: 'Microsoft', github: 'GitHub', gitee: 'Gitee', discord: 'Discord', linuxdo: 'LINUX DO', huggingface: 'Hugging Face', slack: 'Slack' };
  api('GET', 'channels').then(function (r) {
    if (!r.ok) return;
    var any = false;
    var btns = document.querySelectorAll('.oauth-btn');
    for (var i = 0; i < btns.length; i++) {
      var on = !!r[btns[i].getAttribute('data-provider')];
      btns[i].hidden = !on;
      any = any || on;
    }
    var boxes = document.querySelectorAll('.oauth');
    for (var j = 0; j < boxes.length; j++) boxes[j].hidden = !any;
  });
  var loginError = new URLSearchParams(location.search).get('login_error');
  if (loginError) {
    var parts = loginError.split('_');
    var label = PROVIDER_LABEL[parts[0]] || '第三方';
    var reasons = {
      cancelled: '已取消 ' + label + ' 登录',
      state: label + ' 登录已过期，请再试一次',
      failed: label + ' 登录失败，请稍后再试',
      disabled: label + ' 登录暂未开通'
    };
    setMsg($('login-msg'), reasons[parts[1]] || '登录失败，请再试一次', 'error');
    history.replaceState(null, '', location.pathname);
  }
  api('GET', 'me').then(function (r) { if (r.ok) signedIn(r.username); });
})();
