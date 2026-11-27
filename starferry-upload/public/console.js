// Console after sign-in: usage, API keys, playground, docs.
(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }
  var models = [];
  var limits = null;
  var days = 7;
  var chat = [];       // OpenAI-format history for the playground
  var inflight = null; // AbortController of the running playground request

  function api(method, path, body) {
    var opts = { method: method, credentials: 'same-origin', headers: {} };
    if (body) { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch('/api/' + path, opts)
      .then(function (r) { return r.json().catch(function () { return { ok: false, error: '服务器响应异常' }; }); })
      .catch(function () { return { ok: false, error: '网络错误，请检查网络后重试' }; });
  }

  // ---------- formatting ----------
  function fmtInt(n) { return (n || 0).toLocaleString('en-US'); }
  function fmtCost(micros) {
    if (micros == null) return '—';
    var usd = micros / 1e6;
    return '$' + (usd >= 1 ? usd.toFixed(2) : usd >= 0.01 ? usd.toFixed(3) : usd.toFixed(5));
  }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function fmtDay(ts) {
    // Days are reported as UTC+8 midnights; show that calendar date.
    var d = new Date(ts + 8 * 3600e3);
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }
  function price(m) {
    if (m.input == null) return '<span class="dim">未设置</span>';
    return '$' + m.input + ' / $' + m.output;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Renders a table. cols: [{ h: header, num: bool, v: fn(row) -> html string }]
  function table(el, cols, rows, empty) {
    var html = '<thead><tr>' + cols.map(function (c) { return '<th' + (c.num ? ' class="num"' : '') + '>' + c.h + '</th>'; }).join('') + '</tr></thead><tbody>';
    if (!rows.length) html += '<tr><td class="empty" colspan="' + cols.length + '">' + (empty || '暂无数据') + '</td></tr>';
    rows.forEach(function (r) {
      html += '<tr>' + cols.map(function (c) { return '<td' + (c.num ? ' class="num"' : '') + '>' + c.v(r) + '</td>'; }).join('') + '</tr>';
    });
    el.innerHTML = html + '</tbody>';
  }

  var AGG_COLS = [
    { h: '调用', num: true, v: function (r) { return fmtInt(r.calls) + (r.errors ? ' <span class="bad">(' + r.errors + ' 失败)</span>' : ''); } },
    { h: '输入 tokens', num: true, v: function (r) { return fmtInt(r.prompt); } },
    { h: '输出 tokens', num: true, v: function (r) { return fmtInt(r.completion); } },
    { h: '费用', num: true, v: function (r) { return fmtCost(r.cost) + (r.unpriced ? ' <span class="dim">+' + r.unpriced + ' 次未计价</span>' : ''); } }
  ];

  // ---------- usage ----------
  function loadUsage() {
    api('GET', 'usage?days=' + days).then(function (r) {
      if (!r.ok) { setHomeMsg(r.error); return; }
      var t = r.total || {};
      $('st-calls').textContent = fmtInt(t.calls);
      $('st-errors').textContent = t.errors ? t.errors + ' 次失败' : '';
      $('st-prompt').textContent = fmtInt(t.prompt);
      $('st-completion').textContent = fmtInt(t.completion);
      $('st-cost').textContent = fmtCost(t.cost || 0);
      $('st-unpriced').textContent = t.unpriced ? t.unpriced + ' 次调用的模型未设置价格' : '';
      table($('tbl-day'), [{ h: '日期', v: function (x) { return fmtDay(x.day); } }].concat(AGG_COLS), r.byDay.slice().reverse());
      table($('tbl-model'), [{ h: '模型', v: function (x) { return '<code>' + esc(x.model) + '</code>'; } }].concat(AGG_COLS), r.byModel);
      table($('tbl-key'), [{ h: 'Key', v: function (x) { return esc(x.name); } }].concat(AGG_COLS), r.byKey);
      table($('tbl-recent'), [
        { h: '时间', v: function (x) { return fmtTime(x.ts); } },
        { h: '模型', v: function (x) { return '<code>' + esc(x.model) + '</code>'; } },
        { h: '来源', v: function (x) { return x.source === 'playground' ? '在线调试' : 'API'; } },
        { h: '输入 / 输出', num: true, v: function (x) { return fmtInt(x.prompt_tokens) + ' / ' + fmtInt(x.completion_tokens); } },
        { h: '费用', num: true, v: function (x) { return fmtCost(x.cost); } },
        { h: '耗时', num: true, v: function (x) { return (x.latency_ms / 1000).toFixed(1) + 's'; } },
        { h: '状态', v: function (x) { return x.status < 400 ? '成功' : '<span class="bad">失败 ' + x.status + '</span>'; } }
      ], r.recent, '还没有调用记录。去「API Keys」创建一个 Key，或在「对话调试」里试试。');
    });
  }

  // ---------- keys ----------
  function loadKeys() {
    api('GET', 'keys').then(function (r) {
      if (!r.ok) { setMsg($('key-msg'), r.error, 'error'); return; }
      table($('tbl-keys'), [
        { h: '名称', v: function (k) { return esc(k.name); } },
        { h: 'Key', v: function (k) { return '<code>' + esc(k.prefix) + '</code>'; } },
        { h: '创建时间', v: function (k) { return fmtTime(k.created_at); } },
        { h: '最后使用', v: function (k) { return k.last_used_at ? fmtTime(k.last_used_at) : '<span class="dim">从未</span>'; } },
        { h: '', num: true, v: function (k) { return '<button type="button" class="link" data-del="' + k.id + '" data-name="' + esc(k.name) + '">删除</button>'; } }
      ], r.keys, '还没有 Key，在上面创建一个。');
    });
  }

  $('form-key').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = this.querySelector('button');
    btn.disabled = true;
    setMsg($('key-msg'), '', '');
    api('POST', 'keys', { name: $('key-name').value }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) { setMsg($('key-msg'), r.error, 'error'); return; }
      $('key-name').value = '';
      $('key-new-value').textContent = r.key;
      $('key-new').hidden = false;
      loadKeys();
    });
  });

  $('tbl-keys').addEventListener('click', function (e) {
    var b = e.target.closest('[data-del]');
    if (!b) return;
    if (!confirm('删除 Key「' + b.getAttribute('data-name') + '」？删除后用它的程序会立刻无法调用，且不能恢复。')) return;
    api('DELETE', 'keys/' + b.getAttribute('data-del')).then(function (r) {
      if (!r.ok) { setMsg($('key-msg'), r.error, 'error'); return; }
      setMsg($('key-msg'), '已删除', 'ok');
      loadKeys();
    });
  });

  // ---------- copy buttons ----------
  function copy(text, btn) {
    var done = function () { var t = btn.textContent; btn.textContent = '已复制'; setTimeout(function () { btn.textContent = t; }, 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    else { fallbackCopy(text); done(); }
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    return ok;
  }
  // New key: copy it, then remove it from the page at once (it is shown only this one time).
  // If the clipboard write fails the box stays, so the key is not lost.
  $('btn-copy-key').addEventListener('click', function () {
    var key = $('key-new-value').textContent;
    function closeBox() {
      $('key-new').hidden = true;
      $('key-new-value').textContent = '';
      setMsg($('key-msg'), 'Key 已复制到剪贴板，请粘贴到要用的地方保存好', 'ok');
    }
    function failed() { setMsg($('key-msg'), '复制失败，请手动选中上面的 Key 复制', 'error'); }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(key).then(closeBox, function () { fallbackCopy(key) ? closeBox() : failed(); });
    } else {
      fallbackCopy(key) ? closeBox() : failed();
    }
  });
  document.querySelectorAll('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () { copy($(b.getAttribute('data-copy')).textContent, b); });
  });

  // ---------- models + docs ----------
  function loadModels() {
    return api('GET', 'models').then(function (r) {
      if (!r.ok) return;
      models = r.models;
      limits = r.limits;
      var sel = $('play-model');
      var keep = sel.value;
      sel.innerHTML = '';
      models.forEach(function (m) {
        var o = document.createElement('option');
        o.value = m.id;
        o.textContent = m.label + (m.enabled ? '' : '（未开通）');
        o.disabled = !m.enabled;
        sel.appendChild(o);
      });
      var firstOn = models.filter(function (m) { return m.enabled; })[0];
      if (!firstOn) {
        var none = document.createElement('option');
        none.value = '';
        none.textContent = '上游渠道未开通';
        sel.insertBefore(none, sel.firstChild);
      }
      sel.value = keep && models.some(function (m) { return m.id === keep && m.enabled; }) ? keep : (firstOn ? firstOn.id : '');
      table($('tbl-models'), [
        { h: '模型名（model 参数）', v: function (m) { return '<code>' + esc(m.id) + '</code>'; } },
        { h: '名称', v: function (m) { return esc(m.label); } },
        { h: '价格（每百万 tokens 输入 / 输出）', v: price },
        { h: '状态', v: function (m) { return m.enabled ? '可用' : '<span class="dim">未开通</span>'; } }
      ], models);
      renderDocs();
    });
  }

  function renderDocs() {
    var base = location.origin + '/v1';
    var m = (models.filter(function (x) { return x.enabled; })[0] || models[0] || { id: 'claude-opus-5-5' }).id;
    $('doc-base').textContent = base;
    $('doc-curl').textContent =
      'curl ' + base + '/chat/completions \\\n' +
      '  -H "Authorization: Bearer sk-relay-你的Key" \\\n' +
      '  -H "Content-Type: application/json" \\\n' +
      '  -d \'{\n' +
      '    "model": "' + m + '",\n' +
      '    "messages": [{"role": "user", "content": "你好"}]\n' +
      '  }\'';
    $('doc-py').textContent =
      'from openai import OpenAI\n\n' +
      'client = OpenAI(\n' +
      '    base_url="' + base + '",\n' +
      '    api_key="sk-relay-你的Key",\n' +
      ')\n\n' +
      'resp = client.chat.completions.create(\n' +
      '    model="' + m + '",\n' +
      '    messages=[{"role": "user", "content": "你好"}],\n' +
      ')\n' +
      'print(resp.choices[0].message.content)';
    $('doc-codex').textContent =
      'model_provider = "relay"\n' +
      'model = "' + m + '"\n\n' +
      '[model_providers.relay]\n' +
      'name = "Relay"\n' +
      'base_url = "' + base + '"\n' +
      'wire_api = "responses"\n' +
      'requires_openai_auth = true\n' +
      'supports_websockets = false\n' +
      'model_catalog_url = "' + base + '/models"';
    $('doc-cc-base').textContent = location.origin;
    $('doc-claude').textContent = JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: location.origin,
        ANTHROPIC_AUTH_TOKEN: 'sk-relay-你的Key',
        ANTHROPIC_MODEL: 'relay-chat[1m]',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'relay-reasoner[1m]',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'relay-chat[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'relay-chat[1m]',
        CLAUDE_CODE_SUBAGENT_MODEL: 'relay-chat[1m]'
      }
    }, null, 2);
    var L = limits || {};
    $('doc-limits').innerHTML = [
      '按用量从账户余额扣费，价格见上方「可用模型」表；余额用完后需充值或使用兑换码',
      '新注册账号赠送 $' + (L.signupBonusUsd != null ? L.signupBonusUsd : 5) + ' 余额',
      '每个 Key 每分钟最多 ' + (L.keyRpm || 60) + ' 次请求（兑换码可解除）',
      '支持三种格式：Chat Completions（/v1/chat/completions）、Responses（/v1/responses，Codex 用）、Claude Messages（/v1/messages，Claude Code 用），都含流式输出和工具调用',
      'Key 可以放在 Authorization: Bearer 或 x-api-key 请求头里；接口地址写不写 /v1 都可以',
      '部分模型暂不支持 tools / function calling'
    ].map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
  }

  // ---------- playground ----------
  function bubble(role, text) {
    var empty = $('play-log').querySelector('.chat-empty');
    if (empty) empty.remove();
    var b = document.createElement('div');
    b.className = 'bubble ' + role;
    b.textContent = text;
    $('play-log').appendChild(b);
    $('play-log').scrollTop = $('play-log').scrollHeight;
    return b;
  }

  function setSending(on) {
    $('play-send').textContent = on ? '停止' : '发送';
    $('play-send').classList.toggle('stopping', on);
  }

  function send() {
    if (inflight) { inflight.abort(); return; }
    var text = $('play-input').value.trim();
    var model = $('play-model').value;
    if (!text) return;
    if (!model) { bubble('error', '没有可用的模型：上游渠道还没开通。'); return; }
    $('play-input').value = '';
    chat.push({ role: 'user', content: text });
    bubble('user', text);
    var out = bubble('assistant typing', '');
    var reply = '';
    var t0 = Date.now();
    inflight = new AbortController();
    setSending(true);

    fetch('/api/playground', {
      method: 'POST', credentials: 'same-origin', signal: inflight.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: model, messages: chat, reasoning_effort: $('play-effort').value || undefined })
    }).then(function (res) {
      var ct = res.headers.get('content-type') || '';
      if (!res.ok || ct.indexOf('text/event-stream') === -1) {
        return res.json().catch(function () { return {}; }).then(function (j) {
          var e = new Error((j.error && (j.error.message || j.error)) || ('请求失败（' + res.status + '）'));
          e.noBalance = res.status === 402 || (j.error && j.error.code === 'insufficient_balance');
          throw e;
        });
      }
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      var streamErr = null;
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) return;
          buf += dec.decode(r.value, { stream: true });
          var lines = buf.split('\n');
          buf = lines.pop();
          lines.forEach(function (line) {
            if (line.indexOf('data:') !== 0) return;
            var data = line.slice(5).trim();
            if (data === '[DONE]') return;
            try {
              var j = JSON.parse(data);
              if (j.error) { streamErr = j.error.message || '流式输出出错'; return; }
              var d = j.choices && j.choices[0] && j.choices[0].delta;
              if (d && d.content) {
                reply += d.content;
                out.textContent = reply;
                $('play-log').scrollTop = $('play-log').scrollHeight;
              }
            } catch (e) {}
          });
          return pump();
        });
      }
      return pump().then(function () { if (streamErr) throw new Error(streamErr); });
    }).then(function () {
      out.classList.remove('typing');
      if (!reply) out.textContent = '（空回复）';
      var meta = document.createElement('small');
      meta.textContent = model + ' · ' + ((Date.now() - t0) / 1000).toFixed(1) + 's';
      out.appendChild(meta);
      chat.push({ role: 'assistant', content: reply });
    }).catch(function (err) {
      out.classList.remove('typing');
      if (err.name === 'AbortError') {
        if (reply) { chat.push({ role: 'assistant', content: reply }); var s = document.createElement('small'); s.textContent = '已停止'; out.appendChild(s); }
        else { out.remove(); chat.pop(); }
      } else {
        if (!reply) { out.remove(); chat.pop(); }
        if (err.noBalance) {
          var b = bubble('error', '您的额度已用完，需要充值后才能继续使用。');
          var go = document.createElement('button');
          go.type = 'button'; go.className = 'topup-go'; go.textContent = '去充值';
          b.appendChild(go);
        } else bubble('error', err.message);
      }
    }).then(function () {
      inflight = null;
      setSending(false);
      loadQuota(); // the balance may have just run out
    });
  }

  $('form-play').addEventListener('submit', function (e) { e.preventDefault(); send(); });
  $('play-input').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  $('play-clear').addEventListener('click', function () {
    if (inflight) inflight.abort();
    chat = [];
    $('play-log').innerHTML = '<p class="chat-empty">对话已清空。</p>';
  });

  // ---------- quota + redeem ----------
  function loadQuota() {
    return api('GET', 'quota').then(function (r) {
      if (!r.ok) return;
      $('low-balance').hidden = !!r.isAdmin || r.balance > 0;
      $('q-balance').textContent = '$' + (r.balance / 1e6).toFixed(2);
      $('q-balance-sub').textContent = r.isAdmin ? '管理员账号调用不扣费' : (r.balance > 0 ? '每次调用按用量从余额扣费' : '余额不足，充值或兑换后才能调用');
      $('q-spent').textContent = fmtCost(r.spentToday || 0);
      $('q-spent-sub').textContent = fmtInt(r.tokensToday) + ' tokens，北京时间 0 点重置';
      $('pm-mock-wrap').hidden = !r.isAdmin;
      $('btn-topup').disabled = !r.isAdmin;
      $('btn-topup').title = r.isAdmin ? '' : '在线支付即将开通';
      $('q-rpm').textContent = r.unlimitedRpm ? '不限' : r.keyRpm + ' 次/分钟';
      $('q-rpm-sub').textContent = r.unlimitedRpm ? '已通过兑换码解除' : '可通过兑换码解除';
      $('panel-admin').dataset.allowed = r.isAdmin ? '1' : '';
      document.querySelector('.ctab[data-panel=admin]').hidden = !r.isAdmin;
    });
  }

  $('form-redeem').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = this.querySelector('button');
    var code = $('redeem-code').value.trim();
    if (!code) { setMsg($('redeem-msg'), '请输入兑换码', 'error'); return; }
    btn.disabled = true;
    api('POST', 'redeem', { code: code }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) { setMsg($('redeem-msg'), r.error, 'error'); return; }
      $('redeem-code').value = '';
      var parts = [];
      if (r.amount) parts.push('余额 +$' + r.amount.toFixed(2));
      if (r.unlimitedRpm) parts.push('已解除每分钟次数限制');
      setMsg($('redeem-msg'), '兑换成功：' + parts.join('，'), 'ok');
      loadQuota();
    });
  });

  // ---------- top-up ----------
  var topupAmount = 5;
  document.querySelectorAll('#topup-amounts .seg-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      topupAmount = +b.getAttribute('data-amount');
      document.querySelectorAll('#topup-amounts .seg-btn').forEach(function (x) { x.classList.toggle('active', x === b); });
    });
  });
  $('btn-topup').addEventListener('click', function () {
    var btn = this;
    var pm = document.querySelector('input[name=pm]:checked');
    btn.disabled = true;
    api('POST', 'pay/create', { amount: topupAmount, provider: pm ? pm.value : 'mock' }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) { setMsg($('topup-msg'), r.error, 'error'); return; }
      location.href = r.checkoutUrl;
    });
  });

  function loadOrders() {
    api('GET', 'pay/orders').then(function (r) {
      if (!r.ok) return;
      var label = { pending: '待支付', paid: '<span style="color:var(--ok)">已到账</span>', cancelled: '<span class="dim">已取消</span>' };
      table($('tbl-orders'), [
        { h: '时间', v: function (o) { return fmtTime(o.created_at); } },
        { h: '金额', num: true, v: function (o) { return '$' + o.amount.toFixed(2); } },
        { h: '方式', v: function (o) { return o.provider === 'mock' ? '模拟支付' : esc(o.provider); } },
        { h: '状态', v: function (o) { return label[o.status] || esc(o.status); } }
      ], r.orders, '还没有充值记录。');
    });
  }

  // Back from the checkout page (?topup=paid / cancelled).
  var topupResult = new URLSearchParams(location.search).get('topup');
  if (topupResult) history.replaceState(null, '', location.pathname);

  // ---------- admin: redemption codes ----------
  function loadCodes() {
    api('GET', 'admin/codes').then(function (r) {
      if (!r.ok) { setMsg($('codes-msg'), r.error, 'error'); return; }
      table($('tbl-codes'), [
        { h: '兑换码', v: function (c) { return '<code>' + esc(c.code) + '</code>'; } },
        { h: '余额', num: true, v: function (c) { return c.amount ? '$' + c.amount.toFixed(2) : '<span class="dim">—</span>'; } },
        { h: '解除限速', v: function (c) { return c.unlimited_rpm ? '是' : '<span class="dim">否</span>'; } },
        { h: '已兑换', num: true, v: function (c) { return c.uses + ' / ' + c.max_uses; } },
        { h: '备注', v: function (c) { return esc(c.note || ''); } },
        { h: '生成时间', v: function (c) { return fmtTime(c.created_at); } },
        { h: '', num: true, v: function (c) {
          if (c.disabled_at) return '<span class="dim">已停用</span>';
          if (c.uses >= c.max_uses) return '<span class="dim">已用完</span>';
          return '<button type="button" class="link" data-disable="' + esc(c.code) + '">停用</button>';
        } }
      ], r.codes, '还没有生成过兑换码。');
    });
  }

  $('form-codes').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = this.querySelector('button');
    btn.disabled = true;
    setMsg($('codes-msg'), '', '');
    api('POST', 'admin/codes', {
      amount: $('code-amount').value,
      maxUses: $('code-uses').value,
      count: $('code-count').value,
      note: $('code-note').value,
      unlimitedRpm: $('code-rpm').checked
    }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) { setMsg($('codes-msg'), r.error, 'error'); return; }
      $('codes-new-list').textContent = r.codes.join('\n');
      $('codes-new-uses').textContent = r.maxUses;
      $('codes-new').hidden = false;
      loadCodes();
    });
  });
  $('btn-copy-codes').addEventListener('click', function () { copy($('codes-new-list').textContent, this); });
  $('tbl-codes').addEventListener('click', function (e) {
    var b = e.target.closest('[data-disable]');
    if (!b || !confirm('停用兑换码 ' + b.getAttribute('data-disable') + '？停用后不能再兑换（已兑换的不受影响）。')) return;
    api('POST', 'admin/codes/disable', { code: b.getAttribute('data-disable') }).then(function (r) {
      if (!r.ok) { setMsg($('codes-msg'), r.error, 'error'); return; }
      loadCodes();
    });
  });

  // ---------- tabs ----------
  var current = 'usage';
  function openPanel(name) {
    current = name;
    document.querySelectorAll('.ctab').forEach(function (t) {
      var on = t.getAttribute('data-panel') === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    ['usage', 'quota', 'keys', 'play', 'docs', 'admin'].forEach(function (p) { $('panel-' + p).hidden = p !== name; });
    if (name === 'quota') { loadQuota(); loadOrders(); }
    if (name === 'admin') loadCodes();
    if (name === 'usage') loadUsage();
    if (name === 'keys') loadKeys();
    if (name === 'play') $('play-input').focus();
  }
  document.querySelectorAll('.ctab').forEach(function (t) {
    t.addEventListener('click', function () { openPanel(t.getAttribute('data-panel')); });
  });
  // "去充值" buttons (balance banner + playground error) jump to the 额度 tab.
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('.topup-go')) openPanel('quota');
  });
  document.querySelectorAll('#panel-usage .seg-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      days = +b.getAttribute('data-days');
      document.querySelectorAll('#panel-usage .seg-btn').forEach(function (x) { x.classList.toggle('active', x === b); });
      loadUsage();
    });
  });

  function setMsg(el, text, kind) { el.textContent = text; el.className = 'msg' + (kind ? ' ' + kind : ''); }
  function setHomeMsg(text) { setMsg($('home-msg'), text, 'error'); }

  window.relayConsole = {
    open: function () {
      loadModels();
      if (topupResult) current = 'quota';
      loadQuota(); // also reveals the 兑换码 tab for admins
      openPanel(current);
      if (topupResult) {
        setMsg($('topup-msg'), topupResult === 'paid' ? '充值成功，余额已到账' : '已取消充值', topupResult === 'paid' ? 'ok' : 'error');
        topupResult = null;
      }
    },
    reset: function () {
      if (inflight) inflight.abort();
      chat = [];
      current = 'usage';
      $('low-balance').hidden = true;
      document.querySelector('.ctab[data-panel=admin]').hidden = true;
      $('codes-new').hidden = true;
      $('codes-new-list').textContent = '';
      setMsg($('redeem-msg'), '', '');
      $('key-new').hidden = true;
      $('key-new-value').textContent = '';
      $('play-log').innerHTML = '<p class="chat-empty">选一个模型，发条消息试试。这里的调用也会计入用量。</p>';
    }
  };
})();
