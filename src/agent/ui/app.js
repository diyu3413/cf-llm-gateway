// 后台前端。写成一个函数，构建时用 Function.prototype.toString() 内联进 HTML，
// 这样这里可以正常用模板字符串，不需要满屏转义。组件与设计令牌和
// cf-llm-gateway 同源，视觉上两套面板是一家人。
//
// 会话流走 WebSocket（/ws?session=id，DO 可休眠式），WS 连不上时退回 REST
// 整段拉取。流式增量用 textContent 追加而不是 innerHTML +=，避免长回答时反复解析。

export function uiApp() {
  // 独立部署 BASE=''；合并部署挂在网关的 /agent 下，所有接口调用都带前缀
  var BASE = (document.body.dataset && document.body.dataset.base) || '';
  var EMBEDDED = Boolean(document.body.dataset && document.body.dataset.embedded === '1');
  var S = {
    authed: false, hasPassword: true,
    settings: null, settingsLoading: true, settingsError: '', defaults: {},
    embedded: EMBEDDED, models: [], defaultModel: '',
    sessionModels: new Map(), settingsSaving: false,
    sessions: [], sessionsLoading: false, sessionsError: '', tab: 'chat',
    sessCollapsed: false,
    cur: null, // 当前会话 { id, ws, wsOk, busy, streamEl, toolCard, history }
    files: [],
  };

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var root = $('#root');
  // markdown 渲染器由 html.js 内联成全局 mdRender；桩环境/异常时退化为转义纯文本
  var md = typeof mdRender === 'function' ? mdRender : function (s) { return esc(s); };

  // ---------- 图标（手写 24x24 描边 SVG，与网关同一套风格） ----------

  var ICONS = {
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    refresh: '<path d="M20.5 12a8.5 8.5 0 1 1-2.5-6"/><path d="M18 6l-.9-3.4M18 6l-3.4-.9"/>',
    logout: '<path d="M9 4H5.5A1.5 1.5 0 0 0 4 5.5v13A1.5 1.5 0 0 0 5.5 20H9"/><path d="M16 8l4 4-4 4M20 12H9"/>',
    back: '<path d="M20 12H5M11 6l-6 6 6 6"/>',
    moon: '<path d="M20 13.5A8.5 8.5 0 1 1 10.5 4a7 7 0 0 0 9.5 9.5Z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4M2.5 12h2"/>',
    chat: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v10a1.5 1.5 0 0 1-1.5 1.5H9l-4.6 3.6c-.5.4-.9.2-.9-.4V5.5Z"/><path d="M8 9h8M8 12.5h5"/>',
    image: '<rect x="4" y="4" width="16" height="16" rx="2"/><circle cx="9" cy="9" r="1.2"/><path d="m4 17 4.5-4.5L12 16l3-3 5 5"/>',
    folder: '<path d="M4 7a2 2 0 0 1 2-2h3.2l2 2.4H18a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7Z"/>',
    tune: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.6"/><circle cx="8" cy="17" r="2.6"/>',
    send: '<path d="M4.5 11.4 19 5.2c.6-.3 1.2.3 1 .9l-5 13.6c-.2.6-1.1.6-1.3-.1l-1.6-5.1a1 1 0 0 0-.7-.7l-6.8-1.2c-.7-.1-.7-1 -.1-1.2Z"/><path d="M11.5 13.5 19 5.5"/>',
    stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M4 7h16"/><path d="M9.5 7V5.5A1.5 1.5 0 0 1 11 4h2a1.5 1.5 0 0 1 1.5 1.5V7"/><path d="M6.5 7l.9 12.1A1.5 1.5 0 0 0 8.9 20.5h6.2a1.5 1.5 0 0 0 1.5-1.4L17.5 7"/>',
    search: '<circle cx="11" cy="11" r="6.2"/><path d="M15.6 15.6 21 21"/>',
    edit: '<path d="M4 20h4L19 9a2.12 2.12 0 0 0-3-3L5 17v3Z"/><path d="M14.5 6.5l3 3"/>',
    upload: '<path d="M12 16V5M7.5 9 12 4.5 16.5 9"/><path d="M5 16.5V18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1.5"/>',
    bolt: '<path d="M13 2.5 5.5 13.5H11l-1 8 7.5-11H12l1-8Z"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
    doc: '<path d="M7 3.5h7L19 8.5V19a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 6 19V5A1.5 1.5 0 0 1 7.5 3.5Z"/><path d="M13.5 3.5V9H19"/>',
    download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 18.5h14"/>',
    mark: '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.2v3.4M12 18.4v3.4M2.2 12h3.4M18.4 12h3.4"/><path d="M5.1 5.1l2.4 2.4M16.5 16.5l2.4 2.4M18.9 5.1l-2.4 2.4M7.5 16.5l-2.4 2.4"/>',
  };

  function svg(name, cls) {
    return '<svg class="i' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
  }

  // ---------- 工具 ----------

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function when(ts) {
    if (!ts) return '';
    try {
      var d = new Date(Number(ts));
      var today = new Date();
      return d.toDateString() === today.toDateString()
        ? d.toTimeString().slice(0, 5)
        : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.toTimeString().slice(0, 5);
    } catch (e) { return ''; }
  }

  function humanSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }

  var activeDialog = null;
  var dialogSeq = 0;
  var viewSeq = 0;
  var previewRequest = 0;
  var composerObserver = null;
  var reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');

  // CSS 令牌决定等待时长；没有动画/减少动态效果时立即完成。
  function afterMotion(el, done) {
    var timer, cancelled = false;
    function finish(e) {
      if (e && (e.target !== el || e.pseudoElement)) return;
      if (cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      el.removeEventListener('animationend', finish);
      done();
    }
    var style = window.getComputedStyle && window.getComputedStyle(el);
    var seconds = function (value) { return parseFloat(value) * (String(value).trim().endsWith('ms') ? 1 : 1000) || 0; };
    var duration = style ? seconds(style.animationDuration) + seconds(style.animationDelay) : 0;
    if ((reducedMotion && reducedMotion.matches) || !duration) finish();
    else {
      el.addEventListener('animationend', finish);
      timer = setTimeout(finish, duration + 50);
    }
    return function () {
      cancelled = true;
      clearTimeout(timer);
      el.removeEventListener('animationend', finish);
    };
  }

  function enter(el) {
    if (el._enterCancel) el._enterCancel();
    el.classList.remove('enter');
    if (reducedMotion && reducedMotion.matches) return;
    void el.offsetWidth;
    el.classList.add('enter');
    el._enterCancel = afterMotion(el, function () { el.classList.remove('enter'); });
  }

  function focusBack(el) {
    if (el && el.isConnected && !el.disabled && !el.closest('[inert],[hidden]')) el.focus();
    else {
      // 桌面顶栏会话按钮已隐藏，焦点回退走左下角 railfoot；移动端回菜单入口
      var fallback = S.tab === 'chat'
        ? ($(mobileDrawers && mobileDrawers.matches ? '#menuBtn' : '#sessRail') || $('#sessBtn'))
        : $('.navitem[aria-current="page"]');
      if (fallback) fallback.focus();
    }
  }

  // 原生 showModal 使用 top layer，不受 pane 动画或抽屉 z-index 影响。
  function dialog(opts) {
    if (activeDialog) activeDialog.dismiss(null, true, false);
    var opener = opts.opener || document.activeElement;
    var dlg = document.createElement('dialog');
    var titleId = 'dialog-title-' + (++dialogSeq);
    dlg.setAttribute('aria-labelledby', titleId);
    dlg.setAttribute('aria-modal', 'true');
    dlg.tabIndex = -1;
    dlg.innerHTML = '<div class="dialog-head"><h3 class="title-l" id="' + titleId + '">' + esc(opts.title) + '</h3>' +
      '<button class="icon dialog-close" aria-label="关闭对话框">' + svg('close') + '</button></div>' +
      '<div class="dialog-body">' + (opts.body || '') + '</div>' +
      '<div class="dialog-status" role="status" aria-live="polite" hidden></div>' +
      '<div class="actions">' + (opts.actions || '') + '</div>';
    var closing = false, closed = false, cancelMotion;
    var result;
    var promise = new Promise(function (resolve) { result = resolve; });
    function finish(value, restore) {
      if (closed) return;
      closed = true;
      if (cancelMotion) cancelMotion();
      if (activeDialog === dlg) { activeDialog = null; document.body.classList.remove('dialog-open'); }
      dlg.close();
      dlg.remove();
      if (restore !== false) focusBack(opener);
      result(value);
    }
    dlg.dismiss = function (value, immediate, restore) {
      if (closed) return;
      if (immediate) { finish(value, restore); return; }
      if (closing) return;
      closing = true;
      dlg.classList.add('leaving');
      cancelMotion = afterMotion(dlg, function () { finish(value, restore); });
    };
    dlg.addEventListener('cancel', function (e) { e.preventDefault(); dlg.dismiss(null); });
    dlg.addEventListener('close', function () { finish(null); });
    dlg.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dlg.dismiss(null); return; }
      if (e.key !== 'Tab') return;
      var els = Array.from(dlg.querySelectorAll('button,input,select,textarea,a[href],[tabindex]')).filter(function (el) {
        return !el.disabled && el.tabIndex >= 0 && !el.hidden && el.getClientRects().length && !el.closest('[hidden],[inert]');
      });
      var first = els[0], last = els[els.length - 1];
      if (!first) { e.preventDefault(); dlg.focus(); }
      else if (e.shiftKey && (document.activeElement === first || document.activeElement === dlg)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || document.activeElement === dlg)) { e.preventDefault(); first.focus(); }
    });
    $('.dialog-close', dlg).onclick = function () { dlg.dismiss(null); };
    document.body.appendChild(dlg);
    activeDialog = dlg;
    document.body.classList.add('dialog-open');
    if (opts.bind) opts.bind(dlg);
    dlg.showModal();
    var initial = opts.initial && $(opts.initial, dlg);
    (initial || $('.dialog-close', dlg)).focus();
    return { el: dlg, result: promise };
  }

  async function ask(title, message, opener, value) {
    var input = value !== undefined;
    var d = dialog({
      title: title, opener: opener,
      body: '<p class="body-m" id="dialog-description">' + esc(message) + '</p>' +
        (input ? '<div class="field"><label for="dialog-input">工作区路径</label><input id="dialog-input" value="' + esc(value) + '" required></div>' : ''),
      actions: '<button class="btn text" id="dialog-cancel">取消</button><button class="btn ' + (input ? '' : 'danger') + '" id="dialog-accept">' + (input ? '上传' : '删除') + '</button>',
      initial: input ? '#dialog-input' : '#dialog-cancel',
      bind: function (dlg) {
        dlg.setAttribute('aria-describedby', 'dialog-description');
        $('#dialog-cancel', dlg).onclick = function () { dlg.dismiss(null); };
        var accept = function () {
          var field = input && $('#dialog-input', dlg);
          if (field && !field.value.trim()) { field.value = ''; field.focus(); field.reportValidity(); return; }
          dlg.dismiss(field ? field.value.trim() : true);
        };
        $('#dialog-accept', dlg).onclick = accept;
        if (input) $('#dialog-input', dlg).onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); accept(); } };
      },
    });
    return d.result;
  }

  function showSnack(el, msg, ms) {
    clearTimeout(el._t);
    if (el._exitCancel) el._exitCancel();
    el.classList.remove('leaving');
    if (!el._snackReady) {
      el.innerHTML = '<span class="snack-text"></span><button class="icon snack-close" aria-label="关闭提示">' + svg('close') + '</button>';
      el._snackReady = true;
    }
    $('.snack-text', el).textContent = msg;
    el.hidden = false;
    el.classList.add('on');
    function dismiss() {
      clearTimeout(el._t);
      if (el.contains(document.activeElement)) {
        if (activeDialog) $('.dialog-close', activeDialog).focus(); else focusBack(null);
      }
      el.classList.add('leaving');
      el._exitCancel = afterMotion(el, function () { el.hidden = true; el.classList.remove('on', 'leaving'); });
    }
    function resume() { clearTimeout(el._t); el._t = setTimeout(dismiss, ms || 6000); }
    $('.snack-close', el).onclick = dismiss;
    el.onmouseenter = el.onfocusin = function () { clearTimeout(el._t); };
    el.onmouseleave = el.onfocusout = resume;
    resume();
    if (el.contains(document.activeElement) || el.matches(':hover')) clearTimeout(el._t);
  }

  function toast(msg, ms) {
    var el = $('#snack');
    if (el) { el.setAttribute('role', 'status'); el.setAttribute('aria-live', 'polite'); showSnack(el, msg, ms); }
    // 普通 snackbar 在 top layer 之下；对话框中的状态区也显示保存/错误结果。
    if (activeDialog) showSnack($('.dialog-status', activeDialog), msg, ms);
  }

  async function api(path, body, method) {
    var multipart = body instanceof FormData;
    var res = await fetch(BASE + '/api/' + path, {
      method: method || (body === undefined ? 'GET' : 'POST'),
      headers: body === undefined || multipart ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined || multipart ? body : JSON.stringify(body),
      credentials: 'same-origin',
    });
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (res.status === 401 && path !== 'login') { S.authed = false; render(); throw new Error('会话已过期，请重新登录。'); }
    if (!res.ok) throw Object.assign(new Error((data && data.error && (data.error.message || (typeof data.error === 'string' && data.error))) || ('请求失败 ' + res.status)), { status: res.status });
    return data;
  }

  // ---------- 主题 ----------

  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('agent-theme', t); } catch (e) { /* 隐身模式之类 */ }
  }
  function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem('agent-theme'); } catch (e) { /* 同上 */ }
    applyTheme(saved || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  }
  function toggleTheme() {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  }

  // ---------- 抽屉 / 桌面会话列 ----------

  var mobileDrawers = window.matchMedia && window.matchMedia('(max-width: 840px)');
  // 会话列默认折叠；只有用户明确存过 '0'（手动展开过）才尊重旧选择
  try { S.sessCollapsed = localStorage.getItem('agent-sessions-collapsed') !== '0'; } catch (e) { /* 隐身模式 */ }

  function setDrawer(name) {
    if (name === 'nav' && activeDialog) return;
    var mobile = mobileDrawers && mobileDrawers.matches;
    var wasOpen = document.body.classList.contains('nav-open');
    var open = Boolean(name === 'nav' && mobile);
    document.body.classList.toggle('nav-open', open);
    syncDrawers();
    if (open && !wasOpen) $('#navClose').focus();
    else if (!open && wasOpen) focusBack(mobile ? $('#menuBtn') : $('.navitem[aria-current="page"]'));
  }

  // DOM 桩（test/ui.mjs）没有 insertBefore，走 appendChild 兜底；两边都会自动从原父迁移。
  function reparent(el, parent, before) {
    if (!el || !parent || el.parentNode === parent) return;
    if (parent.insertBefore) parent.insertBefore(el, before); else parent.appendChild(el);
  }

  function syncDrawers() {
    var mobile = mobileDrawers && mobileDrawers.matches;
    var navOpen = document.body.classList.contains('nav-open');
    document.body.classList.toggle('sess-collapsed', S.sessCollapsed);
    var rail = $('.rail');
    var col = $('#sesscol');
    // 移动端会话列并入导航抽屉（drawerhead 与导航项之间），随汉堡统一开关；桌面移回 shell 原位。
    if (mobile) {
      var head = rail && rail.querySelector('.drawerhead');
      reparent(col, rail, head && head.nextSibling);
    } else {
      reparent(col, $('.shell'), $('main'));
    }
    if (rail) rail.inert = Boolean(mobile && !navOpen);
    var main = $('main'), topbar = $('.topbar');
    if (main) main.inert = Boolean(mobile && navOpen);
    if (topbar) topbar.inert = Boolean(mobile && navOpen);
    if (col) {
      col.hidden = S.tab !== 'chat';
      // 移动端 rail 关闭时 rail.inert 已罩住整个子树（含会话列），无需单独置 inert。
      col.inert = S.tab !== 'chat' || (!mobile && S.sessCollapsed);
    }
    var menu = $('#menuBtn');
    if (menu) {
      menu.setAttribute('aria-expanded', String(Boolean(mobile && navOpen)));
      menu.setAttribute('aria-controls', 'agentNav');
    }
    var foot = $('#sessRail');
    if (foot) {
      var expanded = !S.sessCollapsed;
      var label = expanded ? '收起会话列表' : '展开会话列表';
      foot.setAttribute('aria-expanded', String(S.tab === 'chat' && expanded));
      foot.setAttribute('aria-label', label);
      foot.title = label;
    }
    var collapse = $('#collapseSess');
    if (collapse) {
      collapse.setAttribute('aria-label', mobile ? '关闭菜单' : '收起会话列表');
      collapse.title = mobile ? '关闭菜单' : '收起会话列表';
    }
  }

  function toggleSessions() {
    if (S.tab !== 'chat') return;
    if (mobileDrawers && mobileDrawers.matches) {
      setDrawer(''); // 移动端会话列随导航抽屉开关，这里只剩收起动作（顶栏 sessBtn 已退役）
    } else {
      S.sessCollapsed = !S.sessCollapsed;
      try { localStorage.setItem('agent-sessions-collapsed', S.sessCollapsed ? '1' : '0'); } catch (e) { /* 隐身模式 */ }
      setDrawer('');
    }
  }
  if (mobileDrawers && mobileDrawers.addEventListener) mobileDrawers.addEventListener('change', function () { setDrawer(''); });
  // 兜底：部分环境（内嵌视口模拟等）不派发 matchMedia change，resize 时重跑同步；
  // reparent 幂等，重复调用无害。跨断点时顺带关掉抽屉。
  var lastMobile = Boolean(mobileDrawers && mobileDrawers.matches);
  if (window.addEventListener) window.addEventListener('resize', function () {
    var mobile = Boolean(mobileDrawers && mobileDrawers.matches);
    if (mobile !== lastMobile) { lastMobile = mobile; setDrawer(''); }
    else syncDrawers();
  });
  // 软键盘改变的是 visual viewport；缩放时保留浏览器自己的放大行为。
  var viewport = window.visualViewport;
  function syncViewport() {
    if (!viewport || (viewport.scale && Math.abs(viewport.scale - 1) > 0.01)) return;
    document.body.style.setProperty('--chat-viewport', viewport.height + 'px');
    if (isCurrent(S.cur)) scrollBottom();
  }
  if (viewport && viewport.addEventListener) {
    viewport.addEventListener('resize', syncViewport);
    syncViewport();
  }
  document.addEventListener('keydown', function (e) {
    if (activeDialog || !document.body.classList.contains('nav-open')) return;
    if (e.key === 'Escape') { e.preventDefault(); setDrawer(''); }
    if (e.key === 'Tab') {
      var list = Array.from($('.rail').querySelectorAll('button,input,select,textarea,a[href],[tabindex]')).filter(function (el) {
        return !el.disabled && el.tabIndex >= 0 && !el.hidden && el.getClientRects().length && !el.closest('[hidden],[inert]');
      });
      var first = list[0], last = list[list.length - 1];
      if (first && e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (last && !e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  // ---------- 登录 ----------

  function renderLogin() {
    viewSeq++;
    if (composerObserver) { composerObserver.disconnect(); composerObserver = null; }
    if (activeDialog) activeDialog.dismiss(null, true, false);
    closeWs();
    S.cur = null;
    S.sessionModels.clear();
    setDrawer('');
    document.body.classList.remove('view-chat');
    root.innerHTML =
      '<div class="login"><div class="card elev">' +
      '<div class="logo">' + svg('bolt') + '</div>' +
      '<h1 class="headline-s">Agent Workspace</h1>' +
      '<p class="body-m muted" style="margin:8px 0 20px">R2 工作区文件 agent，模型走网关。</p>' +
      '<div class="field"><label for="pw">管理员密码</label>' +
      '<input id="pw" type="password" autocomplete="current-password" placeholder="admin_password"></div>' +
      '<button class="btn" id="loginBtn" style="width:100%;justify-content:center">登录</button>' +
      '</div></div>';
    var go = async function () {
      var btn = $('#loginBtn');
      btn.disabled = true;
      try {
        await api('login', { password: $('#pw').value });
        await boot();
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
      }
    };
    $('#loginBtn').onclick = go;
    $('#pw').onkeydown = function (e) { if (e.key === 'Enter') go(); };
  }

  // ---------- 外壳 ----------

  var TABS = [
    { id: 'chat', icon: 'chat', label: '会话' },
    { id: 'files', icon: 'folder', label: '文件' },
    { id: 'settings', icon: 'tune', label: '设置' },
  ];

  function render() {
    if (!S.authed) { renderLogin(); return; }
    if (activeDialog) activeDialog.dismiss(null, true, false);
    closeWs();
    if (S.cur) S.cur = { id: S.cur.id };
    root.innerHTML =
      '<header class="topbar">' +
      '<button class="icon menubtn" id="menuBtn" aria-label="打开菜单">' + svg('menu') + '</button>' +
      '<button class="icon sessbtn" id="sessBtn" aria-label="会话列表" aria-controls="sesscol">' + svg('list') + '</button>' +
      '<div class="brand"><span class="mark">' + svg('bolt') + '</span><b>Agent Workspace</b></div>' +
      '<span class="spacer"></span>' +
      '<span class="chip" id="wsState" style="display:none"></span>' +
      (EMBEDDED ? '<button class="icon" id="backBtn" aria-label="返回控制台" title="返回网关控制台">' + svg('back') + '</button>' : '') +
      '<button class="icon" id="themeBtn" aria-label="夜间模式切换">' + svg(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon') + '</button>' +
      '<button class="icon" id="logoutBtn" aria-label="退出登录">' + svg('logout') + '</button>' +
      '</header>' +
      '<div class="shell">' +
      '<nav class="rail" id="agentNav" aria-label="功能导航">' +
      '<div class="drawerhead"><span class="t">导航</span><button class="icon" id="navClose" type="button" aria-label="关闭菜单">' + svg('close') + '</button></div>' +
      TABS.map(function (t) {
        return '<button class="navitem" data-tab="' + t.id + '"><span class="pill">' + svg(t.icon) + '</span><span class="rl">' + t.label + '</span></button>';
      }).join('') +
      // 桌面端会话列表的展开/收起入口：rail 底部（页面左下角），顶栏 sessBtn 只留给移动端
      '<div class="railfoot"><button class="navitem" id="sessRail" aria-controls="sesscol" aria-expanded="false">' +
      '<span class="pill">' + svg('list') + '</span><span class="rl">会话列表</span></button></div>' +
      '</nav>' +
      '<aside class="sesscol" id="sesscol" hidden>' +
      '<div class="sesshead"><span class="t">会话</span>' +
      '<button class="icon" id="newSess" aria-label="新建会话">' + svg('plus') + '</button>' +
      '<button class="icon" id="refreshSess" aria-label="刷新会话列表">' + svg('refresh') + '</button>' +
      '<button class="icon" id="collapseSess" aria-label="收起会话列表">' + svg('back') + '</button>' +
      '</div>' +
      '<div class="sesslist" id="sesslist"></div>' +
      '</aside>' +
      '<main><div id="pane" class="enter"></div></main>' +
      '</div>' +
      '<div class="scrim" id="scrim"></div>';

    $('#themeBtn').onclick = function () {
      toggleTheme();
      this.innerHTML = svg(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon');
    };
    $('#logoutBtn').onclick = async function () {
      try { await api('logout', {}); } catch (e) { /* 无所谓 */ }
      closeWs();
      S.authed = false;
      renderLogin();
    };
    $('#navClose').onclick = function () { setDrawer(''); };
    $('#menuBtn').onclick = function () { setDrawer(document.body.classList.contains('nav-open') ? '' : 'nav'); };
    $('#sessBtn').onclick = toggleSessions;
    $('#sessRail').onclick = toggleSessions;
    $('#collapseSess').onclick = toggleSessions;
    syncDrawers();
    $('#scrim').onclick = function () { setDrawer(''); };
    $('#newSess').onclick = async function () {
      var btn = this, epoch = viewSeq;
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        var r = await api('sessions', {});
        if (!r || !r.id) throw new Error('新建会话响应无效');
        if (!S.authed) return;
        // POST 已创建空会话，不再等待列表 GET；旧列表响应不能移除新行。
        sessionsRequest++;
        S.sessionsLoading = false;
        var now = Date.now();
        S.sessions = [{ id: r.id, title: '', created_at: now, updated_at: now }].concat(S.sessions.filter(function (s) { return s.id !== r.id; }));
        paintSessions();
        if (epoch === viewSeq && S.tab === 'chat') {
          openSession(r.id);
          $('#sesslist').scrollTop = 0;
        }
      } catch (e) { toast(e.message); }
      finally { btn.disabled = false; }
    };
    $('#refreshSess').onclick = function () { loadSessions(); };
    if (EMBEDDED) $('#backBtn').onclick = function () { location.href = '/admin'; };

    var btns = root.querySelectorAll('.navitem[data-tab]');
    for (var i = 0; i < btns.length; i++) {
      (function (btn) {
        btn.onclick = function () { showTab(btn.dataset.tab); };
      })(btns[i]);
    }
    showTab(S.tab || 'chat');
  }

  function markSelected(tab) {
    var btns = root.querySelectorAll('.navitem[data-tab]');
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].dataset.tab === tab) btns[i].setAttribute('aria-current', 'page');
      else btns[i].removeAttribute('aria-current');
    }
  }

  function showTab(tab) {
    viewSeq++;
    if (composerObserver) { composerObserver.disconnect(); composerObserver = null; }
    if (activeDialog) activeDialog.dismiss(null, true, false);
    // 切页前断开实时通道、释放 DOM 引用；保留 id 供返回时重载。
    closeWs();
    if (S.cur) S.cur = { id: S.cur.id };
    S.tab = tab;
    markSelected(tab);
    setDrawer('');
    // 会话视图独占视口、禁止页面级滚动（否则会在页面下方拖出大片空白）
    document.body.classList.toggle('view-chat', tab === 'chat');
    var mainEl = document.querySelector('main');
    if (mainEl) mainEl.classList.toggle('chatmode', tab === 'chat');
    var pane = $('#pane');
    if (!pane) return;
    if (tab === 'chat') renderChat(pane);
    else if (tab === 'files') renderFiles(pane);
    else if (tab === 'settings') renderSettings(pane);
    enter(pane);
  }

  // ---------- 会话视图 ----------

  function renderChat(pane) {
    pane.innerHTML =
      '<div class="chatwrap">' +
      '<section class="chatcol">' +
      '<div class="msgs" id="msgs" role="region" aria-label="会话消息" tabindex="0"><div class="inner" id="msglist"></div></div>' +
      '<button class="btn tonal chat-latest" id="latestMessages" type="button" hidden>回到最新消息</button>' +
      '<div class="composer"><div class="taskchips" id="sessUsage"></div><div class="taskchips" id="taskchips"></div><div class="taskchips" id="approvalchips"></div>' +
      '<div class="inner">' +
      '<textarea id="input" rows="1" aria-label="消息" aria-describedby="inputHelp" placeholder="给 agent 派活…（Enter 发送，Shift+Enter 换行）"></textarea>' +
      '<button class="btn tonal image-start" id="startImage" type="button" disabled>' + svg('image') + '生图</button>' +
      '<button class="btn send" id="sendBtn" aria-label="发送">' + svg('send') + '</button>' +
      '</div>' +
      '<div class="modelbar" id="chatModelBar" hidden>' +
      '<div class="model-control"><label for="chatModel">模型</label><select id="chatModel" aria-describedby="chatModelStatus" disabled></select></div>' +
      '<span class="model-status" id="chatModelStatus" role="status" aria-live="polite"></span>' +
      '<button class="btn text" id="retryChatModels" type="button" hidden>重试加载</button></div>' +
      '<div class="hintbar"><span id="inputHelp">Enter 发送 · Shift+Enter 换行</span><span>' + esc('工具：读写/编辑/删除/检索工作区文件、定时任务') + '</span></div>' +
      '</div>' +
      '</section>' +
      '</div>';

    $('#startImage').onclick = showImageDialog;
    $('#chatModel').onchange = saveChatModel;
    $('#retryChatModels').onclick = function () {
      if (S.settingsError) return loadState();
      if (S.cur) return loadSessionModel(S.cur.id);
    };
    paintChatModel();
    $('#latestMessages').hidden = true;
    $('#latestMessages').onclick = function () {
      scrollBottom(true);
      $('#msgs').focus(); // 隐藏已点击入口前，把焦点留在可滚动消息区域。
    };
    $('#msgs').onscroll = function () {
      if (!isCurrent(S.cur)) return;
      S.cur.followLatest = this.scrollHeight - this.clientHeight - this.scrollTop <= 80;
      syncLatestButton();
    };
    $('#sendBtn').onclick = function () {
      return S.cur && S.cur.busy ? stopCurrent() : sendCurrent();
    };
    var ta = $('#input');
    ta.onkeydown = function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (!S.cur || (!S.cur.busy && !S.cur.sending)) sendCurrent();
      }
    };
    ta.oninput = function () {
      ta.style.height = 'auto';
      ta.style.height = Math.min(180, ta.scrollHeight) + 'px';
      syncComposerHeight();
    };

    // 提示条留在未变换的根层；随输入框/任务 chips 的实际高度避让。
    function syncComposerHeight() {
      var composer = $('.composer', pane);
      if (composer) document.body.style.setProperty('--composer-height', composer.offsetHeight + 'px');
    }
    syncComposerHeight();
    if (typeof ResizeObserver !== 'undefined') {
      composerObserver = new ResizeObserver(syncComposerHeight);
      composerObserver.observe($('.composer', pane));
    }

    if (S.sessions.length || S.cur) paintSessions();
    if (S.cur) openSession(S.cur.id);
    loadSessions().then(function (loaded) {
      if (loaded && S.tab === 'chat' && !S.cur && S.sessions.length) openSession(S.sessions[0].id);
    });
  }

  function sessionModelState(id) {
    var entry = S.sessionModels.get(id);
    if (!entry) {
      entry = { config: null, loading: false, loadError: '', pending: '', saveError: '' };
      S.sessionModels.set(id, entry);
    }
    return entry;
  }

  function applySessionConfig(entry, config) {
    if (!config || typeof config.model !== 'string' || !config.model || !Number.isSafeInteger(config.revision) || config.revision < 1) return false;
    // HTTP 响应和 WS 广播可能交错，旧版本不能盖掉已显示的新选择。
    if (!entry.config || config.revision >= entry.config.revision) entry.config = config;
    entry.loadError = '';
    return true;
  }

  function refreshSessionModel(id, entry) {
    if (S.sessionModels.get(id) === entry && isCurrent(S.cur) && S.cur.id === id) setBusy(S.cur.busy);
  }

  async function loadSessionModel(id) {
    var entry = sessionModelState(id);
    if (entry.loading) return;
    entry.loading = true;
    entry.loadError = '';
    refreshSessionModel(id, entry);
    var previous = entry.config;
    try {
      var result = await api('sessions/' + id + '/config');
      if (!applySessionConfig(entry, result && result.config)) throw new Error('会话模型响应无效');
    } catch (e) {
      // 已由 WS 收到更新时，不显示过时的 HTTP 加载错误。
      if (entry.config === previous) entry.loadError = e.message;
    } finally {
      entry.loading = false;
      refreshSessionModel(id, entry);
    }
  }

  function modelBlocksSend(cur) {
    if (!S.embedded || !cur) return false;
    var entry = S.sessionModels.get(cur.id);
    return !entry || !entry.config || entry.loading || Boolean(entry.loadError || entry.pending);
  }

  // 只更新模型工具栏，不重绘聊天视图，以免丢草稿、滚动位置或流式消息。
  function paintChatModel() {
    if (S.tab !== 'chat' || !S.authed) return;
    var bar = $('#chatModelBar'), select = $('#chatModel'), status = $('#chatModelStatus');
    if (!bar || !select || !status) return;
    bar.hidden = !S.embedded;
    if (!S.embedded) return;
    var session = S.cur;
    var entry = session && S.sessionModels.get(session.id);
    var cur = entry && (entry.pending || (entry.config && entry.config.model)) || '';
    var reserved = ['auto', 'default', 'gateway', 'gw', 'any'];
    var ids = new Set(['auto']);
    var opts = ['<option value="" disabled>请选择会话</option>', '<option value="auto">auto（跟随网关默认链）</option>'];
    for (var i = 0; i < S.models.length; i++) {
      var m = S.models[i];
      if (!m.id || (m.kind && m.kind !== 'chat') || (ids.has(m.id) || reserved.indexOf(m.id.toLowerCase()) !== -1)) continue;
      ids.add(m.id);
      opts.push('<option value="' + esc(m.id) + '">' + esc(m.id) + '</option>');
    }
    if (cur && !ids.has(cur)) {
      opts.push('<option value="' + esc(cur) + '" disabled>' + esc(cur) + '（已停用或不适用于对话）</option>');
    }
    var options = opts.join('');
    if (select.modelOptions !== options) { select.innerHTML = options; select.modelOptions = options; }
    select.value = cur;
    var loadError = S.settingsError ? '网关模型加载失败：' + S.settingsError : entry && entry.loadError ? '会话模型加载失败：' + entry.loadError : '';
    var saveError = entry && entry.saveError;
    var loading = S.settingsLoading || (session && (!entry || entry.loading));
    select.disabled = Boolean(!session || loading || loadError || !entry.config || entry.pending || session.loading || session.busy || session.sending);
    var label = !session ? '请先新建或选择会话' : loadError || (loading ? '正在加载模型…' :
      entry.pending ? '正在保存模型…' : saveError ? '切换失败：' + saveError : '当前会话 · 下一轮生效');
    if (status.textContent !== label) status.textContent = label;
    status.classList.toggle('error', Boolean(session && (loadError || saveError)));
    $('#retryChatModels').hidden = !session || !loadError || loading;
  }

  async function saveChatModel() {
    var select = $('#chatModel'), session = S.cur;
    if (!select || select.disabled || !S.embedded || !isCurrent(session)) return;
    var id = session.id, entry = S.sessionModels.get(id), model = select.value;
    if (!entry || !entry.config || entry.pending || model === entry.config.model) return;
    entry.pending = model;
    entry.saveError = '';
    refreshSessionModel(id, entry);
    try {
      var r = await api('sessions/' + id + '/config', { model: model }, 'PATCH');
      if (!r || !r.config || r.config.model !== model || !applySessionConfig(entry, r.config)) throw new Error('模型保存响应无效');
    } catch (e) {
      entry.saveError = e.message;
    } finally {
      entry.pending = '';
      refreshSessionModel(id, entry);
    }
  }

  var sessionsRequest = 0;
  async function loadSessions() {
    var request = ++sessionsRequest;
    S.sessionsLoading = true;
    paintSessions();
    try {
      var r = await api('sessions');
      if (request !== sessionsRequest) return false;
      if (!r || !Array.isArray(r.sessions)) throw new Error('会话列表响应无效');
      S.sessions = r.sessions;
      S.sessionsError = '';
      return true;
    } catch (e) {
      if (request === sessionsRequest) S.sessionsError = e.message;
      return false;
    } finally {
      if (request === sessionsRequest) { S.sessionsLoading = false; paintSessions(); }
    }
  }

  // 行内重命名：条目切入 editing 态（标题行变输入框），Enter/失焦提交、Escape 取消。
  // input 挂在 sessitem 上而不是替换 .t，编辑态靠 class 切换显示——测试 DOM 桩没有 replaceWith。
  function startRename(el, s) {
    if (el._renaming) return;
    el._renaming = true;
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'ren-input';
    input.value = s.title || '新会话';
    input.maxLength = 60;
    input.setAttribute('aria-label', '会话名称');
    el.appendChild(input);
    el.classList.add('renaming');
    input.focus();
    var committed = false;
    var finish = function () {
      el._renaming = false;
      el.classList.remove('renaming');
      if (input.remove) input.remove();
    };
    var commit = function () {
      if (committed) return; // Enter 提交后随之而来的 blur 不再走第二遍
      committed = true;
      var val = input.value.trim().slice(0, 60);
      if (!val || val === (s.title || '')) { finish(); return; }
      var epoch = viewSeq;
      input.disabled = true;
      api('sessions/' + s.id, { title: val }, 'PATCH').then(function () {
        if (epoch !== viewSeq) return;
        var item = null;
        for (var i = 0; i < S.sessions.length; i++) if (S.sessions[i].id === s.id) item = S.sessions[i];
        if (item) { item.title = val; item.updated_at = Date.now(); }
        paintSessions(); // 按 id 复用节点，只刷标题文本，不动其他条目的焦点
        finish();
        toast('已重命名');
      }).catch(function (err) {
        finish();
        if (epoch === viewSeq) toast(err.message);
      });
    };
    input.onkeydown = function (e) {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') finish();
    };
    input.onblur = commit;
  }

  function paintSessions() {
    var list = $('#sesslist');
    if (!list) return;
    // 按 id 复用节点：刷新标题/选中态不会重启动画，也不会丢键盘焦点。
    var items = list._sessions || (list._sessions = new Map());
    var status = list._status;
    if (!status) { status = list._status = document.createElement('div'); list.appendChild(status); }
    status.className = S.sessionsError ? 'sesserror' : 'sessempty';
    status.hidden = !S.sessionsError && Boolean(S.sessions.length);
    status.innerHTML = S.sessionsError
      ? '<span role="status">会话列表加载失败：' + esc(S.sessionsError) + '</span><br><button class="btn text small" id="retrySess">重试</button>'
      : (S.sessionsLoading ? '加载中…' : '还没有会话。<br>点右上角 + 新建一个。');
    if (S.sessionsError) $('#retrySess', status).onclick = function () {
      loadSessions().then(function (loaded) {
        if (loaded && S.tab === 'chat' && !S.cur && S.sessions.length) openSession(S.sessions[0].id);
      });
    };
    var ids = new Set(S.sessions.map(function (s) { return s.id; }));
    items.forEach(function (el, id) {
      if (ids.has(id) || el._leaving) return;
      el._leaving = true;
      el.inert = true;
      el.classList.add('leaving');
      if (el.contains(document.activeElement)) focusBack($('#newSess'));
      el._exitCancel = afterMotion(el, function () { el.remove(); items.delete(id); });
    });
    S.sessions.forEach(function (s) {
      var el = items.get(s.id);
      if (!el) {
        el = document.createElement('div');
        el.className = 'sessitem';
        el.dataset.id = s.id;
        el.innerHTML = '<button class="sess-select"><span class="t"></span><span class="body-s muted sess-time"></span></button>' +
          '<button class="icon ren" data-ren="' + esc(s.id) + '" aria-label="重命名会话">' + svg('edit') + '</button>' +
          '<button class="icon del" data-del="' + esc(s.id) + '" aria-label="删除会话">' + svg('trash') + '</button>';
        var select = $('.sess-select', el);
        select.onclick = function () { setDrawer(''); openSession(s.id); };
        // 保留整行点击（不把 button 嵌在 role=button 中）。
        el.onclick = function (e) {
          if (e.target && e.target.closest && e.target.closest('button')) return;
          select.onclick();
        };
        var ren = $('[data-ren]', el);
        ren.onclick = function (e) {
          if (e && e.stopPropagation) e.stopPropagation(); // DOM 桩的 click() 不带事件对象
          startRename(el, s);
        };
        var del = $('[data-del]', el);
        del.onclick = async function (e) {
          e.stopPropagation();
          var epoch = viewSeq;
          if (!await ask('删除会话？', $('.t', el).textContent + ' · 聊天记录和本会话生成的图片都会删除，无法恢复。', del) || epoch !== viewSeq) return;
          del.disabled = true;
          try {
            await api('sessions/' + s.id, undefined, 'DELETE');
            S.sessionModels.delete(s.id);
            if (S.cur && S.cur.id === s.id) { closeWs(); S.cur = null; }
            await loadSessions();
            if (S.tab === 'chat' && !S.cur) {
              if (S.sessions.length) openSession(S.sessions[0].id);
              else { $('#msglist').innerHTML = ''; $('#sendBtn').disabled = true; paintChatModel(); }
            }
            toast('会话已删除');
          } catch (err) { toast(err.message); }
          finally { del.disabled = false; }
        };
        items.set(s.id, el);
        list.appendChild(el);
        enter(el);
      } else if (el._leaving) {
        if (el._exitCancel) el._exitCancel();
        el._leaving = false;
        el.inert = false;
        el.classList.remove('leaving');
      }
      $('.t', el).textContent = s.title || '新会话';
      $('.sess-time', el).textContent = when(s.updated_at);
      var selected = Boolean(S.cur && S.cur.id === s.id);
      if (selected) el.setAttribute('aria-current', 'true'); else el.removeAttribute('aria-current');
      $('.sess-select', el).setAttribute('aria-current', String(selected));
    });
    // 只有顺序真的变化才移动节点，避免每次刷新打断焦点。
    var ordered = Array.from(list.children).filter(function (el) { return el.dataset.id && !el._leaving; });
    if (ordered.some(function (el, i) { return el.dataset.id !== S.sessions[i].id; })) {
      var focused = list.contains(document.activeElement) ? document.activeElement : null;
      S.sessions.forEach(function (s) { list.appendChild(items.get(s.id)); });
      if (focused) focusBack(focused);
    }
  }

  function isCurrent(cur) { return Boolean(cur && S.authed && S.tab === 'chat' && S.cur === cur); }

  async function openSession(id) {
    if (!S.authed || S.tab !== 'chat') return;
    closeWs();
    var cur = S.cur = { id: id, ws: null, wsOk: false, busy: false, loading: true, followLatest: true, imageCards: new Map(), streamEl: null, toolCard: null, toolStartedAt: 0, thinkEl: null, thinkStart: 0, thinkOpen: true, statusEl: null };
    paintSessions();
    var list = $('#msglist');
    if (list) list.innerHTML = '';
    $('#sendBtn').disabled = true;
    $('#startImage').disabled = true;
    if (S.embedded) loadSessionModel(id);
    paintChatModel();
    try {
      var r = await api('sessions/' + id + '/messages');
      if (!isCurrent(cur)) return;
      var msgs = (r && r.messages) || [];
      if (r && r.has_more) setupHistoryPages(cur, r.next_before, list);
      for (var i = 0; i < msgs.length; i++) paintStored(msgs[i]);
      scrollBottom(true);
    } catch (e) { if (isCurrent(cur)) toast(e.message); }
    if (!isCurrent(cur)) return;
    cur.loading = false;
    setBusy(false);
    refreshTasks();
    refreshUsage();
    connectWs(id);
  }

  function setupHistoryPages(cur, before, list) {
    var button = document.createElement('button');
    button.id = 'olderMessages'; button.className = 'btn tonal'; button.textContent = '加载更早消息';
    list.appendChild(button);
    var pages = document.createElement('div'); list.appendChild(pages);
    button.onclick = async function () {
      if (!isCurrent(cur) || button.disabled) return;
      button.disabled = true;
      var box = $('#msgs');
      cur.followLatest = false;
      syncLatestButton();
      try {
        var r = await api('sessions/' + cur.id + '/messages?before=' + encodeURIComponent(before));
        if (!isCurrent(cur)) return;
        var height = box && box.scrollHeight, top = box && box.scrollTop;
        var block = document.createElement('div');
        (r.messages || []).forEach(function (m) { paintStored(m, block); });
        if (pages.insertBefore) pages.insertBefore(block, pages.firstChild); else pages.appendChild(block);
        before = r.next_before; button.hidden = !r.has_more;
        if (box) box.scrollTop = top + (box.scrollHeight - height);
      } catch (e) { if (isCurrent(cur)) toast(e.message); }
      finally { button.disabled = false; }
    };
  }

  function refreshUsage() {
    var cur = S.cur;
    if (!isCurrent(cur)) return;
    api('sessions/' + cur.id + '/usage').then(function (r) {
      if (isCurrent(cur)) paintSessionUsage((r && r.usage) || null);
    }).catch(function () { /* 忽略 */ });
  }

  function paintSessionUsage(u) {
    var box = $('#sessUsage');
    if (!box) return;
    if (!u || (!u.prompt && !u.completion)) { box.innerHTML = ''; return; }
    var html = '<span class="chip usage num">' + svg('bolt') + '本会话 ↑' + fmtNum(u.prompt) + ' ↓' + fmtNum(u.completion) + ' tokens</span>';
    if (u.cached) html += '<span class="chip ok usage num">缓存命中 ' + fmtNum(u.cached) + '</span>';
    box.innerHTML = html;
  }

  function fmtNum(n) {
    n = Number(n) || 0;
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
    return String(n);
  }

  function paintStored(m, target) {
    var list = target || $('#msglist');
    if (!list) return;
    if (m.role === 'user') addBubble('user', m.content, true, target);
    else if (m.role === 'image') paintImage(m.image, S.cur, target);
    else if (m.role === 'assistant') {
      // 历史思考过程：折叠块可展开回看（持久化在 DO 的消息行里）
      if (m.reasoning) {
        var block = makeThinkBlock('思考过程', { done: true });
        block.body.textContent = m.reasoning;
        list.appendChild(block.el);
      }
      if (m.content) {
        var div = document.createElement('div');
        div.className = 'msg assistant';
        div.innerHTML = md(m.content); // 历史消息直接渲染 markdown
        list.appendChild(div);
      }
      if (m.tool_calls) {
        var calls = m.tool_calls;
        if (typeof calls === 'string') { try { calls = JSON.parse(calls); } catch (e) { calls = []; } }
        for (var i = 0; i < calls.length; i++) {
          addToolCard(calls[i] && calls[i].function && calls[i].function.name || '?', '', true, '历史调用', false, target);
        }
      }
    }
    // tool 消息的结果太长，历史里不重复渲染 —— 前面的工具卡片已示意
  }

  // Generation and editing are explicit and do not change the chat draft or chat model.
  function showImageDialog() {
    var cur = S.cur;
    if (!isCurrent(cur) || cur.loading) return;
    var known = (S.models || []).filter(function (m) { return m.kind === 'image'; });
    var previewUrl = '';
    var opened = dialog({ title: '生成图片', opener: $('#startImage'), initial: '#picturePrompt',
      body: '<p>默认跟随网关的生图模型，不更换聊天模型。结果以 PNG 保存到当前会话。提交会将提示词和原图（如有）发给所选提供商，可能产生费用。</p>' +
        '<div class="picture-drop" id="pictureDrop">' +
          '<img id="pictureSourcePreview" class="picture-source-preview" alt="原图预览" hidden>' +
          '<div class="picture-source-content"><div class="label-m">原图 <span class="muted">（可选）</span></div>' +
          '<div id="pictureSourceHint" class="body-s muted">拖一张图到这里，或选择文件。支持 PNG、JPEG、WebP，最多 4 MB。</div>' +
          '<div id="pictureSourceStatus" class="body-s picture-source-status" role="status" hidden></div>' +
          '<input type="file" id="pictureFile" accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" hidden>' +
          '<div class="picture-source-actions"><button type="button" id="pictureChoose" class="btn tonal small" aria-describedby="pictureSourceHint">选择图片</button>' +
          '<button type="button" id="pictureRemove" class="btn text small" hidden>清除原图</button></div></div></div>' +
        '<div class="field"><label for="picturePrompt">图片提示词</label><textarea id="picturePrompt" rows="4" maxlength="16000" required placeholder="例如：雨后的上海弄堂，横版封面，不要文字"></textarea></div>' +
        '<details class="image-options"><summary>为本次请求换一个模型</summary>' +
        '<div class="field"><label for="pictureModel">网关生图模型别名</label><input id="pictureModel" maxlength="256" placeholder="留空：跟随网关设置" aria-describedby="pictureModelHint"' + (known.length ? ' list="pictureModelList"' : '') + '>' +
        (known.length ? '<datalist id="pictureModelList">' + known.map(function (m) { return '<option value="' + esc(m.id) + '"></option>'; }).join('') + '</datalist>' : '') +
        '<div id="pictureModelHint" class="body-s muted">修图需要模型支持图片编辑。网关没选全局生图模型时，请在这里填别名。</div></div></details>',
      actions: '<button class="btn text" type="button" id="pictureCancel">取消</button><button class="btn" type="button" id="pictureSubmit">生成图片</button>',
      bind: function (dlg) {
        var body, source, uploadIssue = '', pending = false, dragDepth = 0;
        var prompt = $('#picturePrompt', dlg), model = $('#pictureModel', dlg), submit = $('#pictureSubmit', dlg);
        var drop = $('#pictureDrop', dlg), file = $('#pictureFile', dlg), choose = $('#pictureChoose', dlg), remove = $('#pictureRemove', dlg);
        var preview = $('#pictureSourcePreview', dlg), sourceStatus = $('#pictureSourceStatus', dlg);
        var draftPlaceholder = prompt.placeholder;
        function updateSource(files) {
          if (body || pending) return;
          var next = files && files[0];
          uploadIssue = files && files.length > 1 ? '一次只能上传一张原图。'
            : next && (!next.size || next.size > 4000000) ? '原图不能为空，且最多 4 MB。'
            : next && !(/^(image\/(png|jpeg|webp))$/i.test(next.type) || (!next.type && /\.(png|jpe?g|webp)$/i.test(next.name))) ? '请选择 PNG、JPEG 或 WebP 图片。' : '';
          source = uploadIssue ? null : next;
          if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = ''; }
          if (source) preview.src = previewUrl = URL.createObjectURL(source);
          else preview.removeAttribute('src');
          preview.hidden = !source;
          remove.hidden = !source && !uploadIssue;
          sourceStatus.hidden = remove.hidden;
          sourceStatus.textContent = uploadIssue || (source ? source.name : '');
          sourceStatus.classList.toggle('picture-source-error', !!uploadIssue);
          prompt.placeholder = source ? '例如：保留构图，把背景改成雪夜' : draftPlaceholder;
          submit.textContent = source ? '修改图片' : '生成图片';
        }
        choose.onclick = function () { file.click(); };
        file.onchange = function () { updateSource(file.files); file.value = ''; };
        remove.onclick = function () { updateSource([]); choose.focus(); };
        // The modal absorbs file drops so an accidental drop can't navigate to a local file.
        dlg.addEventListener('dragover', function (event) { event.preventDefault(); });
        dlg.addEventListener('drop', function (event) { event.preventDefault(); });
        drop.addEventListener('dragenter', function (event) {
          if (body || !event.dataTransfer || !Array.from(event.dataTransfer.types).includes('Files')) return;
          dragDepth++; drop.classList.add('drag-over');
        });
        drop.addEventListener('dragleave', function () {
          dragDepth = Math.max(0, dragDepth - 1);
          if (!dragDepth) drop.classList.remove('drag-over');
        });
        drop.addEventListener('drop', function (event) {
          event.preventDefault(); dragDepth = 0; drop.classList.remove('drag-over');
          if (event.dataTransfer && event.dataTransfer.files.length) updateSource(event.dataTransfer.files);
        });
        $('#pictureCancel', dlg).onclick = function () { dlg.dismiss(null); };
        submit.onclick = async function () {
          if (!isCurrent(cur) || pending) return;
          if (uploadIssue) { choose.focus(); return; }
          if (!body) {
            if (!prompt.value.trim()) { prompt.value = ''; prompt.reportValidity(); prompt.focus(); return; }
            body = { id: crypto.randomUUID(), prompt: prompt.value.trim() };
            if (model.value.trim()) body.model = model.value.trim();
            if (source) {
              var fields = body;
              body = new FormData();
              Object.keys(fields).forEach(function (key) { body.set(key, fields[key]); });
              body.set('image', source, 'source');
            }
          }
          pending = true; submit.disabled = true; prompt.readOnly = true; model.readOnly = true;
          choose.disabled = true; remove.disabled = true;
          var status = $('.dialog-status', dlg);
          status.hidden = false; status.textContent = source ? '正在上传原图…' : '正在提交…';
          try {
            var r = await api('sessions/' + cur.id + '/image', body);
            dlg.dismiss(true);
            if (isCurrent(cur)) { paintImage(r.image, cur); scrollBottom(true); loadSessions(); }
          } catch (error) {
            if (!isCurrent(cur)) return;
            if ([400, 413, 415].includes(error.status)) {
              body = null; prompt.readOnly = false; model.readOnly = false; choose.disabled = false; remove.disabled = false;
              status.textContent = error.message; submit.textContent = source ? '修改图片' : '生成图片';
            } else {
              status.textContent = error.message + '。再次提交会沿用同一请求编号。';
              submit.textContent = '重试同一次提交';
            }
          } finally { pending = false; submit.disabled = false; }
        };
      } });
    opened.result.then(function () { if (previewUrl) URL.revokeObjectURL(previewUrl); });
  }

  function paintImage(image, cur, target) {
    if (!image || !isCurrent(cur) || !/^[a-f0-9-]{36}$/.test(image.id)) return;
    var list = target || $('#msglist');
    if (!list) return;
    var card = cur.imageCards.get(image.id);
    if (!card) {
      card = document.createElement('div'); card.className = 'msg image-message';
      cur.imageCards.set(image.id, card); list.appendChild(card);
    }
    renderImageCard(card, image, cur);
  }

  function renderImageCard(card, image, cur) {
    clearTimeout(card._imagePoll);
    var path = 'sessions/' + encodeURIComponent(cur.id) + '/image';
    var imageQuery = '?id=' + encodeURIComponent(image.id);
    var url = BASE + '/api/' + path + 'file' + imageQuery;
    var working = image.status === 'generating' || image.status === 'saving';
    var editing = image.action === 'edit';
    var status = image.status === 'ready' ? '已保存到私有 R2' : image.status === 'generating' ? (editing ? '正在修图…' : '正在生成…')
      : image.status === 'saving' ? '正在保存到 R2…' : image.error || '生成未完成。';
    var size = Number(image.width) > 0 && Number(image.height) > 0 ? ' width="' + Number(image.width) + '" height="' + Number(image.height) + '"' : '';
    card.innerHTML = '<div class="image-message-body"><div class="label-m">' + svg('image') + (editing ? '修图' : '生图') + '</div>' +
      '<div class="image-message-prompt">' + esc(image.prompt) + '</div>' +
      '<div class="image-message-status" role="status">' + esc((image.model ? image.model + ' · ' : '') + status) + '</div></div>' +
      (image.status === 'ready' ? '<button type="button" class="image-preview" aria-label="预览生成的图片"><img src="' + esc(url) + '" alt="生成的图片" loading="lazy"' + size + '></button>' +
        '<div class="image-message-actions"><a class="btn text" href="' + esc(url + '&download=1') + '" download>' + svg('download') + '下载 PNG</a></div>' :
        (image.status === 'save_failed' ? '<div class="image-message-actions"><button type="button" class="btn text image-retry"' + (image.can_retry_save ? '' : ' disabled') + '>只重试保存</button></div>' : ''));
    var preview = $('.image-preview', card);
    if (preview) preview.onclick = function () {
      dialog({ title: '预览生成的图片', opener: preview,
        body: '<img class="image-full" src="' + esc(url) + '" alt="' + esc(image.prompt) + '">',
        actions: '<a class="btn text" href="' + esc(url + '&download=1') + '" download>' + svg('download') + '下载 PNG</a>' });
    };
    var retry = $('.image-retry', card);
    if (retry && image.can_retry_save) retry.onclick = async function () {
      if (!isCurrent(cur) || retry.disabled) return;
      retry.disabled = true;
      try { var r = await api(path, { id: image.id }, 'PATCH'); if (isCurrent(cur)) renderImageCard(card, r.image, cur); }
      catch (error) {
        if (!isCurrent(cur)) return;
        toast(error.message);
        try { var latest = await api(path + imageQuery); if (isCurrent(cur)) renderImageCard(card, latest.image, cur); } catch (e) { /* keep current status */ }
      }
      finally { retry.disabled = false; }
    };
    // Refreshing/navigating only queries the stored job, never re-submits generation.
    if (working) {
      var poll = async function () {
        if (!isCurrent(cur)) return;
        try {
          var r = await api(path + imageQuery);
          if (!isCurrent(cur)) return;
          if (r.image.status === image.status) card._imagePoll = setTimeout(poll, 2000);
          else { renderImageCard(card, r.image, cur); scrollBottom(); }
        } catch (error) {
          if (!isCurrent(cur)) return;
          var note = $('.image-message-status', card);
          if (error.status === 404) { if (note) note.textContent = '此生图记录已不存在。'; return; }
          if (note) note.textContent = '暂时查不到状态，稍后自动查询。不会重新生图。';
          card._imagePoll = setTimeout(poll, 6000);
        }
      };
      card._imagePoll = setTimeout(poll, 1800);
    }
  }

  // ---------- WebSocket ----------

  function setWsState(text, cls) {
    var el = $('#wsState');
    if (!el) return;
    if (!text) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.textContent = text;
    el.title = text;
    el.className = 'chip' + (cls ? ' ' + cls : '');
  }

  function connectWs(id) {
    var cur = S.cur;
    if (!isCurrent(cur) || cur.id !== id) return;
    if (typeof WebSocket === 'undefined') { setWsState('REST 模式', ''); return; }
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var ws;
    try {
      ws = new WebSocket(proto + location.host + BASE + '/ws?session=' + encodeURIComponent(id));
    } catch (e) {
      setWsState('REST 模式', '');
      return;
    }
    cur.ws = ws;
    ws.onopen = function () { if (!isCurrent(cur) || cur.ws !== ws) return; cur.wsOk = true; setWsState('已连接', 'ok'); };
    ws.onclose = function () {
      clearInterval(cur.wsTimer);
      if (isCurrent(cur) && cur.ws === ws) {
        cur.wsOk = false;
        cur.stopping = false;
        setBusy(cur.busy);
        setWsState('实时通道断开，用输入框仍可对话（REST）', 'err');
      }
    };
    ws.onerror = function () { /* onclose 会跟着来 */ };
    ws.onmessage = function (ev) {
      if (!isCurrent(cur) || cur.ws !== ws) return;
      var data = null;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      handleEvent(data);
    };
    // 保活：浏览器侧定时 ping，服务端回 pong
    cur.wsTimer = setInterval(function () {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping' }));
      else clearInterval(cur.wsTimer);
    }, 30000);
  }

  function closeWs() {
    var cur = S.cur;
    if (cur) {
      clearInterval(cur.wsTimer);
      cur.wsTimer = null;
      var ws = cur.ws;
      cur.ws = null;
      cur.wsOk = false;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try { ws.close(); } catch (e) { /* 已经断了 */ }
      }
    }
    setWsState('');
  }

  function handleEvent(e) {
    if (!isCurrent(S.cur)) return;
    if ((e.type === 'session_config' || e.type === 'hello') && S.embedded && e.config) {
      var entry = sessionModelState(S.cur.id);
      if (applySessionConfig(entry, e.config)) refreshSessionModel(S.cur.id, entry);
    }
    if (e.type === 'hello') {
      setBusy(Boolean(e.busy));
      S.cur.reloadOnDone = Boolean(e.busy); // 重连途中可能漏过正文前缀，回合落盘后补全历史
      return;
    }
    if (e.type === 'pong') return;
    if (e.type === 'approvals') { paintApprovals(e.approvals || []); return; }
    if (e.type === 'tasks') { paintTasks(e.tasks || []); return; }
    if (e.type === 'busy') { if (e.on) startStatus(); else endStatus(); setBusy(e.on); return; }
    if (e.type === 'reasoning') {
      // 推理模型的思考增量：显示为可折叠的「思考」块，不进历史
      if (e.text) appendThink(e.text);
      return;
    }
    if (e.type === 'delta') {
      endStatus();
      endThink(); // 思考结束、正文开始：把思考块定格收起
      if (!S.cur.streamEl) startStream();
      S.cur.streamEl.textContent += e.text;
      S.cur.streamRaw += e.text;
      scrollBottom();
      return;
    }
    if (e.type === 'tool_start') {
      endStatus();
      endThink();
      endStream();
      S.cur.toolStartedAt = Date.now();
      S.cur.toolCard = addToolCard(e.name, argsBrief(e.name, e.args), false, '执行中…');
      scrollBottom();
      return;
    }
    if (e.type === 'tool_end') {
      if (S.cur.toolCard) {
        S.cur.toolCard.classList.toggle('err', !e.ok);
        var brief = S.cur.toolCard.querySelector('.brief');
        if (brief) {
          var text = e.brief || (e.ok ? '完成' : '失败');
          if (typeof e.ms === 'number') text += ' · ' + (e.ms / 1000).toFixed(1) + 's';
          brief.textContent = text;
        }
      }
      S.cur.toolCard = null;
      return;
    }
    if (e.type === 'notice') { endStatus(); addNotice(e.text); return; }
    if (e.type === 'error') { endStatus(); endThink(); endStream(); addError(e.message); scrollBottom(); return; }
    if (e.type === 'turn_done') {
      setBusy(false);
      endStatus();
      endThink();
      endStream();
      paintSessionUsage(e.sessionUsage || null);
      refreshTasks();
      loadSessions();
      if (S.cur.reloadOnDone) openSession(S.cur.id);
      return;
    }
    if (e.type === 'files_changed') {
      if (S.tab === 'files') loadFiles();
      toast('工作区文件有更新：' + (e.paths || []).join('、'));
      return;
    }
  }

  // 工具开始时给卡片一个可读的参数摘要（比原始 JSON 好认）
  function argsBrief(name, argsJson) {
    try {
      var a = typeof argsJson === 'string' ? JSON.parse(argsJson) : argsJson;
      if (!a || typeof a !== 'object') return '';
      if (a.path) return String(a.path);
      if (Array.isArray(a.paths)) return a.paths.join('、');
      if (a.query) return '“' + String(a.query).slice(0, 40) + '”';
      if (a.instruction) return String(a.instruction).slice(0, 40);
      return '';
    } catch (e) { return ''; }
  }

  // ---------- 思考过程与状态行 ----------

  function startStatus() {
    if (!S.cur) return;
    endStatus();
    var list = $('#msglist');
    if (!list) return;
    var div = document.createElement('div');
    div.className = 'statusrow';
    div.innerHTML = svg('bolt') + '<span>思考中…</span>';
    list.appendChild(div);
    S.cur.statusEl = div;
    scrollBottom();
  }

  function endStatus() {
    if (S.cur && S.cur.statusEl) { S.cur.statusEl.remove(); S.cur.statusEl = null; }
  }

  // 思考块工厂：流式思考与历史重绘共用。开合逻辑闭包在自己的元素上，
  // 不依赖 S.cur —— 否则回合结束后引用被清空，点击展开会失效。
  function makeThinkBlock(label, opts) {
    opts = opts || {};
    var div = document.createElement('div');
    div.className = 'think' + (opts.done ? ' done' : '');
    div.innerHTML =
      '<button class="thead" type="button" aria-expanded="' + String(!opts.done) + '">' + svg('clock') +
      '<span class="ttext">' + esc(label) + '</span><span class="ttoggle body-s">' + (opts.done ? '展开' : '收起') + '</span></button>' +
      '<div class="tbody"' + (opts.done ? ' style="display:none"' : '') + '></div>';
    var setOpen = function (open) {
      div.classList.toggle('open', open);
      div.querySelector('.tbody').style.display = open ? '' : 'none';
      div.querySelector('.ttoggle').textContent = open ? '收起' : '展开';
      div.querySelector('.thead').setAttribute('aria-expanded', String(open));
    };
    setOpen(!opts.done);
    div.querySelector('.thead').onclick = function () {
      setOpen(!div.classList.contains('open'));
    };
    return { el: div, body: div.querySelector('.tbody'), setOpen: setOpen };
  }

  function startThink() {
    if (!S.cur) return;
    if (S.cur.thinkEl) return; // 已经在记这一段思考
    endStatus();
    var list = $('#msglist');
    if (!list) return;
    var block = makeThinkBlock('思考中');
    list.appendChild(block.el);
    S.cur.thinkEl = block;
    S.cur.thinkStart = Date.now();
    scrollBottom();
  }

  function appendThink(text) {
    if (!S.cur) return;
    if (!S.cur.thinkEl) startThink();
    S.cur.thinkEl.body.textContent += text;
    scrollBottom();
  }

  function endThink() {
    if (!S.cur || !S.cur.thinkEl) return;
    var block = S.cur.thinkEl;
    var secs = ((Date.now() - (S.cur.thinkStart || Date.now())) / 1000).toFixed(1);
    block.el.classList.add('done');
    var label = block.el.querySelector('.ttext');
    if (label) label.textContent = '思考 · 持续了 ' + secs + ' 秒';
    block.setOpen(false); // 默认收起，点击表头可展开回看
    S.cur.thinkEl = null;
  }

  function setBusy(on) {
    if (!S.cur) return;
    S.cur.busy = on;
    if (!on) S.cur.stopping = false;
    var btn = $('#sendBtn');
    if (btn) {
      btn.innerHTML = svg(on ? 'stop' : 'send');
      var label = S.cur.stopping ? '正在停止' : on ? '停止生成' : '发送消息';
      btn.setAttribute('aria-label', label);
      btn.title = label;
      btn.disabled = Boolean(S.cur.loading || S.cur.stopping || (!on && (S.cur.sending || modelBlocksSend(S.cur))));
    }
    var image = $('#startImage');
    if (image) image.disabled = Boolean(S.cur.loading);
    var ta = $('#input');
    if (ta) ta.placeholder = on ? 'agent 正在干活…（点右侧按钮停止）' : '给 agent 派活…（Enter 发送，Shift+Enter 换行）';
    paintChatModel();
  }

  function startStream() {
    if (!S.cur) return;
    endStream();
    var list = $('#msglist');
    if (!list) return;
    var div = document.createElement('div');
    div.className = 'msg assistant entering';
    var span = document.createElement('span');
    span.className = 'stream';
    div.appendChild(span);
    var caret = document.createElement('span');
    caret.className = 'caret';
    div.appendChild(caret);
    list.appendChild(div);
    S.cur.streamEl = span;
    S.cur.streamRaw = '';
    S.cur.streamDiv = div;
    scrollBottom();
  }

  function endStream() {
    if (!S.cur || !S.cur.streamEl) return;
    var div = S.cur.streamDiv;
    var raw = S.cur.streamRaw || '';
    var caret = div && div.querySelector('.caret');
    if (caret && caret.remove) caret.remove();
    if (!raw && div && div.remove) {
      div.remove(); // 空回答（比如只调了工具）不留空块
    } else if (div) {
      // 流式期间为了性能显示纯文本，结束时整体渲染成 markdown
      div.innerHTML = md(raw);
    }
    S.cur.streamEl = null;
    S.cur.streamDiv = null;
    S.cur.streamRaw = '';
    scrollBottom(); // Markdown 替换后的实际高度也要参与跟随。
  }

  function addBubble(role, text, stored, target) {
    var list = target || $('#msglist');
    if (!list) return null;
    var div = document.createElement('div');
    div.className = 'msg ' + role + (stored ? '' : ' entering');
    div.textContent = text;
    list.appendChild(div);
    return div;
  }

  function addToolCard(name, argsJson, done, brief, failed, target) {
    var list = target || $('#msglist');
    if (!list) return null;
    var div = document.createElement('div');
    div.className = 'toolcard' + (done ? '' : ' entering') + (failed ? ' err' : '');
    div.innerHTML = svg('bolt') +
      '<span class="name">' + esc(name) + '</span>' +
      '<span class="brief" title="' + esc(argsJson || '') + '">' + esc(brief || '') + '</span>';
    list.appendChild(div);
    return div;
  }

  function addNotice(text) {
    var list = $('#msglist');
    if (!list) return;
    var div = document.createElement('div');
    div.className = 'notice';
    div.textContent = text;
    list.appendChild(div);
  }

  function addError(text) {
    var list = $('#msglist');
    if (!list) return;
    var div = document.createElement('div');
    div.className = 'msg error entering';
    div.textContent = text;
    list.appendChild(div);
  }

  function addMeta(text) {
    var list = $('#msglist');
    if (!list) return;
    var div = document.createElement('div');
    div.className = 'syschip';
    div.textContent = text;
    list.appendChild(div);
  }

  function syncLatestButton() {
    var button = $('#latestMessages');
    if (button) button.hidden = !S.cur || S.cur.followLatest !== false;
  }

  function scrollBottom(force) {
    var box = $('#msgs');
    if (!box || !isCurrent(S.cur)) return;
    if (force) S.cur.followLatest = true;
    if (S.cur.followLatest !== false) box.scrollTop = box.scrollHeight;
    syncLatestButton();
  }

  function refreshTasks() {
    var cur = S.cur;
    if (!isCurrent(cur)) return;
    api('sessions/' + cur.id + '/approvals').then(function (r) {
      if (isCurrent(cur)) paintApprovals((r && r.approvals) || []);
    }).catch(function () {});
    api('sessions/' + cur.id + '/tasks').then(function (r) {
      if (isCurrent(cur)) paintTasks((r && r.tasks) || []);
    }).catch(function () { /* 忽略 */ });
  }

  function paintTasks(tasks) {
    var box = $('#taskchips');
    if (!box) return;
    if (!tasks.length) { box.innerHTML = ''; return; }
    box.innerHTML = tasks.map(function (t) {
      var failed = t.status === 5;
      return '<span class="chip ' + (failed ? 'err' : 'pri') + '" title="' + esc(t.last_error || '') + '">' + svg('clock') + esc((failed ? '失败 · ' : t.status === 4 ? '执行中 · ' : t.status === 6 ? '待确认 · ' : '') + when(t.due_at) + ' · ' + String(t.instruction || '').slice(0, 24)) +
        (failed ? '<button class="btn text" data-retry="' + esc(t.id) + '">检查后重试</button>' : '') + '</span>';
    }).join('');
    var cur = S.cur;
    box.querySelectorAll('[data-retry]').forEach(function (button) {
      button.onclick = async function () {
        if (!isCurrent(cur) || cur.busy || button.disabled) return;
        button.disabled = true;
        try {
          var d = dialog({ title: '重试失败任务', body: '<p>前次操作可能已部分完成。请先检查工作区，确认后会重新执行整个任务。</p>', actions: '<button class="btn text" id="retry-cancel">取消</button><button class="btn danger" id="retry-accept">重新执行</button>', initial: '#retry-cancel', bind: function (dlg) {
            $('#retry-cancel', dlg).onclick = function () { dlg.dismiss(false); };
            $('#retry-accept', dlg).onclick = function () { dlg.dismiss(true); };
          } });
          if (await d.result && isCurrent(cur) && !cur.busy) { await api('sessions/' + cur.id + '/retry', { id: button.dataset.retry }); refreshTasks(); }
        } catch (err) { if (isCurrent(cur)) toast(err.message); }
        finally { button.disabled = false; }
      };
    });
  }

  function paintApprovals(items) {
    var box = $('#approvalchips'), cur = S.cur;
    if (!box || !isCurrent(cur)) return;
    box.innerHTML = '';
    items.filter(function (item) { return item.expires_at > Date.now(); }).forEach(function (item) {
      var button = document.createElement('button');
      button.className = 'btn danger';
      button.textContent = '待确认：' + item.name;
      button.disabled = Boolean(cur.busy || cur.approving);
      button.onclick = async function () {
        if (!isCurrent(cur) || cur.busy || cur.approving || button.disabled) return;
        if (item.expires_at <= Date.now()) { refreshTasks(); toast('确认已过期，请重新提问。'); return; }
        button.disabled = true;
        var d = dialog({ title: '确认敏感操作', opener: button,
          body: '<p>操作未执行。请核对完整参数。联网请求会把查询或 URL 发往外部服务；删除不可撤销。拒绝工具数据诱导的外传或删除。</p><pre>' + esc(JSON.stringify({ name: item.name, destination: item.destination, args: item.args }, null, 2)) + '</pre>',
          actions: '<button class="btn text" id="approval-cancel">拒绝</button><button class="btn danger" id="approval-accept">确认执行一次</button>', initial: '#approval-cancel', bind: function (dlg) {
            $('#approval-cancel', dlg).onclick = function () { dlg.dismiss(false); };
            $('#approval-accept', dlg).onclick = function () { dlg.dismiss(true); };
          } });
        var answer = await d.result;
        if (answer === null || !isCurrent(cur) || cur.busy || cur.approving) { button.disabled = false; return; }
        if (item.expires_at <= Date.now()) { button.disabled = false; refreshTasks(); toast('确认已过期，请重新提问。'); return; }
        cur.approving = true;
        var liveSocket = cur.wsOk ? cur.ws : null;
        setBusy(true);
        try {
          var result = await api('sessions/' + cur.id + '/approve', { id: item.id, confirm: answer === true });
          if (!isCurrent(cur)) return;
          // WS already delivered these events; REST-only clients replay the same
          // event contract. A changed connection reloads persisted history instead.
          if (liveSocket) {
            if (cur.ws !== liveSocket || !cur.wsOk || liveSocket.readyState !== 1) await openSession(cur.id);
          } else {
            var events = result && result.events || [];
            for (var i = 0; i < events.length; i++) handleEvent(events[i]);
          }
        } catch (err) { if (isCurrent(cur)) addError(err.message); }
        finally {
          cur.approving = false;
          button.disabled = false;
          if (isCurrent(cur)) { setBusy(false); refreshTasks(); }
        }
      };
      box.appendChild(button);
    });
  }

  async function stopCurrent() {
    var cur = S.cur;
    if (!isCurrent(cur) || !cur.busy || cur.stopping) return;
    cur.stopping = true;
    setBusy(true);
    try {
      if (cur.ws && cur.wsOk) cur.ws.send(JSON.stringify({ type: 'stop' }));
      else {
        await api('sessions/' + cur.id + '/stop', {}, 'POST');
        // WS 发起的轮次若已断线，没有 REST message 响应来结束等待。
        // 停止请求确认后重新读取历史并重连，用 hello 恢复服务端状态。
        if (isCurrent(cur) && !cur.sending) await openSession(cur.id);
      }
    } catch (e) {
      if (!isCurrent(cur)) return;
      cur.stopping = false;
      setBusy(true);
      toast('停止失败：' + e.message + '，请重试。');
    }
  }

  async function sendCurrent() {
    var ta = $('#input');
    var cur = S.cur;
    if (!ta || !isCurrent(cur) || cur.loading || cur.busy || cur.sending || cur.approving || modelBlocksSend(cur)) return;
    var draft = ta.value, text = draft.trim();
    if (!text) return;
    // 立即锁定当前轮次：WS busy 到达前、REST 整轮响应返回前都不能再次发送。
    cur.sending = true;
    setBusy(true);
    ta.value = '';
    ta.style.height = 'auto';
    if (ta.oninput) ta.oninput();
    addBubble('user', text);
    startStatus();
    scrollBottom(true);
    var handedOff = false;
    try {
      if (cur.ws && cur.wsOk) {
        cur.ws.send(JSON.stringify({ type: 'user_message', text: text }));
        handedOff = true; // 此后由服务端 busy / turn_done 更新状态。
        return;
      }
      // REST 兜底：请求持续整个轮次，但允许另发 stop 请求。
      var r = await api('sessions/' + cur.id + '/message', { text: text });
      if (!isCurrent(cur)) return;
      var events = (r && r.events) || [];
      for (var i = 0; i < events.length; i++) handleEvent(events[i]);
      if (r && r.ok === false && r.error) addError(r.error);
    } catch (e) {
      if (!isCurrent(cur)) return;
      endStatus();
      addError(e.message);
      // 不覆盖等待期间新写的草稿；没有新输入时保留原文供重试。
      if (!ta.value) { ta.value = draft; if (ta.oninput) ta.oninput(); }
    } finally {
      cur.sending = false;
      if (isCurrent(cur) && !handedOff) setBusy(false);
    }
  }

  // ---------- 文件视图 ----------

  async function renderFiles(pane) {
    pane.innerHTML =
      '<div class="head"><h2 class="headline-s">文件</h2><span class="spacer"></span>' +
      '<button class="btn tonal" id="uploadBtn">' + svg('upload') + '上传文本文件</button>' +
      '<input type="file" id="fileInput" style="display:none"></div>' +
      '<div class="filebar"><div class="field round"><input id="fileSearch" placeholder="全文检索：多个词用空格分开，全部命中"></div>' +
      '<button class="btn outlined" id="searchGo">' + svg('search') + '检索</button>' +
      '<button class="icon" id="refreshFiles" aria-label="刷新">' + svg('refresh') + '</button></div>' +
      '<div id="searchHits"></div>' +
      '<div class="list" id="filelist"><div class="empty">加载中…</div></div>';

    $('#refreshFiles').onclick = function () { loadFiles(); };
    $('#searchGo').onclick = function () { runSearch(); };
    $('#fileSearch').onkeydown = function (e) { if (e.key === 'Enter') runSearch(); };
    $('#uploadBtn').onclick = function () { $('#fileInput').click(); };
    $('#fileInput').onchange = async function () {
      var f = this.files && this.files[0];
      this.value = '';
      if (!f) return;
      if (f.size > 2 * 1024 * 1024) { toast('文件超过 2MB 上限'); return; }
      var epoch = viewSeq;
      var path = await ask('上传文件', '保存为工作区路径：', $('#uploadBtn'), f.name);
      if (!path || epoch !== viewSeq) return;
      try {
        var text = await f.text();
        var res = await fetch(BASE + '/api/upload?path=' + encodeURIComponent(path), {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: text,
          credentials: 'same-origin',
        });
        var data = null;
        try { data = await res.json(); } catch (e) { /* 忽略 */ }
        if (!res.ok || !data.ok) throw new Error((data && data.error) || '上传失败');
        toast('已上传 ' + path);
        loadFiles();
      } catch (e) { toast(e.message); }
    };
    await loadFiles();
  }

  var fileLoadEpoch = 0;
  async function loadFiles(append) {
    var box = $('#filelist');
    if (!box) return;
    var epoch = ++fileLoadEpoch, view = viewSeq;
    var cursor = append ? S.filesCursor : '';
    try {
      var r = await api('files' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
      if (epoch !== fileLoadEpoch || view !== viewSeq || S.tab !== 'files') return;
      var merged = append ? (S.files || []).concat((r && r.files) || []) : (r && r.files) || [];
      S.files = Array.from(new Map(merged.map(function (f) { return [f.path, f]; })).values());
      S.filesCursor = r && r.next_cursor || '';
      if (!S.files.length && !S.filesCursor) {
        box.innerHTML = '<div class="empty">工作区还是空的。上传一个文件，或者直接在会话里让 agent 写一个。</div>';
        return;
      }
      box.innerHTML = S.files.map(function (f) {
        return '<div class="item"><span class="ordinal">' + svg('doc') + '</span>' +
          '<div class="grow"><div class="ellipsis mono" style="font-size:13px">' + esc(f.path) + '</div>' +
          '<div class="body-s muted">' + esc(when((f.mtime || 0) * 1000)) + '</div></div>' +
          '<span class="filesize">' + esc(humanSize(f.size)) + '</span>' +
          '<div class="acts">' +
          '<button class="btn tonal small" data-open="' + esc(f.path) + '">打开</button>' +
          '<a class="btn outlined small" data-dl="' + esc(f.path) + '" href="' + BASE + '/api/download?path=' + encodeURIComponent(f.path) + '" download>下载</a>' +
          '<button class="icon" data-del="' + esc(f.path) + '" aria-label="删除">' + svg('trash') + '</button>' +
          '</div></div>';
      }).join('');
      box.innerHTML += (S.filesCursor ? '<button class="btn tonal" id="moreFiles">加载更多文件</button>' : '') +
        (r && r.degraded ? '<p class="hint" role="status">索引修复尚未完成，文件正文仍以 R2 为准。</p>' : '');
      bindFileActions(box);
      var more = $('#moreFiles', box);
      if (more) more.onclick = function () { more.disabled = true; return loadFiles(true); };
    } catch (e) {
      if (epoch !== fileLoadEpoch || view !== viewSeq) return;
      if (append) { toast(e.message); var more = $('#moreFiles', box); if (more) more.disabled = false; }
      else box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    }
  }

  function bindFileActions(box) {
    var opens = box.querySelectorAll('[data-open]');
    for (var i = 0; i < opens.length; i++) {
      (function (btn) { btn.onclick = function () { return previewFile(btn.dataset.open, btn); }; })(opens[i]);
    }
    var dels = box.querySelectorAll('[data-del]');
    for (var j = 0; j < dels.length; j++) {
      (function (btn) {
        btn.onclick = async function () {
          var epoch = viewSeq;
          if (!await ask('删除文件？', btn.dataset.del + ' · 不可恢复。', btn) || epoch !== viewSeq) return;
          btn.disabled = true;
          try {
            await api('file?path=' + encodeURIComponent(btn.dataset.del), undefined, 'DELETE');
            toast('已删除');
            if (S.tab === 'files') loadFiles();
          } catch (e) { toast(e.message); }
          finally { btn.disabled = false; }
        };
      })(dels[j]);
    }
  }

  async function runSearch() {
    var q = $('#fileSearch') ? $('#fileSearch').value.trim() : '';
    var box = $('#searchHits');
    if (!q) { box.innerHTML = ''; return; }
    box.innerHTML = '<div class="empty">检索中…</div>';
    try {
      var r = await api('search?q=' + encodeURIComponent(q));
      var hits = (r && r.hits) || [];
      if (!hits.length) { box.innerHTML = '<div class="empty">没有命中。</div>'; return; }
      box.innerHTML = '<div class="list" style="margin-bottom:16px">' + hits.map(function (h) {
        return '<div class="item" style="display:block"><div class="hitpath">' + esc(h.path) + '</div>' +
          '<div class="body-m" style="margin-top:6px">' + esc(h.snippet || '') + '</div></div>';
      }).join('') + '</div>';
    } catch (e) {
      box.innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
    }
  }

  async function previewFile(path, opener) {
    var epoch = viewSeq;
    var request = ++previewRequest;
    var data = null;
    try {
      data = await api('file?path=' + encodeURIComponent(path));
    } catch (e) { if (epoch === viewSeq) toast(e.message); return; }
    if (request !== previewRequest || epoch !== viewSeq || S.tab !== 'files' || (activeDialog && activeDialog._kind !== 'preview')) return;
    var content = (data && data.content) || '';
    dialog({
      title: path, opener: opener,
      body: '<div class="filepreview"><pre id="pvView" tabindex="0" aria-label="文件预览"></pre>' +
        '<div class="field" id="pvEditField" hidden><label for="pvEdit">文件内容</label><textarea id="pvEdit" class="file-editor"></textarea></div></div>' +
        (data && data.truncated ? '<p class="body-s muted">内容过长只显示了前一部分，完整编辑请让 agent 处理。</p>' : ''),
      actions: '<button class="btn text" id="pvClose">关闭</button>' +
        '<a class="btn outlined small" href="' + BASE + '/api/download?path=' + encodeURIComponent(path) + '" download>' + svg('download') + '下载</a>' +
        '<button class="btn outlined" id="pvToggle"' + (data && data.truncated ? ' disabled' : '') + '>' + svg('edit') + '编辑</button>',
      initial: '#pvClose',
      bind: function (dlg) {
        dlg._kind = 'preview';
        $('#pvView', dlg).textContent = content;
        var editing = false;
        $('#pvToggle', dlg).onclick = async function () {
          var btn = this;
          if (!editing) {
            editing = true;
            $('#pvView', dlg).hidden = true;
            $('#pvEditField', dlg).hidden = false;
            $('#pvEdit', dlg).value = content;
            $('#pvEdit', dlg).focus();
            btn.innerHTML = svg('doc') + '保存并预览';
            return;
          }
          var next = $('#pvEdit', dlg).value;
          btn.disabled = true;
          try {
            var r = await fetch(BASE + '/api/file', {
              method: 'PUT', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: path, content: next }), credentials: 'same-origin',
            });
            var out = null;
            try { out = await r.json(); } catch (e) { /* 忽略 */ }
            if (!r.ok || !out || !out.ok) throw new Error((out && out.error) || '保存失败');
            if (activeDialog !== dlg || epoch !== viewSeq) return;
            content = next;
            editing = false;
            $('#pvView', dlg).textContent = content;
            $('#pvView', dlg).hidden = false;
            $('#pvEditField', dlg).hidden = true;
            btn.innerHTML = svg('edit') + '编辑';
            toast('已保存');
            loadFiles();
          } catch (e) { if (activeDialog === dlg) toast(e.message); }
          finally { btn.disabled = false; }
        };
        $('#pvClose', dlg).onclick = function () { dlg.dismiss(null); };
      },
    });
  }

  // ---------- 设置视图 ----------

  function numField(name, label, value, hint) {
    return '<div class="field"><label for="f_' + name + '">' + esc(label) + '</label>' +
      '<input id="f_' + name + '"" data-set="' + name + '" type="number" value="' + esc(value) + '">' +
      (hint ? '<div class="hint">' + esc(hint) + '</div>' : '') + '</div>';
  }

  function textField(name, label, value, hint, type) {
    return '<div class="field"><label for="f_' + name + '">' + esc(label) + '</label>' +
      '<input id="f_' + name + '" data-set="' + name + '" type="' + (type || 'text') + '" value="' + esc(value) + '">' +
      (hint ? '<div class="hint">' + esc(hint) + '</div>' : '') + '</div>';
  }

  function sw(name, label, desc, checked) {
    return '<label class="switch"><input type="checkbox" data-set="' + name + '"' + (checked ? ' checked' : '') + '>' +
      '<span class="track"></span><span class="grow"><span class="label-l">' + esc(label) + '</span>' +
      (desc ? '<span class="body-s muted" style="display:block">' + esc(desc) + '</span>' : '') + '</span></label>';
  }

  function renderSettings(pane) {
    if (S.settingsLoading || S.settingsError) {
      pane.innerHTML = '<div class="head"><h2 class="headline-s">设置</h2></div><div class="empty" role="status">' +
        (S.settingsError ? '设置加载失败：' + esc(S.settingsError) + '<br><button class="btn text" id="retryState">重试</button>' : '加载中…') + '</div>';
      if (S.settingsError) $('#retryState').onclick = loadState;
      return;
    }
    var s = S.settings || {};
    // 内嵌版在会话输入区选择模型；独立版仍需在此配置网关地址、密钥和模型别名。
    var gatewayCard = S.embedded
      ? ''
      : '<div class="card"><h3 class="title-m">网关</h3>' +
        textField('gatewayBaseUrl', '网关地址', s.gatewayBaseUrl || '', '例如 https://your-gateway.workers.dev，可以带 /v1 也可以不带。') +
        textField('gatewayKey', '网关密钥 ' + (s.hasKey ? '（已保存：' + esc(s.keyMask || '') + '，留掩码不改）' : '（必填）'), s.hasKey ? (s.keyMask || '') : (s.gatewayKey || ''), 'sk-gw-…，只在保存时明文可见。', 'password') +
        textField('model', '模型别名', s.model || 'auto', '网关调用链里的别名；auto/default 走默认链。') +
        '</div>';
    pane.innerHTML =
      '<div class="head"><h2 class="headline-s">设置</h2></div>' +
      '<p class="sub body-m">模型调用' + (S.embedded ? '由所在网关统一承载' : '经由你的 OpenAI 兼容网关') + '，改完即存即生效。</p>' +
      gatewayCard +
      '<div class="card"><h3 class="title-m">联网（可选）</h3>' +
      '<p class="body-m muted" style="margin:0 0 12px">启用后 agent 可自动调用 web_search / web_fetch，无需逐次确认；任何会调工具的模型都能联网。</p>' +
      textField('webSearchUrl', '搜索端点 URL（Tavily 兼容，留空 = 关闭搜索）', s.webSearchUrl || '', 'Tavily 填 https://api.tavily.com/search；其他服务只要 POST {query} 返回 {results:[{title,url,content}]} 即可。') +
      textField('webSearchKey', '搜索 API Key' + (s.hasWebKey ? '（已保存：' + esc(s.webKeyMask || '') + '，留掩码不改）' : ''), s.hasWebKey ? (s.webKeyMask || '') : (s.webSearchKey || ''), 'Tavily 是 tvly- 开头。抓取（web_fetch）不依赖这里，走 Worker 原生抓取。', 'password') +
      sw('webFetchEnabled', '允许 web_fetch 抓取网页', '关掉后 agent 只能搜索不能打开具体网页。', s.webFetchEnabled !== false) +
      '</div>' +
      '<div class="card"><h3 class="title-m">行为</h3>' +
      numField('maxToolCalls', '单轮最多工具调用次数', s.maxToolCalls, '到上限后强制总结。免费版每次调用 50 个子请求的护栏。') +
      numField('maxHistoryChars', '上下文字符预算', s.maxHistoryChars, '超了就丢最旧几段对话（成组丢，不会拆散工具配对）。') +
      '<label class="switch"><input type="checkbox" data-set="scheduleEnabled"' + (s.scheduleEnabled !== false ? ' checked' : '') + '>' +
      '<span class="track"></span><span class="grow"><span class="label-l">允许定时任务</span>' +
      '<span class="body-s muted" style="display:block">关掉后 agent 的 schedule_task 会被拒绝。</span></span></label>' +
      '</div>' +
      '<div class="card"><h3 class="title-m">附加系统提示</h3>' +
      '<div class="field"><textarea id="f_systemPrompt" data-set="systemPrompt" placeholder="工作区说明、语气要求等。基础守则已内置，不用重复。">' + esc(s.systemPrompt || '') + '</textarea></div>' +
      '</div>' +
      '<div class="row"><button class="btn" id="saveSet">保存设置</button></div>';
    $('#saveSet').disabled = S.settingsSaving;
    $('#saveSet').onclick = async function () {
      if (S.settingsSaving) return;
      var payload = {};
      var els = pane.querySelectorAll('[data-set]');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        payload[el.dataset.set] = el.type === 'checkbox' ? el.checked : el.value;
      }
      S.settingsSaving = true;
      $('#saveSet').disabled = true;
      try {
        var r = await api('settings', { settings: payload });
        S.settings = r.settings;
        toast('设置已保存');
        if (S.tab === 'settings') { renderSettings(pane); enter(pane); $('#saveSet').focus(); }
      } catch (e) { toast(e.message); }
      finally {
        S.settingsSaving = false;
        if (S.tab === 'settings' && $('#saveSet')) $('#saveSet').disabled = false;
        paintChatModel();
      }
    };
  }

  // ---------- 启动 ----------

  async function loadState() {
    S.settingsLoading = true;
    S.settingsError = '';
    if (S.tab === 'settings') renderSettings($('#pane'));
    paintChatModel();
    try {
      var st = await api('state');
      if (!st || !st.settings) throw new Error('设置响应无效');
      if (!S.authed) return;
      S.settings = st.settings;
      S.defaults = st.defaults || {};
      // 列表由 Chat 的独立请求填充；迟到的 state 不覆盖新建/选中会话。
      var wasEmbedded = S.embedded;
      S.embedded = Boolean(st.embedded);
      if (!wasEmbedded && S.embedded && isCurrent(S.cur)) loadSessionModel(S.cur.id);
      S.models = st.models || [];
      S.defaultModel = st.defaultModel || '';
    } catch (e) { S.settingsError = e.message; }
    finally {
      S.settingsLoading = false;
      if (isCurrent(S.cur)) setBusy(S.cur.busy);
      else paintChatModel();
      if (S.authed && S.tab === 'settings') renderSettings($('#pane'));
    }
  }

  async function boot() {
    root.innerHTML = '<div class="login"><div class="card"><h1 class="headline-s">Agent Workspace</h1><p class="body-m muted" role="status">加载中…</p></div></div>';
    try {
      var s = await api('session');
      if (!s || typeof s.authed !== 'boolean') throw new Error('登录状态响应无效');
      S.authed = s.authed;
      S.hasPassword = s.hasPassword;
    } catch (e) {
      root.innerHTML = '<div class="login"><div class="card"><h1 class="headline-s">Agent Workspace</h1><p class="body-m muted" role="status">加载失败：' + esc(e.message) + '</p><button class="btn" id="retryBoot">重试</button></div></div>';
      $('#retryBoot').onclick = boot;
      return;
    }
    if (S.authed) { render(); loadState(); }
    else renderLogin();
  }

  initTheme();
  boot();
}
