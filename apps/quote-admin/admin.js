'use strict';

const app = document.querySelector('#app');
const dialog = document.querySelector('#editor');
const notice = document.querySelector('#notice');
const sections = [
  { id: 'quotes', label: '报价管理', group: '报价业务', permission: 'quotes', description: '维护型号、规格和收货报价，保存后同步至小程序。' },
  { id: 'drafts', label: '型号草稿箱', group: '报价业务', permission: 'quotes', description: '查看以往型号与规格，按原报价和收货状态恢复发布。' },
  { id: 'contacts', label: '采销信息', group: '报价业务', permission: 'quotes', description: '维护小程序首页显示的采销联系方式。' },
  { id: 'users', label: '用户审核', group: '用户管理', permission: 'users', description: '审核看价申请并管理用户的访问权限。' },
  { id: 'presence', label: '近期活跃', group: '用户管理', permission: 'presence', description: '按账号汇总小程序的近期访问情况。' },
  { id: 'homeContent', label: '小程序内容', group: '后台管理', permission: 'content', description: '管理首页轮播、收货地址和「我的」企业微信客服。' },
  { id: 'audit', label: '操作日志', group: '后台管理', permission: 'audit', description: '查看管理员的报价与权限变更记录。' },
  { id: 'accounts', label: '管理员管理', group: '后台管理', permission: 'accounts', description: '维护管理员姓名、后台权限和启用状态。' },
  { id: 'settings', label: '管理设置', group: '后台管理', description: '管理当前登录账号与活跃统计设置。' }
];
const accessLabels = { unapplied: '未申请', pending: '待审核', approved: '已通过', rejected: '已拒绝', revoked: '已撤销' };
const actionLabels = { approve: '通过', reject: '拒绝', revoke: '撤销权限', restore: '恢复权限' };
const pageLabels = { home: '首页', quote: '行情报价', profile: '我的', approval: '申请状态' };
const quoteLabels = { full: '已收满', receiving: '收货中' };
const permissions = { quotes: '报价及采销维护', users: '用户审批及资料', presence: '近期活跃', settings: '活跃统计设置', content: '小程序内容管理', audit: '查看操作日志' };
const usernameRules = '3–64 个字符，首字符为小写字母或数字，可使用小写字母、数字、点、下划线或连字符。';
const usernameAttributes = 'minlength="3" maxlength="64" pattern="[a-z0-9][a-z0-9_.\\x2d]{2,63}" autocapitalize="none" spellcheck="false" required';
const mainReceivingCondition = '主收型号';
const stampFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false });
const moneyFormat = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', minimumFractionDigits: 0, maximumFractionDigits: 2 });
const compactStampFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const pages = Object.create(null);
const offsets = { drafts: 0, users: 0, presence: 0, audit: 0 };
const pageSizes = { drafts: 30, users: 30, presence: 30, audit: 100 };
const modelPublicationRequests = new Map();
let admin = null;
let adminDisplayName = '';
let section = '';
let pageSerial = 0;
let presenceSerial = 0;
let presenceSummary = null;
let brandFilter = '';
const brandUsageKey = 'longcheng.quote-admin.brand-usage.v1';
let brandUsage = readBrandUsage({});
let openShelfUsage = null;
let userFilter = 'pending';
let noticeTimer;
let liveTimer;
let editorBusy = false;
const desktopMedia = typeof matchMedia === 'function' ? matchMedia('(min-width: 900px)') : null;
let desktopLayout = desktopMedia?.matches === true;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}
function stamp(value) {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? '—' : stampFormat.format(date);
}
function money(cents) {
  return Number.isSafeInteger(cents) ? moneyFormat.format(cents / 100) : '—';
}
function compactStamp(value) {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? '—' : compactStampFormat.format(date);
}
function icon(name) {
  const paths = {
    quotes: '<rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h5M8 16h7"/>',
    drafts: '<path d="M4 9h16v11H4zM3 4h18v5H3zM10 13h4"/>',
    contacts: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="M6 16c0-3 6-3 6 0M15 9h3M15 13h3"/>',
    homeContent: '<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M10 5h4M10 18h4"/>',
    users: '<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2M16 10l2 2 4-4"/>',
    presence: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
    audit: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    accounts: '<circle cx="8" cy="8" r="3"/><path d="M2 20v-2a6 6 0 0 1 10-4M16 14v7M14 19h4"/><circle cx="16" cy="11" r="3"/>',
    settings: '<path d="M12 3l2 3 4-.2.2 4 2.8 2-2.8 2-.2 4-4-.2-2 3-2-3-4 .2-.2-4L3 12l2.8-2 .2-4 4 .2z"/><circle cx="12" cy="12" r="3"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    edit: '<path d="M15 5l4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15z"/>',
    history: '<path d="M3 10a9 9 0 1 1 1 7M3 4v6h6M12 7v5l3 2"/>',
    archive: '<path d="M4 9h16v11H4zM3 4h18v5H3zM9 13h6"/>',
    check: '<path d="M5 12l4 4L19 6"/>',
    full: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    logout: '<path d="M9 4H4v16h5M14 8l4 4-4 4M9 12h9"/>',
    chevron: '<path d="M9 5l7 7-7 7"/>'
  };
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.quotes}</svg>`;
}
function priceCents(input) {
  if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/.test(input)) throw new Error('请输入有效价格，最多两位小数。');
  const [whole, decimal = ''] = input.split('.');
  const cents = Number(whole) * 100 + Number(decimal.padEnd(2, '0'));
  if (cents <= 0 || cents > 100000000) throw new Error('价格须大于 0 且不超过 1,000,000 元。');
  return cents;
}
function requestKey() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map(value => value.toString(16).padStart(2, '0')).join('');
}
function brandName(value) {
  return quoteBrands.presetFor(value)?.name || value;
}

function boardBrands(data) {
  const records = new Map((data.brands || []).map(brand => [brand.id, { ...brand, name: brand.name || brand.id }]));
  for (const quote of data.quotes || []) {
    if (!records.has(quote.brand)) records.set(quote.brand, { id: quote.brand, name: quote.brand });
  }
  return quoteBrands.orderBrands([...records.values()], data.quotes || []);
}

function readBrandUsage(fallback) {
  try {
    const saved = JSON.parse(localStorage.getItem(brandUsageKey));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
  } catch (_) { /* Keep the in-memory ranking when browser storage is unavailable. */ }
  return fallback;
}

function brandUses(counts, brand) {
  const count = counts[brand.presetId || brand.id];
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function emptyBrandsByUsage(catalog, counts) {
  return catalog.filter(brand => brand.modelCount === 0)
    .sort((a, b) => brandUses(counts, b) - brandUses(counts, a));
}

function selectBrandFilter(id) {
  if (section !== 'quotes' || !can('quotes') || !pages.quotes) return false;
  const brand = id && boardBrands(pages.quotes).find(item => item.id === id);
  if (id && !brand) return false;
  if (brand) {
    const counts = readBrandUsage(brandUsage);
    if (desktopLayout && !brand.modelCount) openShelfUsage = openShelfUsage || counts;
    else openShelfUsage = null;
    brandUsage = { ...counts, [brand.presetId || brand.id]: Math.min(Number.MAX_SAFE_INTEGER, brandUses(counts, brand) + 1) };
    try { localStorage.setItem(brandUsageKey, JSON.stringify(brandUsage)); } catch (_) { /* Use this session's counts. */ }
  } else openShelfUsage = null;
  brandFilter = id || '';
  render();
  return true;
}

function brandTab(brand) {
  const logo = brand.presetId ? `<img src="./quote-brands/${brand.presetId}.png" alt="" width="43" height="23">` : '';
  return `<button class="brand-tab" data-action="filter-brand" data-id="${esc(brand.id)}" type="button" aria-pressed="${brandFilter === brand.id}">${logo}<span>${esc(brand.name)}</span><small>${brand.modelCount}</small></button>`;
}

function conditionList(text, marked, original) {
  const supplied = text.split('\n').map(line => line.trim()).filter(Boolean);
  const terms = [...new Set(supplied.filter(term => term !== mainReceivingCondition))];
  if (marked || supplied.includes(mainReceivingCondition)) {
    const position = original.indexOf(mainReceivingCondition);
    terms.splice(position < 0 ? terms.length : position, 0, mainReceivingCondition);
  }
  return terms;
}

function mainReceivingBadge(quote) {
  return quote.status === 'receiving' && quote.conditions.includes(mainReceivingCondition)
    ? '<span class="main-quote-label">主收</span>' : '';
}

function archiveButtons(group) {
  const byBrand = new Map();
  for (const quote of group) {
    if (!byBrand.has(quote.brand)) byBrand.set(quote.brand, quote);
  }
  return [...byBrand.values()].map(quote => {
    const label = byBrand.size === 1 ? '移入草稿箱' : '归档 ' + quote.brand;
    return `<button class="flat model-action" data-action="quote-draft" data-id="${esc(quote.id)}" type="button" aria-label="将 ${esc(quote.brand)} ${esc(quote.model)} 移入草稿箱">${icon('archive')}<span>${esc(label)}</span></button>`;
  }).join('');
}

function option(value, label, selected) {
  return `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(label)}</option>`;
}
function badge(value, labels) {
  return `<span class="badge" data-state="${esc(value)}">${esc(labels[value] || '—')}</span>`;
}
function avatar(user, compact = false) {
  const name = user.nickname || '微信用户';
  const image = typeof user.avatarDataUrl === 'string' && /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(user.avatarDataUrl);
  const initial = Array.from(name.trim())[0] || '用';
  return `<span class="avatar${compact ? ' avatar-small' : ''}" title="${esc(name)}" aria-hidden="true">${image ? `<img alt="" src="${esc(user.avatarDataUrl)}">` : esc(initial)}</span>`;
}
function brand() {
  return '<div class="brand"><img src="./brand-golden-dragon.png" alt=""><div><strong>龍成明仓</strong><span>报价管理后台</span></div></div>';
}
function can(permission) {
  return Boolean(admin?.permissions.includes(permission));
}
function canNavigate(view) {
  if (view.id === 'accounts') return admin?.canManageAccounts === true;
  return view.id === 'settings' || can(view.permission);
}

function renderNavigation(allowed) {
  const groups = [...new Set(allowed.map(item => item.group))];
  return groups.map(group => `<div class="nav-group"><p>${group}</p>${allowed
    .filter(item => item.group === group)
    .map(item => `<button data-action="section" data-id="${item.id}" type="button"><span class="nav-icon" aria-hidden="true">${desktopLayout ? icon(item.id) : ''}</span>${desktopLayout ? `<span>${item.label}</span>` : item.label}</button>`)
    .join('')}</div>`).join('');
}

async function api(path, { method = 'GET', data, key } = {}) {
  const session = admin;
  const headers = { Accept: 'application/json' };
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  let response;
  try {
    response = await fetch('/api/v1/admin' + path, {
      method, headers, cache: 'no-store', credentials: 'same-origin',
      ...(method === 'GET' ? {} : { body: JSON.stringify(data ?? {}) })
    });
  } catch {
    throw new Error('连接失败，请检查网络后重试。');
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && session && admin === session && path !== '/login' && path !== '/logout') showLogin('管理会话已失效，请重新登录。');
    const error = new Error(body.error?.message || `服务请求失败（${response.status}）。`);
    error.code = body.error?.code;
    error.status = response.status;
    throw error;
  }
  return body;
}

function showNotice(message) {
  notice.textContent = message;
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 4500);
}
function formError(form, message) {
  const field = form.querySelector('[data-error]');
  field.textContent = message;
  field.hidden = !message;
}
function showLogin(message = '') {
  admin = null;
  adminDisplayName = '';
  section = '';
  pageSerial += 1;
  presenceSerial += 1;
  presenceSummary = null;
  editorBusy = false;
  for (const key of Object.keys(pages)) delete pages[key];
  for (const key of Object.keys(offsets)) offsets[key] = 0;
  modelPublicationRequests.clear();
  brandFilter = '';
  openShelfUsage = null;
  userFilter = 'pending';
  clearTimeout(liveTimer);
  if (dialog.open) dialog.close();
  dialog.replaceChildren();
  app.innerHTML = `<div class="sign-in"><div class="sign-card">
    <div class="sign-brand">${brand()}${desktopLayout ? '<div class="sign-story"><span class="eyebrow">LONGCHENG MINGCANG</span><h2>明价现款，<br>从容掌握每一份报价。</h2><p>型号、报价与合作伙伴，<br>在一个工作台有序维护。</p></div><p class="sign-footnote">龍成明仓 · 独立收货报价</p>' : ''}</div>
    <section class="sign-content" aria-labelledby="sign-title">
      ${desktopLayout ? '<span class="eyebrow">管理工作台</span><h1 id="sign-title">欢迎回来</h1><p class="sign-description">登录管理员账号，继续你的报价工作。</p>' : '<h1 id="sign-title">管理员登录</h1>'}
      <form id="login-form" class="form-flow">
        <label>登录账号<input name="username"${desktopLayout ? ' placeholder="请输入管理员账号"' : ''} autocomplete="username" maxlength="100" required autofocus></label>
        <label>登录密码<input name="password"${desktopLayout ? ' placeholder="请输入登录密码"' : ''} type="password" autocomplete="current-password" maxlength="256" required></label>
        <p data-error class="error" role="alert"${message ? '' : ' hidden'}>${esc(message)}</p>
        <button class="primary" type="submit">${desktopLayout ? '登录管理后台' : '登录'}</button>
      </form>
    </section>
  </div></div>`;
  const form = app.querySelector('#login-form');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    const data = new FormData(form);
    button.disabled = true;
    button.textContent = '正在登录…';
    formError(form, '');
    try {
      const response = await api('/login', { method: 'POST', data: { username: data.get('username').trim(), password: data.get('password') } });
      form.reset();
      const current = response.admin || (await api('/session')).admin;
      await showDashboard(current).catch(error => {
        if (error.status === 401) showLogin('管理会话已失效，请重新登录。');
        else showSessionRestoreError(error);
      });
    } catch (error) {
      form.querySelector('[name="password"]').value = '';
      formError(form, error.message);
    } finally {
      button.disabled = false;
      button.textContent = desktopLayout ? '登录管理后台' : '登录';
      syncWorkspaceLayout();
    }
  });
}

async function showDashboard(identity) {
  if (!Array.isArray(identity?.permissions)) return showLogin('未获取到管理权限。');
  admin = identity;
  const details = await api('/account');
  if (admin !== identity) return;
  admin = { ...identity, canManageAccounts: details?.canManageAccounts === true };
  adminDisplayName = details?.account?.displayName || admin.username || admin.userId;
  mountWorkspace();
}
function mountWorkspace() {
  const previousSection = section;
  const allowed = sections.filter(canNavigate);
  const accountName = adminDisplayName || admin.username || admin.userId;
  app.innerHTML = desktopLayout ? `<div class="workspace">
    <aside class="sidebar" id="workspace-sidebar">
      ${brand()}
      <nav aria-label="后台菜单">${renderNavigation(allowed)}</nav>
      <div class="sidebar-account"><span class="account-avatar" aria-hidden="true">${esc(Array.from(accountName || '管')[0])}</span>
        <div class="account-text"><strong>${esc(accountName)}</strong><small>${admin.canManageAccounts ? '主管理员' : '管理员'}</small></div>
        <button class="flat icon-button" data-action="logout" type="button" aria-label="退出登录" title="退出登录">${icon('logout')}</button></div>
    </aside>
    <div class="main-area">
      <div class="workspace-bar"><div class="workspace-breadcrumb"><span>管理后台</span><span class="breadcrumb-divider">/</span><strong id="workspace-section-label">报价管理</strong></div><span class="workspace-status">龍成明仓 · 行情工作台</span></div>
      <header class="page-header"><div id="section-heading"></div><div class="header-actions">
        ${can('presence') ? '<button class="live-chip" data-action="section" data-id="presence" type="button"><span class="live-dot"></span><span id="presence-chip">近期活跃</span><span id="presence-preview" class="avatar-stack" aria-hidden="true"></span></button>' : ''}
        <button class="secondary refresh" data-action="refresh" type="button">${icon('refresh')}<span>刷新数据</span></button>
      </div></header>
      <section id="content"></section>
    </div>
  </div>` : renderMobileWorkspace(allowed, accountName);
  navigate(allowed.some(view => view.id === previousSection) ? previousSection : allowed[0].id);
  if (can('presence')) schedulePresence(true);
}
function syncWorkspaceLayout() {
  const nextDesktopLayout = desktopMedia?.matches === true;
  if (nextDesktopLayout === desktopLayout || dialog.open || editorBusy) return;
  const form = app.querySelector('#login-form');
  if (form?.querySelector('[type="submit"]').disabled) return;
  desktopLayout = nextDesktopLayout;
  if (admin && app.querySelector('#content')) {
    mountWorkspace();
  } else if (form) {
    const username = form.querySelector('[name="username"]').value;
    const password = form.querySelector('[name="password"]').value;
    const focusedField = document.activeElement?.name;
    showLogin(form.querySelector('[data-error]').textContent);
    const restoredForm = app.querySelector('#login-form');
    restoredForm.querySelector('[name="username"]').value = username;
    restoredForm.querySelector('[name="password"]').value = password;
    if (focusedField === 'username' || focusedField === 'password') restoredForm.querySelector(`[name="${focusedField}"]`).focus();
  }
}
function renderMobileWorkspace(allowed, accountName) {
  return `<div class="workspace">
    <aside class="sidebar">
      ${brand()}
      <nav aria-label="后台菜单">${renderNavigation(allowed)}</nav>
      <div class="sidebar-account"><span class="account-avatar" aria-hidden="true">${esc(Array.from(accountName || '管')[0])}</span>
        <div class="account-text"><strong>${esc(accountName)}</strong><small>${admin.canManageAccounts ? '主管理员' : '管理员'}</small></div>
        <button class="flat" data-action="logout" type="button">退出</button></div>
    </aside>
    <div class="main-area">
      <header class="page-header"><div id="section-heading"></div><div class="header-actions">
        ${can('presence') ? '<button class="live-chip" data-action="section" data-id="presence" type="button"><span class="live-dot"></span><span id="presence-chip">近期活跃</span><span id="presence-preview" class="avatar-stack" aria-hidden="true"></span></button>' : ''}
        <button class="secondary refresh" data-action="refresh" type="button"><span aria-hidden="true">↻</span>刷新</button>
      </div></header>
      <section id="content"></section>
    </div>
  </div>`;
}
function navigate(id) {
  const view = sections.find(item => item.id === id);
  if (!view || !canNavigate(view)) return;
  openShelfUsage = null;
  section = id;
  for (const button of app.querySelectorAll('nav [data-action="section"]')) {
    if (button.dataset.id === id) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  const breadcrumb = app.querySelector('#workspace-section-label');
  if (breadcrumb) breadcrumb.textContent = view.label;
  app.querySelector('#section-heading').innerHTML = `${desktopLayout ? `<span class="eyebrow">${view.group}</span>` : ''}<h1>${view.label}</h1><p>${view.description}</p>`;
  render();
  void loadSection();
}
function empty(message) {
  return `<p class="empty">${esc(message)}</p>`;
}
function retry(error) {
  return `<div class="panel panel-error"><strong>读取失败</strong><p>${esc(error.message)}</p><button data-action="refresh" class="secondary" type="button">重试</button></div>`;
}
const endpoints = { quotes: '/board', drafts: '/drafts', users: '/users', presence: '/presence', contacts: '/contacts', homeContent: '/home-content', audit: '/audit', accounts: '/accounts', settings: '/settings' };

async function loadSection(quiet = false) {
  const id = section;
  if (!admin || !id) return;
  if (!quiet && pages[id] instanceof Error) delete pages[id];
  if (!quiet) render();
  const serial = ++pageSerial;
  const query = new URLSearchParams();
  if (offsets[id]) query.set('offset', String(offsets[id]));
  if (id === 'users' && userFilter) query.set('status', userFilter);
  const search = query.toString();
  const endpoint = endpoints[id] + (search ? '?' + search : '');
  try {
    const value = id === 'settings' ? await loadSettings(endpoint) : await api(endpoint);
    if (!admin || section !== id || serial !== pageSerial) return;
    if (offsets[id] && value.count <= offsets[id]) {
      offsets[id] = Math.max(0, Math.floor((value.count - 1) / pageSizes[id]) * pageSizes[id]);
      delete pages[id];
      await loadSection();
      return;
    }
    pages[id] = value;
    if (id === 'presence' && offsets.presence === 0) {
      presenceSummary = value;
      updatePresenceChip();
    }
    render();
  } catch (error) {
    if (!admin || section !== id || serial !== pageSerial) return;
    if (quiet && id !== 'presence') { showNotice(error.message); return; }
    pages[id] = error;
    render();
  }
}

async function loadSettings(endpoint) {
  const [accountSettings, activeSettings] = await Promise.all([
    api('/account'),
    can('settings') ? api(endpoint) : {}
  ]);
  return { ...activeSettings, ...accountSettings };
}

function updatePresenceChip() {
  const chip = app.querySelector('#presence-chip');
  const preview = app.querySelector('#presence-preview');
  if (chip) chip.textContent = presenceSummary ? `近期活跃 ${presenceSummary.count ?? presenceSummary.users?.length ?? 0} 人` : '近期活跃';
  if (preview) preview.innerHTML = (presenceSummary?.users || []).slice(0, 4).map(user => avatar(user, true)).join('');
}
function schedulePresence(now = false) {
  clearTimeout(liveTimer);
  if (!can('presence') || document.hidden) return;
  liveTimer = setTimeout(async () => {
    const serial = ++presenceSerial;
    try {
      const value = await api('/presence');
      if (!admin || serial !== presenceSerial || document.hidden) return;
      presenceSummary = value;
      updatePresenceChip();
      if (section === 'presence' && offsets.presence === 0) {
        pages.presence = value;
        render();
      }
    } catch (error) {
      if (!admin || serial !== presenceSerial) return;
      presenceSummary = null;
      updatePresenceChip();
      if (section === 'presence' && offsets.presence === 0) { pages.presence = error; render(); }
    } finally {
      if (serial === presenceSerial) schedulePresence();
    }
  }, now ? 0 : 15000);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) presenceSerial += 1;
  schedulePresence(true);
});

function render() {
  const content = app.querySelector('#content');
  if (!content || !section) return;
  const data = pages[section];
  if (data instanceof Error) content.innerHTML = retry(data);
  else if (!data) content.innerHTML = '<p class="empty" role="status">正在读取…</p>';
  else content.innerHTML = ({ quotes: renderQuotes, drafts: renderDrafts, users: renderUsers, presence: renderPresence, contacts: renderContacts, homeContent: renderHomeContent, audit: renderAudit, accounts: renderAdminAccounts, settings: renderSettings })[section](data);
}

function renderPagination(id, count) {
  const size = pageSizes[id];
  if (!Number.isInteger(count) || count <= size) return '';
  const offset = offsets[id];
  return `<div class="pagination"><span class="muted">第 ${offset + 1}–${Math.min(offset + size, count)} 条，共 ${count} 条</span>
    <button class="secondary" data-action="paginate" data-id="-1" type="button"${offset === 0 ? ' disabled' : ''}>上一页</button>
    <button class="secondary" data-action="paginate" data-id="1" type="button"${offset + size >= count ? ' disabled' : ''}>下一页</button></div>`;
}

function renderDraftQuoteLines(quotes) {
  return quotes.map(quote => `<div class="quote-line">
    <div class="quote-details"><strong>${esc(quote.specification || '默认规格')}</strong>${quote.conditions.length ? `<small>${esc(quote.conditions.join(' · '))}</small>` : ''}</div>
    <div class="quote-price"><strong>${money(quote.priceCents)}</strong>${badge(quote.status, quoteLabels)}<small>更新于 ${stamp(quote.updatedAt)}</small></div>
    <div class="row-actions"><button class="secondary" data-action="quote-history" data-id="${esc(quote.id)}" type="button">历史</button></div>
  </div>`).join('');
}

function renderMobilePublishedQuoteGroup(group) {
  const [first] = group;
  const lines = group.map((quote, index) => {
    const lead = index === 0;
    const time = stamp(quote.updatedAt);
    return `<div class="published-quote-line${lead ? ' model-first' : ' model-variant'}" role="row">
      <div class="published-quote-title" role="cell">
        ${lead ? `<span>${esc(brandName(first.brand))}</span><h3>${esc(first.model)}</h3>` : `<span class="sr-only">${esc(first.model)}</span>`}
        <p>${esc(quote.specification || '默认规格')}${mainReceivingBadge(quote)}</p>
      </div>
      <div class="published-quote-status" role="cell">${badge(quote.status, quoteLabels)}</div>
      <div class="published-quote-price" data-state="${esc(quote.status)}" role="cell"><strong>${money(quote.priceCents)}</strong>${quote.status === 'full' ? '<small>上次报价</small>' : ''}</div>
      <div class="published-quote-time" role="cell">${time === '—' ? time : `<time>${time}</time>`}</div>
      <div class="row-actions" role="cell">
        <button class="secondary" data-action="quote-history" data-id="${esc(quote.id)}" type="button">历史</button>
        <button class="edit-quote" data-action="quote-edit" data-id="${esc(quote.id)}" type="button">编辑</button>
        ${lead ? archiveButtons(group) : ''}
      </div>
    </div>`;
  }).join('');
  return `<div class="published-quote" role="rowgroup">${lines}</div>`;
}

function renderPublishedQuoteGroup(group) {
  if (!desktopLayout) return renderMobilePublishedQuoteGroup(group);
  const [first] = group;
  return `<article class="panel published-quote" aria-label="${esc(brandName(first.brand))} ${esc(first.model)}">
    <header class="quote-card-head"><div class="quote-card-heading"><span class="brand-mark">${esc(brandName(first.brand))}</span><h2>${esc(first.model)}</h2><small class="spec-count">${group.length} 个规格</small></div>
      <div class="archive-actions">${archiveButtons(group)}</div>
    </header>
    <div class="quote-card-lines">${group.map(quote => `<div class="published-quote-line" data-state="${esc(quote.status)}">
      <div class="published-quote-title"><p>${esc(quote.specification || '默认规格')}${mainReceivingBadge(quote)}</p></div>
      <div class="published-quote-price" data-state="${esc(quote.status)}"><strong>${money(quote.priceCents)}</strong>${quote.status === 'full' ? '<small>上次报价</small>' : ''}</div>
      <div class="published-quote-status">${badge(quote.status, quoteLabels)}</div>
      <div class="published-quote-time" title="${esc(stamp(quote.updatedAt))}">${quote.updatedAt ? `<time datetime="${esc(quote.updatedAt)}">更新于 ${compactStamp(quote.updatedAt)}</time>` : '暂无更新时间'}</div>
      <div class="row-actions"><button class="flat icon-button" data-action="quote-history" data-id="${esc(quote.id)}" type="button" title="价格历史" aria-label="查看 ${esc(first.model)} ${esc(quote.specification || '默认规格')} 价格历史">${icon('history')}</button><button class="edit-quote" data-action="quote-edit" data-id="${esc(quote.id)}" type="button">${icon('edit')}<span>编辑报价</span></button></div>
    </div>`).join('')}</div>
  </article>`;
}

function renderQuotes(data) {
  const quotes = data.quotes || [];
  const catalog = boardBrands(data);
  const active = catalog.filter(brand => brand.modelCount > 0);
  const inactive = emptyBrandsByUsage(catalog, openShelfUsage || brandUsage);
  const chosen = catalog.find(brand => brand.id === brandFilter || brand.brandIds.includes(brandFilter));
  brandFilter = chosen?.id || '';
  const byId = new Map();
  const modelsByBrand = new Map();
  for (const brand of catalog) {
    modelsByBrand.set(brand.id, new Map());
    for (const id of brand.brandIds) byId.set(id, brand.id);
  }
  for (const quote of quotes) {
    const models = modelsByBrand.get(byId.get(quote.brand));
    if (!models.has(quote.model)) models.set(quote.model, []);
    models.get(quote.model).push(quote);
  }
  const models = catalog.flatMap(brand => [...modelsByBrand.get(brand.id).values()]);
  const groups = chosen ? [...modelsByBrand.get(chosen.id).values()] : models;
  const published = models.length;
  const receiving = models.filter(rows => rows.some(quote => quote.status === 'receiving')).length;
  const cards = groups.map(renderPublishedQuoteGroup).join('');
  if (desktopLayout) return `<dl class="quote-overview" aria-label="发布概况">
    <div><dt>已发布型号<span class="stat-icon">${icon('quotes')}</span></dt><dd>${published}<small>个型号</small></dd><p>当前对客户展示的型号</p></div>
    <div><dt>收货中<span class="stat-icon">${icon('check')}</span></dt><dd>${receiving}<small>个型号</small></dd><p>仍有收货中的规格</p></div>
    <div><dt>已收满<span class="stat-icon">${icon('full')}</span></dt><dd>${published - receiving}<small>个型号</small></dd><p>全部规格均已收满</p></div>
  </dl>
  <section class="quote-board" aria-labelledby="quote-board-title">
    <div class="brand-switcher"><nav class="brand-tabs" aria-label="有报价的品牌"><button class="brand-tab" data-action="filter-brand" data-id="" type="button" aria-pressed="${!brandFilter}"><span>全部品牌</span><small>${published}</small></button>${active.map(brandTab).join('')}</nav>
    ${inactive.length ? `<details class="empty-brand-shelf"${openShelfUsage ? ' open' : ''}><summary>暂无报价 · ${inactive.length}</summary><div class="empty-brand-grid">${inactive.map(brandTab).join('')}</div></details>` : ''}</div>
    <div class="board-toolbar"><div><h2 id="quote-board-title">${brandFilter ? esc(brandName(brandFilter)) + '报价' : '全部报价'}</h2><p class="muted">${groups.length} 个型号 · ${groups.reduce((total, rows) => total + rows.length, 0)} 条报价</p></div><button class="primary quote-add" data-action="quote-create" type="button">${icon('plus')}<span>新增型号 / 规格</span></button></div>
    ${cards ? `<div class="quote-table">${cards}</div>` : empty(brandFilter ? '这个品牌暂无报价。' : '暂无已发布报价。')}
  </section>`;
  return `<dl class="quote-overview" aria-label="发布概况">
    <div><dt>已发布型号</dt><dd>${published}</dd></div>
    <div><dt>收货中型号</dt><dd>${receiving}</dd></div>
    <div><dt>已收满型号</dt><dd>${published - receiving}</dd></div>
  </dl>
  <section class="panel quote-board" aria-labelledby="quote-board-title">
    <div class="board-toolbar"><div><h2 id="quote-board-title">报价列表</h2><p class="muted">${groups.length} 个型号 · ${groups.reduce((total, rows) => total + rows.length, 0)} 条报价</p></div>
      <div class="filters"><label class="inline-label"><span class="sr-only">筛选品牌</span><select id="brand-filter">${option('', '全部品牌', brandFilter)}${active.map(brand => option(brand.id, brand.name, brandFilter)).join('')}${inactive.length ? '<optgroup label="暂无报价">' + inactive.map(brand => option(brand.id, brand.name, brandFilter)).join('') + '</optgroup>' : ''}</select></label>
      <button class="primary quote-add" data-action="quote-create" type="button"><span aria-hidden="true">＋</span>新增型号 / 规格</button></div></div>
    ${cards ? `<div class="quote-table" role="table" aria-labelledby="quote-board-title">
      <div class="quote-table-headers" role="row"><span role="columnheader">型号 / 规格</span><span role="columnheader">收货状态</span><span role="columnheader">报价</span><span role="columnheader">更新时间</span><span role="columnheader">操作</span></div>
      ${cards}</div>` : empty(brandFilter ? '这个品牌暂无报价。' : '暂无已发布报价。')}
  </section>`;
}

function renderDrafts(data) {
  const cards = (data.drafts || []).map(draft => `<article class="panel quote-group">
    <header class="group-header"><span>${esc(brandName(draft.brand))}</span><h2>${esc(draft.model)}</h2><button class="primary model-action" data-action="draft-publish" data-id="${esc(draft.id)}" type="button">一键发布</button></header>
    ${draft.archivedAt ? `<p class="muted draft-date"><time>移入时间 ${stamp(draft.archivedAt)}</time></p>` : ''}
    <div>${renderDraftQuoteLines(draft.quotes)}</div>
  </article>`).join('');
  return `<div class="stack">${cards || empty('草稿箱暂无型号。')}</div>${renderPagination('drafts', data.count)}`;
}

function renderUsers(data) {
  const users = data.users || [];
  const cards = users.map(user => {
    const actions = ({ pending: ['approve', 'reject'], approved: ['revoke'], rejected: ['restore'], revoked: ['restore'] })[user.status] || [];
    return `<article class="panel person-row">
      <div class="person">${avatar(user)}<div><strong>${esc(user.nickname || '微信用户')}</strong><span class="readable-id">${esc(user.id)}</span></div></div>
      <dl class="row-data"><div><dt>手机号</dt><dd>${esc(user.phoneMasked || '未核验')}</dd></div>
        <div><dt>审核状态</dt><dd>${badge(user.status, accessLabels)}</dd></div>
        <div><dt>最近变更</dt><dd>${stamp(user.updatedAt)}</dd></div>
        ${user.reason ? `<div class="reason"><dt>处理原因</dt><dd>${esc(user.reason)}</dd></div>` : ''}</dl>
      <div class="row-actions"><button class="secondary" data-action="user-details" data-id="${esc(user.id)}" type="button">详情</button>
        ${actions.map(action => `<button class="${['reject', 'revoke'].includes(action) ? 'secondary caution' : 'primary'}" data-action="user-action" data-operation="${action}" data-id="${esc(user.id)}" type="button">${actionLabels[action]}</button>`).join('')}
      </div>
    </article>`;
  }).join('');
  return `<div class="toolbar"><label class="inline-label">审核状态<select id="user-filter">${option('', '全部用户', userFilter)}${Object.entries(accessLabels).map(([id, label]) => option(id, label, userFilter)).join('')}</select></label></div>
    <div class="stack">${cards || empty('当前筛选下暂无用户。')}</div>${renderPagination('users', data.count)}`;
}

function renderPresence(data) {
  const users = data.users || [];
  const count = Number.isInteger(data.count) ? data.count : users.length;
  return `<section class="panel live-summary">
    <div><span class="live-label"><span class="live-dot"></span>近期活跃</span><p><strong>${count}</strong> 人</p></div>
    <div class="avatar-stack">${users.slice(0, 8).map(user => avatar(user, true)).join('')}${count > 8 ? `<span class="avatar avatar-small">+${count - 8}</span>` : ''}</div>
    <span class="muted">${offsets.presence ? '返回第一页查看自动更新' : '页面可见时每 15 秒更新'}</span>
  </section>
  <h2 class="section-title">活跃名单</h2>
  <div class="stack">${users.map(user => `<article class="panel person-row">
    <div class="person">${avatar(user)}<div><strong>${esc(user.nickname || '微信用户')}</strong><span class="readable-id">${esc(user.id)}</span></div></div>
    <dl class="row-data"><div><dt>审核状态</dt><dd>${badge(user.status, accessLabels)}</dd></div>
      <div><dt>最近页面</dt><dd>${esc([pageLabels[user.tab], brandName(user.brand), user.model].filter(Boolean).join(' · ') || '—')}</dd></div>
      <div><dt>最近活动时间</dt><dd>${stamp(user.lastSeenAt)}</dd></div></dl>
  </article>`).join('') || empty('当前暂无近期活跃用户。')}</div>${renderPagination('presence', data.count)}`;
}

function renderContacts(data) {
  const cards = (data.contacts || []).map(contact => `<article class="panel contact-line">
    <div><h2>${esc(contact.name)}</h2><p>${esc([...new Set(contact.brands.map(brandName))].join(' · ') || '全部品牌')}</p></div>
    <div><span class="muted">微信号</span><strong>${esc(contact.wechat)}</strong></div>
    <div class="row-actions"><button class="secondary caution" data-action="contact-delete" data-id="${esc(contact.id)}" type="button">移除</button><button class="primary" data-action="contact-edit" data-id="${esc(contact.id)}" type="button">编辑</button></div>
  </article>`).join('');
  return `<div class="toolbar"><button class="primary" data-action="contact-create" type="button">新增采销</button></div><div class="stack">${cards || empty('暂无采销联系方式。')}</div>`;
}

const homeBannerImages = new Map([
  ['/assets/hero-walnut-dragon.jpg', '金龙木雕'],
  ['/assets/hero-camera.jpg', '相机'],
  ['/assets/hero-motion.jpg', '运动相机'],
  ['/assets/hero-bulk-trade.jpg', '贸易仓储']
]);
const homeBannerActions = new Map([['quotes', '行情报价'], ['contacts', '采销信息'], ['rules', '合作规则']]);

function homeBannerPhoto(image) {
  return homeBannerImages.has(image) ? './' + image.split('/').pop() : '';
}

function renderHomeContent(data) {
  const { shippingAddress, customerService, banners } = data;
  const enabledCount = banners.filter(banner => banner.enabled).length;
  const rows = banners.map((banner, index) => {
    const photo = homeBannerPhoto(banner.image);
    const id = esc(banner.id);
    return `<li class="home-banner-row">
      ${photo ? `<img class="home-banner-thumb" src="${photo}" alt="">` : ''}
      <div class="home-banner-info"><div class="home-banner-title"><h3>${esc(banner.title)}</h3>${badge(banner.enabled ? 'enabled' : 'disabled', { enabled: '展示中', disabled: '已隐藏' })}</div>
        <p>${esc(banner.subtitle)}</p><small>${esc(banner.cta)} → ${esc(homeBannerActions.get(banner.action))}</small></div>
      <div class="row-actions home-banner-actions">
        <button type="button" class="flat" data-action="home-banner-up" data-id="${id}" aria-label="上移：${esc(banner.title)}"${index === 0 ? ' disabled' : ''}>上移</button>
        <button type="button" class="flat" data-action="home-banner-down" data-id="${id}" aria-label="下移：${esc(banner.title)}"${index === banners.length - 1 ? ' disabled' : ''}>下移</button>
        <button type="button" class="secondary" data-action="home-banner-edit" data-id="${id}">编辑</button>
        <button type="button" class="flat caution" data-action="home-banner-delete" data-id="${id}"${banner.enabled && enabledCount === 1 ? ' disabled title="至少保留一张展示中的轮播"' : ''}>移除</button>
      </div></li>`;
  }).join('');
  return `<div class="home-content">
    <section class="panel home-content-panel"><header class="home-content-head">
      <div><h2>首页轮播</h2><p class="muted">已展示 ${enabledCount} 张，共 ${banners.length} 张</p></div>
      <button type="button" class="primary" data-action="home-banner-new"${banners.length >= 12 ? ' disabled title="最多设置 12 张轮播"' : ''}>${icon('plus')}新增轮播</button></header>
      <ol class="home-banner-list">${rows}</ol></section>
    <div class="home-content-details">
      <section class="panel home-content-panel"><header class="home-content-head"><h2>收货地址</h2><button type="button" class="secondary" data-action="home-address">编辑地址</button></header>
        <dl class="home-content-fields"><div><dt>收货地址</dt><dd>${esc(shippingAddress.address)}</dd></div>
        <div><dt>收件人</dt><dd>${esc(shippingAddress.name)}</dd></div><div><dt>联系电话</dt><dd>${esc(shippingAddress.phone)}</dd></div></dl></section>
      <section class="panel home-content-panel"><header class="home-content-head"><h2>企业微信客服</h2><button type="button" class="secondary" data-action="home-service">编辑客服</button></header>
        <dl class="home-content-fields"><div><dt>企业 ID</dt><dd>${esc(customerService.corpId)}</dd></div><div><dt>微信客服链接</dt><dd>${esc(customerService.url)}</dd></div></dl></section>
    </div>
    ${can('quotes') ? '<button class="secondary" type="button" data-action="section" data-id="contacts">管理采销联系人</button>' : ''}
  </div>`;
}

async function saveHomeContent(snapshot, changes) {
  return api('/home-content', { method: 'PUT', data: { ...snapshot, ...changes } });
}

function editHomeAddress(snapshot) {
  const address = snapshot.shippingAddress;
  openDialog('编辑收货地址', `<label>收货地址<textarea name="address" maxlength="300" rows="2" required>${esc(address.address)}</textarea></label>
    <div class="form-grid"><label>收件人<input name="name" maxlength="50" value="${esc(address.name)}" required></label>
    <label>联系电话<input type="tel" name="phone" minlength="7" maxlength="30" value="${esc(address.phone)}" required></label></div>`, async form => {
    const shippingAddress = { address: form.get('address').trim(), name: form.get('name').trim(), phone: form.get('phone').trim() };
    await saveHomeContent(snapshot, { shippingAddress });
    return '收货地址已保存';
  });
}

function editHomeService(snapshot) {
  const { corpId, url } = snapshot.customerService;
  openDialog('编辑企业微信客服', `<label>企业 ID<input name="corpId" required maxlength="18" pattern="(?:ww|wx)[a-fA-F0-9]{16}" title="ww 或 wx 开头，后接 16 位十六进制字符" autocomplete="off" spellcheck="false" value="${esc(corpId)}"></label>
    <label>微信客服链接<input type="url" name="url" required maxlength="2048" autocomplete="off" spellcheck="false" value="${esc(url)}"><small>在微信客服后台复制用于小程序接入的完整链接。</small></label>`, async form => {
    const customerService = { corpId: form.get('corpId').trim(), url: form.get('url').trim() };
    await saveHomeContent(snapshot, { customerService });
    return '企业微信客服配置已保存';
  });
}

function editHomeBanner(snapshot, banner = null) {
  const draft = banner || { id: 'banner_' + requestKey(), image: '/assets/hero-camera.jpg', lines: ['', ''], subtitle: '', cta: '', action: 'quotes', enabled: true };
  openDialog(banner ? '编辑轮播' : '新增轮播', `
    <label>配图<select name="image">${[...homeBannerImages].map(([image, name]) => option(image, name, draft.image)).join('')}</select></label>
    <img class="home-image-preview" data-banner-photo src="${homeBannerPhoto(draft.image)}" alt="所选轮播配图">
    <div class="form-grid"><label>标题第一行<input name="line1" maxlength="20" required value="${esc(draft.lines[0])}"></label>
    <label>标题第二行（选填）<input name="line2" maxlength="20" value="${esc(draft.lines[1])}"></label></div>
    <label>副标题<input name="subtitle" maxlength="80" required value="${esc(draft.subtitle)}"></label>
    <div class="form-grid"><label>按钮文字<input name="cta" maxlength="20" required value="${esc(draft.cta)}"></label>
    <label>点击后前往<select name="action">${[...homeBannerActions].map(([key, label]) => option(key, label, draft.action)).join('')}</select></label></div>
    <label class="home-show-toggle"><input type="checkbox" name="enabled"${draft.enabled ? ' checked' : ''}>在首页展示</label>`, async form => {
    const lines = [form.get('line1').trim(), form.get('line2').trim()].filter(Boolean);
    const entry = {
      id: draft.id, title: lines.join(''), lines, image: form.get('image'), subtitle: form.get('subtitle').trim(),
      cta: form.get('cta').trim(), action: form.get('action'), enabled: form.has('enabled')
    };
    const banners = banner ? snapshot.banners.map(item => item.id === banner.id ? entry : item) : [...snapshot.banners, entry];
    if (!banners.some(item => item.enabled)) throw new Error('首页至少需要展示一张轮播。');
    await saveHomeContent(snapshot, { banners });
    return banner ? '轮播已更新' : '轮播已添加';
  });
  dialog.querySelector('[name="image"]').addEventListener('change', event => {
    dialog.querySelector('[data-banner-photo]').src = homeBannerPhoto(event.target.value);
  });
}

async function manageHomeContent(action, id, button) {
  const snapshot = pages.homeContent;
  if (!Array.isArray(snapshot?.banners)) return;
  if (action === 'home-address') return editHomeAddress(snapshot);
  if (action === 'home-service') return editHomeService(snapshot);
  if (action === 'home-banner-new') return editHomeBanner(snapshot);
  const index = snapshot.banners.findIndex(item => item.id === id);
  if (index < 0) return;
  const banner = snapshot.banners[index];
  if (action === 'home-banner-edit') return editHomeBanner(snapshot, banner);
  if (action === 'home-banner-delete') {
    return openDialog('移除轮播', `<p>确认从首页轮播列表中移除「${esc(banner.title)}」？</p>`, async () => {
      await saveHomeContent(snapshot, { banners: snapshot.banners.filter(item => item.id !== id) });
      return '轮播已移除';
    }, '确认移除');
  }
  if (action !== 'home-banner-up' && action !== 'home-banner-down') return;
  const next = index + (action === 'home-banner-up' ? -1 : 1);
  if (!snapshot.banners[next]) return;
  const banners = snapshot.banners.slice();
  [banners[index], banners[next]] = [banners[next], banners[index]];
  button.disabled = true;
  const session = admin;
  try {
    await saveHomeContent(snapshot, { banners });
    if (admin !== session || section !== 'homeContent') return;
    await loadSection();
    if (admin === session && section === 'homeContent') showNotice('轮播顺序已更新');
  } catch (error) {
    if (admin !== session || section !== 'homeContent') return;
    showNotice(error.message);
    if (error.status === 409) await loadSection();
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

function renderAudit(data) {
  const fields = { shippingAddress: '收货地址', customerService: '企业微信客服', banners: '首页轮播', brand: '品牌', model: '型号', specification: '规格', conditions: '收货条件', priceCents: '价格', status: '状态', created: '新增报价', archived: '移入草稿箱', published: '发布草稿型号' };
  const auditLabels = {
    apply: '提交申请', approve: '通过申请', reject: '拒绝申请', revoke: '撤销权限', restore: '恢复权限',
    quote: '修改报价', contacts: '更新采销信息', settings: '修改后台设置',
    'quote.patch': '修改报价', 'quote.create': '新增报价', 'quote.archive': '归档型号', 'contacts.update': '更新采销信息', 'settings.update': '修改后台设置',
    'home-content.update': '更新小程序内容',
    'admin.account.update': '修改登录凭据', 'admin.account.create': '新增管理员', 'admin.account.manage': '调整管理员',
    'admin.account.name': '修改管理员姓名'
  };
  return `<div class="stack">${(data.events || []).map(event => {
    const changes = (event.action === 'home-content.update' && Array.isArray(event.after?.fields) ? event.after.fields : event.changedFields) || (event.action === 'quote' ? String(event.reason || '').split(', ').filter(Boolean) : []);
    const before = event.before;
    const after = event.after;
    const changed = changes.map(field => fields[field] || field).join(' · ');
    const priceChange = before?.priceCents !== after?.priceCents && Number.isInteger(after?.priceCents)
      ? `价格 ${money(before?.priceCents)} → ${money(after.priceCents)}` : '';
    const statusChange = before?.status !== after?.status
      ? [quoteLabels[before?.status] || accessLabels[before?.status], quoteLabels[after?.status] || accessLabels[after?.status]].filter(Boolean).join(' → ') : '';
    const publicationChange = ['created', 'archived', 'published'].find(field => changes.includes(field));
    const title = fields[publicationChange] || auditLabels[event.action] || event.action || '管理员操作';
    const application = event.action === 'apply';
    const operator = application ? event.actorId : (event.actorName || '姓名待设置');
    return `<article class="panel audit-line"><div><strong>${esc(title)}</strong><p>${esc([after?.model || before?.model || event.targetId, changed, priceChange, statusChange, event.action !== 'quote' && event.reason].filter(Boolean).join(' · '))}</p></div>
      <div class="audit-actor"><time>${stamp(event.createdAt)}</time><span>${application ? '申请人' : '操作人'} ${esc(operator)}</span>
        ${event.action === 'quote' && can('quotes') ? `<button class="flat" data-action="quote-history" data-id="${esc(event.targetId)}" type="button">查看价格历史</button>` : ''}</div></article>`;
  }).join('') || empty('暂无管理员操作日志。')}</div>${renderPagination('audit', data.count)}`;
}

function renderSettings(data) {
  const { settings, account, canManageAccounts } = data;
  return `<section class="panel settings-card">
    <h2>登录账号</h2>
    <p class="login-name">${esc(account.username)}</p>
    <div class="tags">${account.permissions.map(permission => `<span class="neutral-tag">${esc(permissions[permission] || permission)}</span>`).join('')}</div>
    <div class="settings-actions">
      <button class="primary" data-action="account-edit" type="button">修改登录账号和密码</button>
      ${canManageAccounts ? '<button class="secondary" data-action="account-create" type="button">新增管理员</button>' : ''}
    </div>
  </section>
  ${settings ? `<section class="panel settings-card"><h2>活跃统计</h2>
    <p class="muted">会话离开前台时会主动更新。超时会话从活跃名单移除。</p>
    <dl class="setting-values"><div><dt>前台心跳</dt><dd>${esc(settings.heartbeatSeconds ?? '—')} 秒</dd></div><div><dt>活跃超时</dt><dd>${esc(settings.presenceSeconds ?? '—')} 秒</dd></div></dl>
    <button class="primary" data-action="settings-edit" type="button">编辑统计设置</button>
  </section>` : ''}`;
}

function renderAdminAccounts(data) {
  const labels = { enabled: '已启用', disabled: '已停用' };
  const cards = data.accounts.map(account => `<article class="panel person-row admin-row">
    <div class="person"><div><strong>${esc(account.displayName || '姓名待设置')}</strong>
      <span class="readable-id">登录账号 ${esc(account.username)}</span><span class="readable-id">${esc(account.userId)}</span></div></div>
    <dl class="row-data"><div><dt>后台权限</dt><dd class="tags">${account.permissions.map(permission => `<span class="neutral-tag">${esc(permissions[permission] || permission)}</span>`).join('')}</dd></div></dl>
    <div class="row-actions">
      ${badge(account.enabled ? 'enabled' : 'disabled', labels)}
      <button class="secondary" data-action="account-name" data-id="${esc(account.userId)}" type="button">编辑姓名</button>
      ${account.canManageAccounts ? '<span class="neutral-tag">主账号</span>' : `
        <button class="secondary" data-action="account-permissions" data-id="${esc(account.userId)}" type="button">编辑权限</button>
        <button class="secondary${account.enabled ? ' caution' : ''}" data-action="account-status" data-id="${esc(account.userId)}" type="button">${account.enabled ? '停用' : '恢复启用'}</button>`}
    </div>
  </article>`).join('');
  return `<div class="toolbar"><button class="primary" data-action="account-create" type="button">新增管理员</button></div>
    <div class="stack">${cards || empty('暂无管理员。')}</div>`;
}

function openDialog(title, content, submit = null, submitLabel = '保存') {
  editorBusy = false;
  if (dialog.open) dialog.close();
  dialog.innerHTML = `<div class="dialog-header"><h2 id="editor-title">${esc(title)}</h2><button class="flat close" data-close type="button" aria-label="关闭">×</button></div>
    <form class="dialog-form" method="post"><div class="form-flow">${content}</div><p data-error class="error" role="alert" hidden></p>
    <div class="dialog-actions"><button class="secondary" data-close type="button">${submit ? '取消' : '关闭'}</button>
    ${submit ? `<button class="primary" type="submit">${esc(submitLabel)}</button>` : ''}</div></form>`;
  for (const button of dialog.querySelectorAll('[data-close]')) button.addEventListener('click', () => { if (!editorBusy) dialog.close(); });
  dialog.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!submit || editorBusy) return;
    const form = event.currentTarget;
    const button = form.querySelector('[type="submit"]');
    const label = button.textContent;
    const data = new FormData(form);
    editorBusy = true;
    button.textContent = '正在处理…';
    const controls = dialog.querySelectorAll('button,input,textarea,select');
    let focusField;
    for (const item of controls) item.disabled = true;
    formError(form, '');
    try {
      const message = await submit(data);
      dialog.close();
      showNotice(message || '已保存');
      void loadSection();
    } catch (error) {
      if (!dialog.open) return;
      formError(form, error.code === 'VERSION_CONFLICT' ? error.message + ' 关闭后从列表重新打开，可查看最新版本。' : error.message);
      if (error.code === 'VERSION_CONFLICT') void loadSection(true);
      if (error.code === 'ADMIN_CURRENT_PASSWORD_INVALID') {
        focusField = form.elements.namedItem('currentPassword');
        if (focusField) focusField.value = '';
      }
    } finally {
      editorBusy = false;
      button.textContent = label;
      for (const item of controls) item.disabled = false;
      focusField?.focus();
      syncWorkspaceLayout();
    }
  });
  dialog.showModal();
}
dialog.addEventListener('cancel', event => { if (editorBusy) event.preventDefault(); });
dialog.addEventListener('close', () => {
  if (!dialog.open) dialog.replaceChildren();
  syncWorkspaceLayout();
});

function editQuote(quote = null) {
  const original = quote || { brand: brandFilter, model: '', specification: '', conditions: [], priceCents: null, status: 'receiving' };
  const choices = boardBrands(pages.quotes);
  const brandInput = brandName(original.brand);
  const productFields = `<label>品牌<input name="brand" list="known-brands" maxlength="80" value="${esc(brandInput)}" required><datalist id="known-brands">${choices.map(brand => `<option value="${esc(brand.name)}"></option>`).join('')}</datalist></label>
    <label>型号<input name="model" maxlength="120" value="${esc(original.model)}" required></label>
    <label>规格<input name="specification" maxlength="200" value="${esc(original.specification)}"></label>
    <label>收货条件<textarea name="conditions" rows="3" placeholder="每行一项">${esc(original.conditions.filter(term => term !== mainReceivingCondition).join('\n'))}</textarea></label>`;
  let lastPayload;
  let key;
  openDialog(quote ? '编辑报价' : '新增型号 / 规格', `
    ${quote ? `<p class="editor-context"><strong>${esc(brandName(quote.brand))} · ${esc(quote.model)}</strong><span>${esc(quote.specification || '默认规格')}</span></p>` : productFields}
    <div class="form-grid"><label>收货价格（元）<input name="price" inputmode="decimal" maxlength="10" autocomplete="off" value="${original.priceCents === null ? '' : (original.priceCents / 100).toFixed(2)}" required autofocus></label>
    <label>收货状态<select name="status">${Object.entries(quoteLabels).reverse().map(([id, label]) => option(id, label, original.status)).join('')}</select></label></div>
    <fieldset class="form-options"><legend>小程序展示</legend><label><input type="checkbox" name="mainReceiving"${original.conditions.includes(mainReceivingCondition) ? ' checked' : ''}>主收型号</label><p class="muted main-quote-help">此规格收货中时，小程序会突出显示所属型号。</p></fieldset>
    ${quote ? `<details class="catalog-details"><summary>编辑品牌、型号、规格及收货条件</summary><p class="muted">这里用于修正本条资料。新增不同规格或收货条件时，请新增一条报价。</p><div class="form-flow">${productFields}</div></details>` : ''}`,
  async data => {
    const input = data.get('brand').trim();
    const selected = choices.find(brand => brand.name === brandName(input) || brand.brandIds.includes(input));
    const savedBrand = quote && input === brandInput ? quote.brand : selected?.brandIds[0] || selected?.name || input;
    const payload = {
      brand: savedBrand, model: data.get('model').trim(), specification: data.get('specification').trim(),
      conditions: conditionList(data.get('conditions'), data.has('mainReceiving'), original.conditions),
      priceCents: priceCents(data.get('price').trim()), status: data.get('status')
    };
    if (!payload.brand || !payload.model) throw new Error('请填写品牌和型号。');
    if (quote) payload.version = quote.version;
    const snapshot = JSON.stringify(payload);
    if (snapshot !== lastPayload) { key = requestKey(); lastPayload = snapshot; }
    const response = await api(quote ? '/quotes/' + quote.id : '/quotes', { method: quote ? 'PATCH' : 'POST', data: payload, key });
    if (response.quote?.brand && brandFilter && response.quote.brand !== brandFilter) brandFilter = response.quote.brand;
    return response.unchanged ? '报价未发生变化' : '报价已保存并生效';
  });
}

function findQuote(id) {
  return pages.quotes?.quotes?.find(quote => quote.id === id);
}
function findUser(id) {
  return pages.users?.users?.find(user => user.id === id);
}
function reviseUser(user, action) {
  const requiresReason = action === 'reject' || action === 'revoke';
  openDialog(actionLabels[action], `<div class="person">${avatar(user)}<div><strong>${esc(user.nickname || '微信用户')}</strong><span class="readable-id">${esc(user.id)}</span></div></div>
    <label>处理原因${requiresReason ? '' : '（选填）'}<input name="reason" maxlength="200" value=""${requiresReason ? ' required' : ''}></label>`, async data => {
    const reason = data.get('reason').trim();
    if (requiresReason && !reason) throw new Error('请填写处理原因。');
    await api('/users/' + encodeURIComponent(user.id), { method: 'PATCH', data: { action, reason, version: user.version } });
    return `${actionLabels[action]}成功`;
  }, '确认');
}

function editContact(contact = null) {
  const data = pages.contacts;
  const original = contact || { id: 'c_' + requestKey(), name: '', brands: [], wechat: '' };
  const selected = new Set(original.brands.map(brand => quoteBrands.presetFor(brand)?.id));
  const other = original.brands.filter(brand => !quoteBrands.presetFor(brand));
  openDialog(contact ? '编辑采销' : '新增采销', `
    <label>姓名<input name="name" maxlength="100" value="${esc(original.name)}" required></label>
    <fieldset class="form-options"><legend>负责品牌</legend><div class="contact-brand-options">${quoteBrands.presets.map(brand => `<label><input type="checkbox" name="presetBrand" value="${brand.id}"${selected.has(brand.id) ? ' checked' : ''}>${esc(brand.name)}</label>`).join('')}</div></fieldset>
    <label>其他品牌<input name="brands" value="${esc(other.join('、'))}" placeholder="多个品牌用顿号分隔"></label>
    <label>微信号<input name="wechat" maxlength="100" value="${esc(original.wechat)}" required autocomplete="off"></label>`, async form => {
    const checked = new Set(form.getAll('presetBrand'));
    const custom = [];
    for (const value of form.get('brands').split(/[、，,]/)) {
      const name = value.trim();
      const preset = quoteBrands.presetFor(name);
      if (preset) checked.add(preset.id);
      else if (name) custom.push(name);
    }
    const retained = original.brands.filter(name => {
      const preset = quoteBrands.presetFor(name);
      return preset ? checked.has(preset.id) : custom.includes(name);
    });
    const added = quoteBrands.presets.filter(brand => checked.has(brand.id) && !selected.has(brand.id)).map(brand => brand.name);
    const entry = { id: original.id, name: form.get('name').trim(), wechat: form.get('wechat').trim(),
      brands: [...new Set([...retained, ...added, ...custom])] };
    if (!entry.name || !entry.wechat) throw new Error('请填写姓名和微信号。');
    const contacts = contact ? data.contacts.map(item => item.id === contact.id ? entry : item) : [...data.contacts, entry];
    await api('/contacts', { method: 'PUT', data: { contacts, version: data.version } });
    return '采销信息已更新';
  });
}
function removeContact(contact) {
  const data = pages.contacts;
  openDialog('移除采销', `<p>确认从小程序首页移除 ${esc(contact.name)} 的联系方式？</p>`, async () => {
    await api('/contacts', { method: 'PUT', data: { contacts: data.contacts.filter(item => item.id !== contact.id), version: data.version } });
    return '采销联系方式已移除';
  }, '确认移除');
}

function passwordFields(label, required) {
  const field = `type="password" autocomplete="new-password" minlength="18" maxlength="128"${required ? ' required' : ''}`;
  return `<label>${label}<input name="newPassword" ${field}></label>
    <label>确认${label}<input name="confirmation" ${field}></label>`;
}

function confirmedPassword(form) {
  const password = form.get('newPassword');
  if (password !== form.get('confirmation')) throw new Error('两次输入的密码不一致。');
  return password;
}

function editAccount(account) {
  openDialog('修改登录账号和密码', `
    <label>登录账号<input name="username" value="${esc(account.username)}" autocomplete="username" ${usernameAttributes} autofocus><small>${usernameRules}</small></label>
    <label>当前密码<input name="currentPassword" type="password" autocomplete="current-password" maxlength="128" required></label>
    ${passwordFields('新密码', false)}
    <small>新密码须为 18–128 个字符。只改登录账号时可将新密码及确认留空。保存后须重新登录。</small>`, async form => {
    const username = form.get('username');
    const newPassword = confirmedPassword(form);
    if (username === account.username && !newPassword) throw new Error('请修改登录账号或填写新密码。');
    await api('/account', { method: 'PATCH', data: {
      currentPassword: form.get('currentPassword'),
      ...(username !== account.username ? { username } : {}),
      ...(newPassword ? { newPassword } : {})
    } });
    showLogin();
    return '登录凭据已更新，请用更新后的账号和密码重新登录。';
  });
}

function adminPermissionChoices(selected = []) {
  const choices = Object.entries(permissions).map(([value, label]) =>
    `<label><input name="permissions" type="checkbox" value="${value}"${selected.includes(value) ? ' checked' : ''}>${esc(label)}</label>`).join('');
  return `<fieldset class="form-options"><legend>后台权限</legend>${choices}</fieldset>`;
}

function adminNameField(value = '') {
  return `<label>姓名<input name="displayName" value="${esc(value)}" maxlength="64" autocomplete="off" required autofocus>
    <small>操作日志按此姓名显示。</small></label>`;
}

function readAdminName(form) {
  const name = String(form.get('displayName') ?? '').trim();
  if (!name || Array.from(name).length > 32) throw new Error('请输入 1–32 个字符的姓名。');
  return name;
}

function addAdminAccount() {
  openDialog('新增管理员', `
    ${adminNameField()}
    <label>内部用户 ID<input name="userId" maxlength="128" pattern="[A-Za-z0-9_\\x2d]{1,128}" autocapitalize="none" spellcheck="false" autocomplete="off" required>
      <small>请让对方先用自己的微信登录小程序，再到「用户审核」选择「全部用户」，核对昵称下方的 ID。</small></label>
    <label>登录账号<input name="username" autocomplete="off" ${usernameAttributes}><small>${usernameRules}</small></label>
    ${passwordFields('初始密码', true)}
    <small>初始密码须为 18–128 个字符。创建后请私下交给对方。</small>
    ${adminPermissionChoices()}
    <label>你的当前密码<input name="currentPassword" type="password" autocomplete="current-password" maxlength="128" required></label>`, async form => {
    const displayName = readAdminName(form);
    const password = confirmedPassword(form);
    const selected = form.getAll('permissions');
    if (!selected.length) throw new Error('请至少勾选一项后台权限。');
    const response = await api('/accounts', { method: 'POST', data: {
      currentPassword: form.get('currentPassword'), userId: form.get('userId'), username: form.get('username'),
      displayName, password, permissions: selected
    } });
    return `已新增管理员 ${response.account.displayName}。`;
  }, '创建管理员');
}

function editAdminName(account) {
  const previousDisplayName = account.displayName || '';
  openDialog('编辑管理员姓名', `<p class="editor-context"><span>登录账号 ${esc(account.username)}</span></p>
    ${adminNameField(previousDisplayName)}
    <label>主账号当前密码<input name="currentPassword" type="password" autocomplete="current-password" maxlength="128" required></label>`, async form => {
    const displayName = readAdminName(form);
    if (displayName === previousDisplayName) throw new Error('请先修改姓名。');
    await api('/accounts/' + encodeURIComponent(account.userId) + '/name', { method: 'PATCH', data: {
      currentPassword: form.get('currentPassword'), displayName, previousDisplayName
    } });
    delete pages.audit;
    return '管理员姓名已保存。';
  });
}

function saveAdminAccount(account, currentPassword, permissions, enabled) {
  return api('/accounts/' + encodeURIComponent(account.userId), { method: 'PATCH', data: {
    currentPassword, permissions, enabled, revision: account.revision, permissionSchema: 2
  } });
}

function editAdminPermissions(account) {
  openDialog('编辑管理员权限', `<p class="editor-context"><strong>${esc(account.username)}</strong><span>${esc(account.userId)}</span></p>
    ${adminPermissionChoices(account.permissions)}
    <small>权限调整后，对方需重新登录网页后台。</small>
    <label>主账号当前密码<input name="currentPassword" type="password" autocomplete="current-password" maxlength="128" required></label>`, async form => {
    const selected = form.getAll('permissions');
    if (!selected.length) throw new Error('请至少勾选一项后台权限。');
    if (selected.length === account.permissions.length && selected.every(scope => account.permissions.includes(scope))) {
      throw new Error('请先调整要授予的权限。');
    }
    await saveAdminAccount(account, form.get('currentPassword'), selected, account.enabled);
    return '管理员权限已更新。';
  });
}

function changeAdminStatus(account) {
  const enabled = !account.enabled;
  const action = enabled ? '恢复启用' : '停用';
  const effect = enabled ? '对方可以用原账号和密码重新登录。' : '该账号的后台会话会立即失效。';
  openDialog(`${action}管理员`, `<p>确认${action}「${esc(account.username)}」？${effect}</p>
    <label>主账号当前密码<input name="currentPassword" type="password" autocomplete="current-password" maxlength="128" required autofocus></label>`, async form => {
    await saveAdminAccount(account, form.get('currentPassword'), account.permissions, enabled);
    return `管理员已${action}。`;
  }, `确认${action}`);
}

function editSettings() {
  const { settings, version } = pages.settings;
  openDialog('编辑统计设置', `<label>前台心跳间隔（秒）<input name="heartbeat" type="number" min="15" max="60" step="1" value="${esc(settings.heartbeatSeconds)}" required></label>
    <label>活跃超时（秒）<input name="presence" type="number" min="30" max="300" step="1" value="${esc(settings.presenceSeconds)}" required></label>
    <small>活跃超时至少为心跳间隔的两倍。</small>`, async data => {
    const heartbeatSeconds = Number(data.get('heartbeat'));
    const presenceSeconds = Number(data.get('presence'));
    if (presenceSeconds < heartbeatSeconds * 2) throw new Error('活跃超时至少为心跳间隔的两倍。');
    await api('/settings', { method: 'PATCH', data: { settings: { heartbeatSeconds, presenceSeconds }, version } });
    return '统计设置已更新';
  });
}
async function changeModelPublication(button, id, publish) {
  const path = publish ? '/drafts/' + encodeURIComponent(id) + '/publish' : '/quotes/' + encodeURIComponent(id) + '/model';
  const pending = modelPublicationRequests.get(path) || { key: requestKey(), busy: false };
  if (pending.busy) return;
  pending.busy = true;
  modelPublicationRequests.set(path, pending);
  const currentAdmin = admin;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '处理中…';
  try {
    const result = await api(path, { method: publish ? 'POST' : 'DELETE', key: pending.key });
    const confirmed = publish ? result.published : result.archived;
    if (confirmed !== true) throw new Error('服务器暂未确认操作，请刷新后重试。');
    if (admin !== currentAdmin) return;
    modelPublicationRequests.delete(path);
    delete pages.quotes;
    delete pages.drafts;
    showNotice(publish ? '型号已发布' : '型号已移入草稿箱');
    if (section === 'quotes' || section === 'drafts') await loadSection();
  } catch (error) {
    if (admin === currentAdmin) showNotice(error.message);
  } finally {
    pending.busy = false;
    button.disabled = false;
    button.textContent = label;
  }
}

async function showQuoteHistory(id, offset = 0) {
  const current = section;
  const activeDialog = dialog.firstElementChild;
  const response = await api('/quotes/' + encodeURIComponent(id) + '/history?offset=' + offset);
  if (!admin || section !== current || dialog.firstElementChild !== activeDialog) return;
  const quote = response.quote;
  const events = (response.events || []).map(event => `<tr><td>${stamp(event.publishedAt)}</td><td>${money(event.priceCents)}</td></tr>`).join('');
  const pagination = response.count > 300 ? `<div class="pagination">
    <span class="muted">第 ${offset + 1}–${Math.min(offset + 300, response.count)} 条，共 ${response.count} 条</span>
    <button class="secondary" data-history="-300" type="button"${offset === 0 ? ' disabled' : ''}>上一页</button>
    <button class="secondary" data-history="300" type="button"${offset + 300 >= response.count ? ' disabled' : ''}>下一页</button></div>` : '';
  openDialog('价格历史', `<p class="editor-context"><strong>${esc(brandName(quote.brand))} · ${esc(quote.model)}</strong><span>${esc(quote.specification || '默认规格')}${response.archived ? ' · 草稿' : ''}</span></p>
    <p class="muted">原始调价记录 · 北京时间</p>
    ${events ? `<table><thead><tr><th>发布时间</th><th>价格</th></tr></thead><tbody>${events}</tbody></table>` : empty('暂无调价记录。')}${pagination}`);
  for (const button of dialog.querySelectorAll('[data-history]')) {
    button.addEventListener('click', async () => {
      button.disabled = true;
      try { await showQuoteHistory(id, offset + Number(button.dataset.history)); }
      catch (error) { if (button.isConnected) formError(dialog.querySelector('form'), error.message); }
      finally { button.disabled = false; }
    });
  }
}

async function showUserDetails(user) {
  const current = section;
  const response = await api('/users/' + encodeURIComponent(user.id));
  if (!admin || section !== current || dialog.open) return;
  const detail = response.user || response.userDetails || user;
  const history = (response.history || detail.history || []).map(entry => `<li><strong>${esc(entry.action === 'apply' ? '提交申请' : actionLabels[entry.action] || entry.action)}</strong><span>${stamp(entry.createdAt)}</span>${entry.reason ? `<p>${esc(entry.reason)}</p>` : ''}</li>`).join('');
  openDialog('用户详情', `<div class="person">${avatar(detail)}<div><strong>${esc(detail.nickname || '微信用户')}</strong><span class="readable-id">${esc(detail.id)}</span></div></div>
    <dl class="setting-values"><div><dt>手机号</dt><dd>${esc(detail.phone || detail.phoneNumber || detail.phoneMasked || '未核验')}</dd></div><div><dt>审核状态</dt><dd>${badge(detail.status, accessLabels)}</dd></div></dl>
    ${detail.reason ? `<p>${esc(detail.reason)}</p>` : ''}
    ${history ? `<div><h3>审核记录</h3><ul class="decision-history">${history}</ul></div>` : ''}`);
}

app.addEventListener('toggle', event => {
  const shelf = event.target;
  if (!shelf.classList.contains('empty-brand-shelf')) return;
  if (!shelf.open) { openShelfUsage = null; return; }
  if (openShelfUsage || !pages.quotes) return;
  brandUsage = readBrandUsage(brandUsage);
  openShelfUsage = brandUsage;
  shelf.querySelector('.empty-brand-grid').innerHTML = emptyBrandsByUsage(boardBrands(pages.quotes), openShelfUsage).map(brandTab).join('');
}, true);

app.addEventListener('change', event => {
  if (event.target.id === 'brand-filter' && selectBrandFilter(event.target.value)) app.querySelector('#brand-filter')?.focus();
  if (event.target.id === 'user-filter') {
    userFilter = event.target.value;
    offsets.users = 0;
    delete pages.users;
    void loadSection().then(() => app.querySelector('#user-filter')?.focus());
  }
});
app.addEventListener('click', async event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const { action, id, operation } = button.dataset;
  if (action === 'restore-session') {
    button.disabled = true;
    await restoreDashboard();
    return;
  }
  if (!admin) return;
  if (action === 'logout') {
    button.disabled = true;
    try { await api('/logout', { method: 'POST' }); showLogin(); }
    catch (error) { button.disabled = false; showNotice(error.message); }
    return;
  }
  if (action === 'section') { navigate(id); return; }
  if (action === 'filter-brand') {
    if (selectBrandFilter(id)) app.querySelector('[data-action="filter-brand"][aria-pressed="true"]')?.focus({ preventScroll: true });
    return;
  }
  if (action === 'refresh') { void loadSection(); return; }
  if (action === 'paginate') {
    offsets[section] += Number(id) * pageSizes[section];
    delete pages[section];
    void loadSection();
    return;
  }
  if (action === 'quote-create') editQuote();
  if (action === 'quote-edit' && findQuote(id)) editQuote(findQuote(id));
  if (action === 'quote-draft' || action === 'draft-publish') {
    if (can('quotes')) await changeModelPublication(button, id, action === 'draft-publish');
    return;
  }
  if (action === 'user-action' && findUser(id)) reviseUser(findUser(id), operation);
  if (action.startsWith('home-') && section === 'homeContent' && can('content')) {
    await manageHomeContent(action, id, button);
    return;
  }
  if (action === 'contact-create') editContact();
  if (action.startsWith('contact-') && id) {
    const contact = pages.contacts?.contacts.find(item => item.id === id);
    if (contact && action === 'contact-edit') editContact(contact);
    if (contact && action === 'contact-delete') removeContact(contact);
  }
  if (action === 'account-edit' && pages.settings?.account) editAccount(pages.settings.account);
  if (action === 'account-create' && (admin.canManageAccounts || pages.settings?.canManageAccounts)) addAdminAccount();
  if (admin.canManageAccounts && (action === 'account-name' || action === 'account-permissions' || action === 'account-status')) {
    const account = pages.accounts?.accounts?.find(item => item.userId === id);
    if (!account) return;
    if (action === 'account-name') editAdminName(account);
    else if (account.canManageAccounts) return;
    else if (action === 'account-permissions') editAdminPermissions(account);
    else changeAdminStatus(account);
  }
  if (action === 'settings-edit') editSettings();
  if (action === 'quote-history' || action === 'user-details') {
    button.disabled = true;
    try {
      if (action === 'quote-history') await showQuoteHistory(id);
      else if (findUser(id)) await showUserDetails(findUser(id));
    } catch (error) { showNotice(error.message); }
    finally { button.disabled = false; }
  }
});

function showSessionRestoreError(error) {
  admin = null;
  section = '';
  pageSerial += 1;
  presenceSerial += 1;
  clearTimeout(liveTimer);
  for (const id of Object.keys(pages)) delete pages[id];
  app.innerHTML = `<div class="sign-in"><div class="sign-card"><div class="sign-brand">${brand()}</div>
    <section class="sign-content"><h1>暂时无法恢复登录</h1>
      <div class="form-flow"><p class="muted">${esc(error.message)}</p>
        <button class="primary" data-action="restore-session" type="button">重试</button></div>
    </section></div></div>`;
}

async function restoreDashboard() {
  try {
    const response = await api('/session');
    await showDashboard(response.admin);
  } catch (error) {
    if (error.status === 401 || error.code === 'ADMIN_UNAUTHORIZED') showLogin();
    else showSessionRestoreError(error);
  }
}

if (typeof desktopMedia?.addEventListener === 'function') desktopMedia.addEventListener('change', syncWorkspaceLayout);
else desktopMedia?.addListener?.(syncWorkspaceLayout);

void restoreDashboard();
