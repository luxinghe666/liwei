const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.resolve(__dirname,'..');
function loadViewModule(name) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'lib', name + '.js'), 'utf8'), { module, require: loadViewModule });
  return module.exports;
}
const view = loadViewModule('quote-view');
const plain=value=>JSON.parse(JSON.stringify(value));
const displayedConditions = ['未绑未锁', '非定制机', '非租赁机', '非国补', '淘天未销售', '含税（型号对应）'];
const quote=(id,overrides={})=>({id,brand:'DJI',model:'Osmo Action',specification:'标准套装',conditions:['未激活','含税'],displayConditions:displayedConditions,priceCents:162000,status:'receiving',version:1,updatedAt:'2026-11-14T07:30:00Z',priceChangedAt:'2026-11-14T07:30:00Z',deltaCents:2000,...overrides});
const board = (quotes = [quote('q1')]) => ({
  brands: [{ id: 'DJI', name: 'DJI' }, { id: 'Sony', name: 'Sony' }], quotes
});
const profile = (status = 'approved', values = {}) => ({
  user: { id: 'u1', status, version: status === 'unapplied' ? 0 : 1,
    nickname: '', avatarDataUrl: '', phoneMasked: '', reason: '', ...values },
  contacts: [], heartbeatSeconds: 30
});
const credentials = { token: 's'.repeat(43), expiresAt: '2099-01-01T00:00:00Z', user: { id: 'u1' } };
const noticeVersion = 'quote-access-v1';
function harness(customerServiceRoute, storage = new Map()) {
  const homeCalls = [], homeReplies = [];
  const calls = [], replies = [], presenceReplies = [], renewalReplies = [], timers = new Map(), toasts = [], scroll = [], clipboard = [], wechatLogins = [], privacyRequests = [];
  const pages = new Map(), cache = new Map();
  let timerId = 0, networkListener;
  const wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, plain(value)),
    removeStorageSync: key => storage.delete(key),
    getAppBaseInfo: () => ({ theme: 'light' }),
    onThemeChange() {}, offThemeChange() {}, setNavigationBarColor() {}, setBackgroundColor() {}, setBackgroundTextStyle() {},
    onNetworkStatusChange: fn => { networkListener = fn; },
    offNetworkStatusChange: fn => { if (networkListener === fn) networkListener = undefined; },
    stopPullDownRefresh() {},
    showToast: value => toasts.push(value),
    setClipboardData(value) { clipboard.push(value.data); value.success(); },
    pageScrollTo: value => scroll.push(value),
    requirePrivacyAuthorize: value => { privacyRequests.push(value); value.success(); },
    login: value => { wechatLogins.push(value); value.success({ code: 'real-wx-code' }); },
    request(value) {
      if (value.url.endsWith('/home-content')) {
        homeCalls.push(value);
        const reply = homeReplies.shift();
        if (!reply) return value.fail({});
        if (!reply.deferred) value.success({ statusCode: 200, data: reply });
        return;
      }
      calls.push(value);
      const reply = value.url.endsWith('/me/presence')
        ? presenceReplies.shift() || { data: { status: 'approved', heartbeatSeconds: 30 } }
        : value.url.endsWith('/auth/session')
          ? renewalReplies.shift() || { data: { expiresAt: '2099-01-01T00:00:00Z', user: { id: 'u1' } } }
        : replies.shift();
      if (!reply) throw new Error('Missing reply ' + value.url);
      if (reply.deferred) return;
      if (reply.network) return value.fail({});
      value.success({ statusCode: reply.status || 200, data: reply.data });
    },
    createSelectorQuery() {
      const chain = {
        in() { return chain; },
        selectAll() { chain.many = true; return chain; },
        select() { return chain; },
        boundingClientRect(fn) { chain.callback = fn; return chain; },
        exec() { chain.callback(chain.many ? [] : { width: 300, height: 135 }); }
      };
      return chain;
    }
  };
  const bundled = require('../lib/home-content.json');
  const homeContent = customerServiceRoute === undefined ? bundled : { ...bundled, customerService: customerServiceRoute };
  const config = { homeContent, production: true, apiBaseUrl: 'https://api.longcheng.vip/api/v1' };
  const sessionKey = 'longcheng.quotes.v1.session.' + config.apiBaseUrl;
  function load(file) {
    const resolved = file.endsWith('.js') ? file : file + '.js';
    if (path.basename(resolved) === 'config.js') return config;
    if (path.basename(resolved) === 'customer-service-config.js' && customerServiceRoute !== undefined) return customerServiceRoute;
    if (cache.has(resolved)) return cache.get(resolved).exports;
    const module = { exports: {} };
    cache.set(resolved, module);
    vm.runInNewContext(fs.readFileSync(resolved, 'utf8'), {
      module, wx, require: id => load(path.resolve(path.dirname(resolved), id)), Page: definition => pages.set(resolved, definition),
      setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
      clearTimeout: id => timers.delete(id), console
    }, { filename: resolved });
    return module.exports;
  }
  const api = load(path.join(root, 'lib/quote-api.js'));
  function session(changes = {}) {
    storage.set(sessionKey, { ...credentials, base: config.apiBaseUrl, noticeVersion, ...changes });
  }
  function page(options = {}, visible = true) {
    const filename = path.join(root, 'pages/index/index.js');
    load(filename);
    const definition = pages.get(filename);
    const instance = { ...definition, data: plain(definition.data), setData(value, done) {
      Object.assign(this.data, plain(value));
      done?.();
    } };
    instance.onLoad(options);
    if (visible) instance._visible = true;
    return instance;
  }
  function approved(quotes, user = {}) {
    replies.push({ data: profile('approved', user) }, { data: board(quotes) });
  }
  return { wx, api, page, homeCalls, homeReplies, approved, session, storage, sessionKey, calls, replies, presenceReplies, renewalReplies, timers, toasts, clipboard, scroll, wechatLogins, privacyRequests,
    emitNetwork: isConnected => networkListener({ isConnected }),
    nonPresenceCalls: () => calls.filter(call => !call.url.endsWith('/me/presence')),
    presenceCalls: () => calls.filter(call => call.url.endsWith('/me/presence'))
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const tapQuote = id => ({ currentTarget: { dataset: { id } } });
const form = nickname => ({ detail: { value: { nickname } } });

test('the apply shortcut follows intentional scroll direction only for eligible visitors and resets on tab change', () => {
  const h = harness();
  const p = h.page();
  p.onPageScroll({ scrollTop: 80 });
  assert.equal(p.data.fabCollapsed, false);
  p.setData({ authenticated: true, accessChecked: true, account: { status: 'unapplied' } });
  p.onPageScroll({ scrollTop: 0 });
  p.onPageScroll({ scrollTop: 18 });
  assert.equal(p.data.fabCollapsed, false);
  p.onPageScroll({ scrollTop: 48 });
  p.onPageScroll({ scrollTop: 47 });
  assert.equal(p.data.fabCollapsed, true);
  p.onPageScroll({ scrollTop: 17 });
  assert.equal(p.data.fabCollapsed, false);
  p.onPageScroll({ scrollTop: 68 });
  p.switchTab('mine');
  assert.equal(p.data.fabCollapsed, false);
});

test('native status icons stay legible over the home photograph and switch when the cool white navigation appears', () => {
  const h = harness();
  let navigation;
  h.wx.setNavigationBarColor = value => { navigation = value; };
  const p = h.page();
  assert.equal(navigation.frontColor, '#ffffff');
  p.onPageScroll({ scrollTop: 500 });
  assert.equal(navigation.backgroundColor, '#EBECEE');
  assert.equal(navigation.frontColor, '#000000');
  p.selectTheme({ detail: { value: 2 } });
  assert.equal(navigation.frontColor, '#ffffff');
  assert.equal(navigation.backgroundColor, '#151515');
  p.selectTheme({ detail: { value: 1 } });
  p.onPageScroll({ scrollTop: 0 });
  assert.equal(navigation.frontColor, '#ffffff');
  p.switchTab('mine');
  assert.equal(navigation.backgroundColor, '#EBECEE');
  assert.equal(navigation.frontColor, '#000000');
});

test('model sharing sends a stable ID and no prices and the recipient must use its own approval', async () => {
  const sender = harness(), page = sender.page();
  const rows = [
    quote('q_bundle', { specification: '套装' }),
    quote('q_body', { specification: '单机', status: 'full' }),
    quote('q_other', { model: 'Osmo Pocket' }),
    quote('q_other_brand', { brand: 'Sony' })
  ];
  sender.session();
  sender.approved(rows);
  await page.refresh();
  const group = page.data.groups.find(group => group.model === 'Osmo Action');
  const card = page.onShareAppMessage({ from: 'button', target: { dataset: { groupId: group.id } } });
  assert.match(card.title, /Osmo Action.*出货，就出明价现款/);
  assert.doesNotMatch(JSON.stringify(card), /¥|1620/);
  assert.equal(card.imageUrl, '/assets/quote-share-cover.png');
  assert.equal(card.path, '/pages/index/index?quoteId=q_body');

  const receiver = harness(), recipient = receiver.page({ quoteId: 'q_body' }, false);
  recipient.onShow();
  assert.equal(receiver.calls.length, 0);
  receiver.replies.push({ data: credentials }, { data: profile('pending') });
  await recipient.login();
  assert.equal(recipient.data.sharedModel, true);
  assert.equal(recipient.data.canViewQuotes, false);
  assert.equal(recipient.data.groups.length, 0);
  assert.equal(receiver.nonPresenceCalls().length, 2);
  receiver.approved(rows, { version: 2 });
  await recipient.refresh();
  assert.deepEqual(plain(recipient.data.groups[0].quotes.map(q => q.id)), ['q_bundle', 'q_body']);
  assert.equal(recipient.data.groups.length, 1);
  recipient.showAllQuotes();
  assert.equal(recipient.data.sharedModel, false);
  assert.equal(recipient.data.groups.length, 2);
  recipient.onUnload();
});

test('missing shared quote does not show a different model until the reader shows all', async () => {
  const h = harness(), p = h.page({ quoteId: 'q_removed' });
  h.session();
  h.approved();
  await p.refresh();
  assert.equal(p.data.groups.length, 0);
  p.showAllQuotes();
  assert.equal(p.data.groups[0].quotes[0].id, 'q1');
});

test('Chinese and English records for one brand share one tab while keeping all quoted variants and links', async () => {
  const h = harness(), p = h.page({ quoteId: 'alias-red' });
  h.session();
  const brands = [{ id: 'old', name: 'Apple' }, { id: 'new', name: '苹果' }, { id: 'custom', name: '其他厂牌' }];
  const quotes = [
    quote('alias-red', { brand: 'old', model: 'M1', specification: '红' }),
    quote('alias-blue', { brand: 'new', model: 'M1', specification: '蓝' }),
    quote('alias-next', { brand: 'new', model: 'M2' }),
    quote('other', { brand: 'custom', model: 'M1' })
  ];
  h.replies.push({ data: profile() }, { data: { brands, quotes } });
  await p.refresh();
  assert.deepEqual(plain(p.data.brands.map(brand => [brand.name, brand.modelCount])), [['苹果', 2], ['其他厂牌', 1]]);
  assert.equal(p.data.groups.length, 1);
  assert.deepEqual(plain(p.data.groups[0].quotes.map(quote => quote.id)).sort(), ['alias-blue', 'alias-red']);
  p.showAllQuotes();
  assert.deepEqual(plain(p.data.groups.map(group => group.model)).sort(), ['M1', 'M2']);
});
test('exact money parsing rejects unsafe/invalid/zero values and preserves cents',()=>{
 assert.equal(view.parsePrice('1620.01'),162001);assert.equal(view.parsePrice('1000000.00'),100000000);assert.equal(view.money(162001),'1,620.01');
 for(const input of ['','0','-1','1e3','1.001','NaN','Infinity','1,200','1000000.01','.2','01'])assert.throws(()=>view.parsePrice(input));
});
test('groups never split a model, receiving specs first, full groups last, order uses price time',()=>{
 const groups=view.groups([quote('a',{status:'full',model:'A',updatedAt:'2099-01-01'}),quote('b',{model:'A'}),quote('c',{model:'B',priceChangedAt:'2026-11-13'}),quote('d',{model:'C',status:'full',priceChangedAt:'2026-11-15'})],'DJI');
 assert.deepEqual(plain(groups.map(g=>g.model)),['A','B','C']);assert.deepEqual(plain(groups[0].quotes.map(q=>q.id)),['b','a']);
 assert.equal(view.decorate(quote('a',{status:'full'})).deltaText,'');assert.equal(view.decorate(quote('a',{deltaCents:null})).deltaText,'');assert.equal(view.decorate(quote('a',{deltaCents:0})).deltaText,'— 持平');assert.equal(view.decorate(quote('a',{deltaCents:-100})).deltaText,'▼ 1');
});
test('timestamps use Beijing time and no unverified date gets invented',()=>{assert.equal(view.dateLabel('2026-11-13T16:01:00Z'),'更新于11月14日 00:01');assert.equal(view.dateLabel(''),'更新时间待核实');});
test('opening the trend retains underlying quote metadata without rendering the receiving conditions', async () => {
  const h = harness(), p = h.page();
  const original = quote('pk4', { model: 'PK4标准', specification: '激活含税', priceCents: 262000 });
  const before = JSON.stringify(original);
  h.session();
  h.approved([original]);
  await p.refresh();
  const row = p.data.groups[0].quotes[0];
  const conditionLine = displayedConditions.join(' | ');
  assert.equal(row.detailConditionText, conditionLine);
  assert.equal(row.cashPayment, true);
  assert.equal(row.taxIncluded, true);
  assert.equal(row.freightIncluded, true);
  assert.equal(row.priceText, '2,620');
  for (const field of ['id', 'model', 'specification', 'version', 'updatedAt', 'priceChangedAt', 'priceCents', 'status']) {
    assert.equal(row[field], original[field]);
  }
  h.replies.push({ data: { quote: original, from: '2026-10-16', to: '2026-11-14', points: [] } });
  await p.openQuote(tapQuote('pk4'));
  const template = fs.readFileSync(path.join(root, 'pages/index/index.wxml'), 'utf8');
  const historyBody = template.split('<scroll-view class="history-body"')[1].split('</scroll-view>')[0];
  assert.match(historyBody, /class="chart-stage"/);
  assert.doesNotMatch(historyBody, /收货条件|modal\.(?:conditions|displayConditions|detailConditionText|conditionText)/);
  assert.equal(p.data.modal.conditionText, `现款 | 含运 | ${conditionLine}`);
  assert.equal(p.data.groups[0].quotes[0].detailConditionText, conditionLine);
  assert.equal(JSON.stringify(original), before);
});
test('the quote does not infer display conditions and preserves explicit server terms in order', () => {
  const explicitTerms = ['全新国行原封', '未激活', '配件齐全', '含税（型号对应）'];
  assert.equal(view.decorate(quote('with-terms', { displayConditions: explicitTerms })).detailConditionText, explicitTerms.join(' | '));
  for (const displayConditions of [undefined, [], null, '未激活']) {
    const row = view.decorate(quote('without-terms', { displayConditions }));
    assert.equal(row.detailConditionText, '');
    assert.equal(row.conditionText, '现款 | 含运');
  }
});
test('chart keeps missing days, one point, no history and previous valid date distinction',()=>{
 const chart=view.chart({from:'2026-10-16',to:'2026-11-14',points:[{date:'2026-11-10',priceCents:10000,deltaCents:null,previousDate:null},{date:'2026-11-14',priceCents:12000,deltaCents:2000,previousDate:'2026-11-10'}]},300,135);
 assert.equal(chart.nodes.length,2);assert.match(chart.nodes[1].deltaText,/上一有效记录（2026-11-10）/);assert.doesNotMatch(chart.nodes[1].deltaText,/较昨日/);assert.equal(chart.lines.length,1);
 assert.equal(view.chart({from:'2026-10-16',to:'2026-11-14',points:[{date:'2026-11-14',priceCents:12000,deltaCents:null,previousDate:null}]},300,135).lines.length,0);
 assert.equal(view.chart({from:'2026-10-16',to:'2026-11-14',points:[]},300,135).maxText,'—');
});
test('privacy refusal blocks wx login; successful login sends only a login code', async () => {
  const h = harness(), p = h.page();
  h.wx.requirePrivacyAuthorize = value => value.fail({ errMsg: 'deny' });
  await p.login();
  assert.equal(h.calls.length, 0);
  assert.match(p.data.error, /未取得隐私授权/);

  h.wx.requirePrivacyAuthorize = value => value.success();
  h.replies.push({ data: credentials }, { data: profile('unapplied') });
  await p.login();
  assert.deepEqual(plain(h.nonPresenceCalls()[0].data), { code: 'real-wx-code' });
  assert.equal(p.data.authenticated, true);
  assert.equal(p.data.account.status, 'unapplied');
  assert.equal(h.nonPresenceCalls().length, 2);
  assert.deepEqual(Object.keys(h.storage.get(h.sessionKey)).sort(), ['base', 'expiresAt', 'noticeVersion', 'token']);
  assert.equal(h.api.hasCurrentNotice(), true);
});

test('all unapproved states skip protected endpoints and deep link provides no price', async () => {
  for (const status of ['unapplied', 'pending', 'rejected', 'revoked']) {
    const h = harness(), p = h.page({ quoteId: 'q1' });
    h.session();
    h.replies.push({ data: profile(status, { reason: '测试原因' }) });
    await p.refresh();
    await p.openQuote(tapQuote('q1'));
    assert.equal(p.data.canViewQuotes, false, status);
    assert.equal(p.data.account.status, status);
    assert.deepEqual(plain(p.data.groups), []);
    assert.equal(p.data.modal, null);
    assert.deepEqual(h.calls.map(call => new URL(call.url).pathname), ['/api/v1/me']);
    assert.doesNotMatch(p.onShareAppMessage({ from: 'menu' }).path, /quoteId/);
  }
});

test('legacy signed-in user must accept current notice before any activity is sent', async () => {
  const h = harness(), p = h.page();
  h.session({ noticeVersion: undefined });
  h.replies.push({ data: profile('unapplied') });
  await p.refreshVisible();
  assert.equal(p.data.noticeAccepted, false);
  assert.equal(h.presenceCalls().length, 0);
  await p.authorizeProfile();
  assert.equal(p.data.noticeAccepted, true);
  assert.equal(h.presenceCalls().length, 1);
});

test('optional avatar, WeChat nickname review and server phone failure never create an application', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.replies.push({ data: profile('unapplied') });
  await p.refresh();
  p.authorizePhone({ detail: { errno: 1400001 } });
  assert.match(p.data.profileError, /额度不足/);
  p.authorizePhone({ detail: { errMsg: 'getPhoneNumber:fail deny' } });
  assert.match(p.data.profileError, /未完成微信手机号授权/);
  await p.authorizePhone({ detail: { phoneNumber: '12345678900' } });
  assert.equal(h.calls.length, 1);
  h.replies.push({ status: 503, data: { error: { message: '接口暂不可用' } } });
  await p.authorizePhone({ detail: { code: 'phone-code' } });
  assert.equal(p.data.account.phoneMasked, '');
  assert.match(p.data.profileError, /接口暂不可用/);
  assert.deepEqual(plain(h.calls[1].data), { code: 'phone-code', consentVersion: noticeVersion });
  assert.equal(p.data.applicationOpen, false);
  await p.prepareApplication(form('合法昵称'));
  assert.match(p.data.profileError, /请先通过微信授权手机号/);
  p.reviewNickname({ detail: { pass: false } });
  await p.prepareApplication(form('检测未通过'));
  assert.match(p.data.profileError, /昵称未通过微信检测/);
  assert.equal(h.calls.length, 2);
});

test('avatar selects and reads actual bytes and uses only server-persisted returned avatar', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.replies.push({ data: profile('unapplied') });
  await p.refresh();
  h.wx.compressImage = options => {
    assert.equal(options.src, 'wxfile://selected.png');
    options.success({ tempFilePath: 'wxfile://small.png' });
  };
  h.wx.getFileSystemManager = () => ({
    readFile(options) {
      assert.equal(options.filePath, 'wxfile://small.png');
      assert.equal(options.encoding, 'base64');
      options.success({ data: 'YXZhdGFy' });
    }
  });
  h.replies.push({ data: profile('unapplied', { avatarDataUrl: 'data:image/png;base64,YXZhdGFy' }) });
  await p.chooseAvatar({ detail: { avatarUrl: 'wxfile://selected.png' } });
  assert.deepEqual(plain(h.calls[1].data), { imageBase64: 'YXZhdGFy', consentVersion: noticeVersion });
  assert.equal(p.data.account.avatarDataUrl, 'data:image/png;base64,YXZhdGFy');
  assert.equal(h.storage.get(h.sessionKey).avatarDataUrl, undefined);
});

test('explicit confirmation sends one application, verifies pending response and permits avatar placeholder', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.replies.push({ data: profile('unapplied') });
  await p.refresh();
  h.replies.push({ data: profile('unapplied', { phoneMasked: '188****1122' }) });
  await p.authorizePhone({ detail: { code: 'new-phone-code' } });
  h.replies.push({ data: profile('unapplied', { nickname: '采购测试', phoneMasked: '188****1122' }) });
  await p.prepareApplication(form('采购测试'));
  assert.equal(p.data.applicationOpen, true);
  assert.equal(p.data.account.avatarDataUrl, '');
  assert.equal(h.calls.filter(call => call.url.endsWith('/me/apply')).length, 0);
  p.closeApplication();
  assert.equal(p.data.applicationOpen, false);
  await p.prepareApplication(form('采购测试'));
  h.replies.push({ deferred: true });
  const pending = p.submitApplication();
  await p.submitApplication();
  const calls = h.calls.filter(call => call.url.endsWith('/me/apply'));
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0].data), { consentVersion: noticeVersion });
  calls[0].success({ statusCode: 200, data: profile('pending', { nickname: '采购测试', phoneMasked: '188****1122' }) });
  await pending;
  assert.equal(p.data.applicationOpen, false);
  assert.equal(p.data.account.status, 'pending');
  assert.equal(p.data.canViewQuotes, false);
});

test('local server address and login state cannot be replaced through old cache values', async () => {
  const h = harness();
  h.storage.set('longcheng.unified.v1.base', 'http://127.0.0.1:8787');
  assert.equal(h.api.baseUrl(), 'https://api.longcheng.vip/api/v1');
  for (const changes of [{ token: 'short' }, { token: '!'.repeat(43) }, { expiresAt: 'not-a-date' }, { expiresAt: 123 }, { expiresAt: '2000-01-01' }]) {
    h.session(changes);
    assert.equal(h.api.session(), null);
  }
  h.replies.push({ data: { ...credentials, expiresAt: 'not-a-date' } });
  await assert.rejects(h.api.login(), /响应不完整/);
  assert.equal(h.api.session(), null);
});

test('visible polling does not overlap and keeps current brand and updated time', async () => {
  const h = harness(), p = h.page();
  h.session();
  p.setData({ selectedBrand: 'Sony' });
  h.replies.push({ data: profile('approved') }, { deferred: true });
  const pending = p.refresh(), overlapping = p.refresh();
  await tick();
  assert.equal(h.calls.length, 2);
  h.calls[1].success({ statusCode: 200, data: board([quote('s', { brand: 'Sony' })]) });
  await Promise.all([pending, overlapping]);
  assert.equal(p.data.selectedBrand, 'Sony');
  assert.equal(p.data.groups[0].quotes[0].updatedText, '更新于11月14日 15:30');
  p.startPolling();
  assert.equal(h.timers.size, 1);
  assert.equal(h.timers.values().next().value.delay, 30000);
  p.onHide();
  assert.equal(h.timers.size, 0);
  assert.equal(p.data.canViewQuotes, false);
  assert.equal(h.presenceCalls().at(-1).data.foreground, false);
});

test('brand tabs resolve bundled logos for known IDs and display names, and support new names without a logo', () => {
  const cases = [
    ['DJI', 'DJI', 'dji'], ['insta360', '影石', 'insta360'], ['brand-c', '佳能', 'canon'],
    ['NiKoN', '尼康', 'nikon'], ['brand-s', 'SONY', 'sony'], ['适马', '适马', 'sigma'],
    ['brand-h', '华为', 'huawei'], ['stock-apple', 'Apple', 'apple'], ['brand-oppo', 'OPPO', 'oppo'],
    ['brand-v', 'vivo', 'vivo'], ['brand-mi', '小米', 'xiaomi'], ['brand-one', 'OnePlus', 'oneplus'],
    ['brand-honor', '荣耀', 'honor'], ['brand-dyson', '戴森', 'dyson'], ['phone', 'REDMI', 'redmi'],
    ['storage', 'Western Digital', 'wd'], ['console', 'Steamdeck', 'steamdeck'],
    ['camera', 'Fujifilm instax', 'instax'], ['laptop', '联想', 'lenovo'],
    ['notebook', 'Lenovo ThinkPad', 'thinkpad'], ['custom', '自定义品牌', '']
  ];
  for (const [id, name, file] of cases) {
    const catalog = view.orderBrands([{ id, name }]);
    const tab = catalog.find(brand => brand.id === id);
    assert.ok(tab, id);
    assert.equal(tab.logoPath, file ? '/assets/quote-brands/' + file + '.png' : '');
    if (file) {
      assert.equal(catalog.filter(brand => brand.logoPath === tab.logoPath).length, 1);
      assert.ok(fs.statSync(path.join(root, tab.logoPath)).isFile());
    }
    else assert.equal(tab.name, name);
  }
});

test('brand tabs follow published model counts and keep the selected brand when rankings change', async () => {
  const h = harness(), p = h.page();
  h.session();
  const brands = [{ id: 'DJI', name: 'DJI' }, { id: 'Sony', name: 'Sony' }, { id: '尼康', name: '尼康' }];
  const dji = [quote('a'), quote('b', { specification: '全能套装' }), quote('c', { specification: '单机' })];
  const sony = [quote('s1', { brand: 'Sony', model: 'A' }), quote('s2', { brand: 'Sony', model: 'B', status: 'full' })];
  h.replies.push({ data: profile() }, { data: { brands, quotes: [...dji, ...sony] } });
  await p.refresh();
  assert.deepEqual(plain(p.data.brands.map(({ id, modelCount }) => [id, modelCount])), [['Sony', 2], ['DJI', 1]]);
  assert.ok(p.data.emptyBrands.some(brand => brand.id === '尼康'));
  assert.equal(p.data.selectedBrand, 'Sony');
  const ranked = brands.map((brand, index) => ({ ...brand, modelCount: [3, 2, 0][index] }));
  h.replies.push({ data: profile() }, { data: { brands: ranked, quotes: [...dji, ...sony, quote('d', { model: 'Other' }), quote('e', { model: 'Third' })] } });
  await p.refresh();
  assert.deepEqual(plain(p.data.brands.map(brand => brand.id)), ['DJI', 'Sony']);
  assert.equal(p.data.selectedBrand, 'Sony');
  assert.equal(p.data.groups.length, 2);
});

test('tab, brand, model, background, and reshow send only relevant authenticated presence', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.approved();
  await p.refresh();
  p.goToQuotes();
  h.replies.push({ data: { quote: quote('q1'), points: [] } });
  await p.openQuote(tapQuote('q1'));
  assert.equal(h.presenceCalls().at(-1).data.brand, 'DJI');
  assert.equal(h.presenceCalls().at(-1).data.model, 'q1');
  p.closeHistory();
  assert.equal(h.presenceCalls().at(-1).data.model, undefined);
  p.onHide();
  h.approved();
  p.onShow();
  await tick();
  const signals = h.presenceCalls().map(call => plain(call.data));
  assert.equal(signals.at(-2).foreground, false);
  assert.equal(signals.at(-1).foreground, true);
  assert(signals.every((signal, i) => i === 0 || signal.sequence > signals[i - 1].sequence));
  assert(signals.every(signal => !Object.hasOwn(signal, 'userId')));
  p.onUnload();
});

test('reconnect and permissions failures remove displayed pricing and expired token returns to login', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.approved();
  await p.refresh();
  h.emitNetwork(false);
  assert.equal(p.data.canViewQuotes, false);
  assert.equal(p.data.groups.length, 0);
  assert.match(p.data.error, /网络连接已断开/);
  h.approved([quote('q1', { version: 2 })]);
  h.emitNetwork(true);
  await tick();
  assert.equal(p.data.groups[0].quotes[0].version, 2);
  h.replies.push({ network: true });
  await p.refresh();
  assert.equal(p.data.groups.length, 0);
  assert.equal(p.data.canViewQuotes, false);
  assert.match(p.data.error, /网络/);
  h.replies.push({ status: 401, data: { error: { message: 'expired' } } });
  await p.refresh();
  assert.equal(p.data.authenticated, false);
  assert.equal(p.data.groups.length, 0);
  assert.equal(h.api.session(), null);
});

test('newer revoke signal prevents both in-flight list and trend responses from repopulating cache', async () => {
  const h = harness(), p = h.page({ quoteId: 'q1' });
  h.session();
  h.approved();
  await p.refresh();
  h.replies.push({ deferred: true }, { data: profile('approved') }, { deferred: true });
  const history = p.openQuote(tapQuote('q1'));
  const stale = p.refresh();
  await tick();
  const historyRequest = h.calls.find(call => call.url.endsWith('/history'));
  const staleBoard = h.calls.filter(call => call.url.endsWith('/quote-board')).at(-1);
  assert.equal(p.data.modal.id, 'q1');
  h.presenceReplies.push({ data: { status: 'revoked' } });
  h.replies.push({ data: profile('revoked', { version: 2, reason: '权限已调整' }) });
  await p.reportPresence(true);
  await tick();
  assert.equal(p.data.account.status, 'revoked');
  assert.equal(p.data.account.reason, '权限已调整');
  assert.equal(p.data.activeTab, 'quotes');
  assert.equal(p.data.canViewQuotes, false);
  staleBoard.success({ statusCode: 200, data: board([quote('old')]) });
  historyRequest.success({ statusCode: 200, data: { quote: quote('q1'), points: [] } });
  await Promise.all([history, stale]);
  assert.equal(p.data.groups.length, 0);
  assert.equal(p.data.modal, null);
  assert.equal(p.data.graph, null);
});

test('server forbids old trend read immediately and status reread does not fetch prices', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.approved();
  await p.refresh();
  h.replies.push({ status: 403, data: { error: { code: 'QUOTE_ACCESS_REQUIRED' } } },
    { data: profile('revoked', { version: 2 }) });
  await p.openQuote(tapQuote('q1'));
  await tick();
  assert.equal(p.data.account.status, 'revoked');
  assert.equal(p.data.groups.length, 0);
  assert.equal(p.data.modal, null);
  assert.equal(h.calls.filter(call => call.url.endsWith('/quote-board')).length, 1);
});

function tapCopy(copyKind, id) {
  return { currentTarget: { dataset: { copyKind, id } } };
}

test('copy requires privacy permission, writes exact configured number, and reports actual failure', async () => {
  const h = harness(), p = h.page();
  p.setData({ contacts: [{ id: 'c1', wechat: 'confirmed-contact' }] });
  const event = tapCopy('contact', 'c1');
  h.wx.requirePrivacyAuthorize = options => options.fail({ errMsg: 'deny' });
  await p.copyCardValue(event);
  assert.equal(h.clipboard.length, 0);
  h.wx.requirePrivacyAuthorize = options => options.success();
  await p.copyCardValue(event);
  assert.deepEqual(h.clipboard, ['confirmed-contact']);
  assert.equal(h.toasts.at(-1).title, '已复制');
  assert.equal(p.data.copiedContactId, 'c1');
  assert.equal(h.toasts.at(-1).duration, 1000);
  const reset = h.timers.get(p._copyFeedbackTimer);
  assert.equal(reset.delay, 1000);
  reset.fn();
  assert.equal(p.data.copiedContactId, '');
  h.wx.setClipboardData = options => options.fail();
  await p.copyCardValue(event);
  assert.equal(h.toasts.at(-1).title, '复制失败，请重试');
});

test('newer copy wins after a slow native write and hidden pages do not show success', async () => {
  const h = harness(), p = h.page(), writes = [];
  p.setData({ contacts: [{ id: 'a', wechat: 'first' }, { id: 'b', wechat: 'second' }] });
  h.wx.setClipboardData = options => writes.push(options);
  const first = p.copyCardValue(tapCopy('contact', 'a'));
  await tick();
  const second = p.copyCardValue(tapCopy('contact', 'b'));
  await tick();
  assert.equal(writes.length, 1);
  writes[0].success();
  await tick();
  assert.equal(writes[1].data, 'second');
  assert.equal(p.data.copiedContactId, '');
  p.onHide();
  writes[1].success();
  await Promise.all([first, second]);
  assert.equal(p.data.copiedContactId, '');
  assert.equal(h.toasts.length, 0);
});

const expectedShippingAddress = '河南省郑州市管城回族区陇海马路通讯新天地4c26成龙\n李伟 18835558751';

test('home places the shipping address before the buying contacts and cooperation rules', () => {
  const home = fs.readFileSync(path.join(root, 'pages/index/home.wxml'), 'utf8');
  const access = fs.readFileSync(path.join(root, 'pages/index/access.wxml'), 'utf8');
  const address = home.indexOf('>收货地址<');
  const contacts = home.indexOf('is="quoteContacts"');
  const rules = home.indexOf('id="cooperation-rules"');
  assert.ok(address >= 0 && contacts > address && rules > contacts);
  assert.match(home.slice(address, contacts), /<template is="cardCopyButton"[^>]*kind:\s*'shipping'/);
  assert.match(home.slice(contacts, rules), /采销信息/);
  const contactCard = access.split('<template name="quoteContacts">')[1];
  assert.match(contactCard, /<template is="cardCopyButton"[^>]*kind:\s*'contact'[^>]*contactId:\s*item\.id/);
  const button = access.match(/<template name="cardCopyButton">\s*(<button\b[^>]*>)/)?.[1];
  assert.ok(button);
  assert.match(button, /bindtap="copyCardValue"/);
  assert.match(button, /data-copy-kind="{{kind}}"/);
  assert.match(button, /data-id="{{contactId}}"/);
});

test('the wholesale carousel slide leads guests and signed-in users to the home contacts section', () => {
  const home = fs.readFileSync(path.join(root, 'pages/index/home.wxml'), 'utf8');
  assert.match(home, /<view id="home-contacts">\s*<template is="quoteContacts"/);
  const h = harness(), p = h.page();
  const slideIndex = p.data.banners.findIndex(item => item.id === 'trade');
  assert.ok(slideIndex >= 0);
  p.selectBanner({ currentTarget: { dataset: { index: slideIndex } } });
  assert.equal(p.data.bannerIndex, slideIndex);
  const slide = p.data.banners[slideIndex];
  assert.match(slide.title + slide.subtitle + slide.cta, /大宗贸易.*垫资.*期货.*定价.*采销/);
  for (const authenticated of [false, true]) {
    p.setData({ authenticated });
    p.openBanner({ currentTarget: { dataset: { id: slide.id } } });
    assert.equal(h.scroll.at(-1).selector, '#home-contacts');
    assert.equal(h.scroll.at(-1).offsetTop, -p.data.navReservedHeight);
    assert.equal(p.data.activeTab, 'home');
  }
  assert.equal(h.clipboard.length, 0);
});

test('the shared copy button resolves separate contact records and ignores missing values', async () => {
  const h = harness(), p = h.page();
  p.setData({ contacts: [] });
  await p.copyCardValue(tapCopy('contact', 'a'));
  p.setData({ contacts: [
    { id: 'a', name: '同名采销', wechat: 'wx-first' },
    { id: 'b', name: '同名采销', wechat: 'wx-second' },
    { id: 'empty', name: '未设置', wechat: '' }
  ] });
  await p.copyCardValue(tapCopy('contact', 'missing'));
  await p.copyCardValue(tapCopy('contact', 'empty'));
  await p.copyCardValue(tapCopy('other', 'a'));
  assert.deepEqual(h.clipboard, []);
  assert.equal(h.toasts.length, 0);
  await p.copyCardValue(tapCopy('contact', 'b'));
  await p.copyCardValue(tapCopy('shipping', 'b'));
  await p.copyCardValue(tapCopy('contact', 'a'));
  assert.deepEqual(h.clipboard, ['wx-second', expectedShippingAddress, 'wx-first']);
  assert.equal(p.data.copiedContactId, 'a');
  assert.equal(p.data.copiedShippingAddress, false);
});

test('shipping address copy writes both exact lines and shows success for one second only after the native write', async () => {
  const h = harness(), p = h.page(), writes = [];
  h.wx.setClipboardData = options => writes.push(options);
  h.wx.requirePrivacyAuthorize = options => options.fail({ errMsg: 'deny' });
  await p.copyCardValue(tapCopy('shipping'));
  assert.equal(writes.length, 0);
  assert.equal(p.data.copiedShippingAddress, false);

  h.wx.requirePrivacyAuthorize = options => options.success();
  const failed = p.copyCardValue(tapCopy('shipping'));
  await tick();
  assert.equal(writes[0].data, expectedShippingAddress);
  assert.equal(p.data.copiedShippingAddress, false);
  writes[0].fail();
  await failed;
  assert.equal(p.data.copiedShippingAddress, false);

  const copied = p.copyCardValue(tapCopy('shipping'));
  await tick();
  assert.equal(writes[1].data, expectedShippingAddress);
  assert.equal(p.data.copiedShippingAddress, false);
  writes[1].success();
  await copied;
  assert.equal(p.data.copiedShippingAddress, true);
  const reset = h.timers.get(p._copyFeedbackTimer);
  assert.equal(reset.delay, 1000);
  reset.fn();
  assert.equal(p.data.copiedShippingAddress, false);
});

test('address and contact taps share one native write queue and only the last tap receives feedback', async () => {
  for (const addressFirst of [true, false]) {
    const h = harness(), p = h.page(), writes = [];
    h.wx.setClipboardData = options => writes.push(options);
    p.setData({ contacts: [{ id: 'buyer', wechat: 'buyer-wechat' }] });
    const copyAddress = () => p.copyCardValue(tapCopy('shipping'));
    const copyContact = () => p.copyCardValue(tapCopy('contact', 'buyer'));
    const first = addressFirst ? copyAddress() : copyContact();
    await tick();
    const second = addressFirst ? copyContact() : copyAddress();
    await tick();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].data, addressFirst ? expectedShippingAddress : 'buyer-wechat');
    writes[0].success();
    await tick();
    assert.equal(h.toasts.length, 0);
    assert.equal(p.data.copiedShippingAddress, false);
    assert.equal(p.data.copiedContactId, '');
    assert.equal(writes.length, 2);
    assert.equal(writes[1].data, addressFirst ? 'buyer-wechat' : expectedShippingAddress);
    writes[1].success();
    await Promise.all([first, second]);
    assert.equal(p.data.copiedShippingAddress, !addressFirst);
    assert.equal(p.data.copiedContactId, addressFirst ? 'buyer' : '');
    assert.equal(h.toasts.length, 1);
  }
});

test('closed history ignores late responses and stale trend versions have visible retry', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.approved([quote('q1', { version: 3 })]);
  await p.refresh();
  h.replies.push({ deferred: true });
  const first = p.openQuote(tapQuote('q1'));
  p.closeHistory();
  h.calls.find(call => call.url.endsWith('/history')).success({ statusCode: 200, data: { quote: quote('q1'), points: [] } });
  await first;
  assert.equal(p.data.modal, null);
  assert.equal(p.data.graph, null);

  h.replies.push({ data: { quote: quote('q1', { version: 2 }), points: [] } });
  await p.openQuote(tapQuote('q1'));
  assert.match(p.data.historyError, /已更新/);
  assert.equal(p.data.modal.version, 3);
  assert.equal(p.data.graph, null);
});

test('quote refresh cannot regress a newer version fetched from history', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.approved([quote('q1', { version: 3, priceCents: 190000 })]);
  await p.refresh();
  h.approved([quote('q1', { version: 2, priceCents: 180000 })]);
  await p.refresh();
  assert.equal(p.data.groups[0].quotes[0].priceCents, 190000);
  assert.equal(p.data.groups[0].quotes[0].version, 3);
});

test('anchor restoration retains item offset instead of returning to page top', () => {
  const h = harness(), p = h.page();
  p._scrollTop = 420;
  h.wx.createSelectorQuery = () => ({
    in() { return this; }, select() { return this; }, boundingClientRect(fn) { this.callback = fn; return this; },
    exec() { this.callback({ top: 100 }); }
  });
  p.restoreAnchor({ id: 'quote-q1', top: 50, scrollTop: 420 });
  assert.equal(h.scroll[0].scrollTop, 470);
  p._scrollTop = 600;
  p.restoreAnchor({ id: 'quote-q1', top: 50, scrollTop: 420 });
  assert.equal(h.scroll.length, 1);
});

test('local expiry clears prices before one official WeChat reauthentication and rereads approval', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.approved();
  await p.refresh();
  p.startPolling();
  h.storage.get(h.sessionKey).expiresAt = '2000-01-01T00:00:00Z';
  const timer = h.timers.values().next().value;
  h.timers.clear();
  h.replies.push({ deferred: true });
  const restoring = timer.fn();
  await tick();
  assert.equal(p.data.groups.length, 0);
  assert.equal(p.data.canViewQuotes, false);
  assert.equal(h.wechatLogins.length, 1);
  assert.equal(h.privacyRequests.length, 0);
  const exchange = h.calls.find(call => call.url.endsWith('/auth/wechat'));
  h.replies.push({ data: profile('revoked') });
  exchange.success({ statusCode: 200, data: { ...credentials, token: 'n'.repeat(43) } });
  await restoring;
  assert.equal(p.data.authenticated, true);
  assert.equal(p.data.account.status, 'revoked');
  assert.equal(p.data.canViewQuotes, false);
  assert.equal(h.calls.filter(call => call.url.endsWith('/quote-board')).length, 1);
  assert.equal(h.api.session().token, 'n'.repeat(43));
});

test('reopening renews the same approved session without repeated WeChat or profile authorization', async () => {
  const h = harness(), p = h.page({}, false);
  const originalExpiry = new Date(Date.now() + 3600000).toISOString();
  h.session({ expiresAt: originalExpiry });
  h.approved();
  await p.onShow();
  assert.equal(h.calls.filter(call => call.url.endsWith('/auth/session')).length, 1);
  assert.equal(h.api.session().expiresAt, credentials.expiresAt);
  assert.equal(h.api.session().token, credentials.token);
  assert.equal(h.wechatLogins.length, 0);
  assert.equal(h.privacyRequests.length, 0);
  assert.equal(p.data.canViewQuotes, true);
  p.onHide();
  h.approved();
  await p.onShow();
  assert.equal(h.calls.filter(call => call.url.endsWith('/auth/session')).length, 1);
  assert.equal(p.data.canViewQuotes, true);
  p.onUnload();
});

test('quiet restoration is deduplicated, preserves consent on network failure and never restores after logout', async () => {
  const h = harness();
  h.session({ expiresAt: '2000-01-01T00:00:00Z' });
  let completeLogin;
  h.wx.login = callbacks => { h.wechatLogins.push(callbacks); completeLogin = callbacks; };
  const first = h.api.restoreSession();
  const second = h.api.restoreSession();
  assert.equal(first, second);
  assert.equal(h.wechatLogins.length, 1);
  h.replies.push({ network: true });
  completeLogin.success({ code: 'official-renewal-code' });
  await assert.rejects(first, /网络/);
  assert.equal(h.api.session(), null);
  assert.equal(h.api.canRestoreSession(), true);
  const next = h.api.restoreSession();
  h.api.clearSession();
  completeLogin.success({ code: 'late-official-code' });
  await assert.rejects(next, /取消/);
  assert.equal(h.api.canRestoreSession(), false);
  assert.equal(h.calls.length, 1);
});

test('renewal rejection uses official identity once and explicit privacy refusal disables future quiet restoration', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.renewalReplies.push({ status: 401, data: { error: { code: 'UNAUTHORIZED' } } });
  h.replies.push({ data: { ...credentials, token: 'n'.repeat(43) } }, { data: profile('pending') });
  await p.onShow();
  assert.equal(h.wechatLogins.length, 1);
  assert.equal(h.calls.filter(call => call.url.endsWith('/quote-board')).length, 0);
  assert.equal(p.data.account.status, 'pending');
  assert.equal(p.data.canViewQuotes, false);
  h.wx.requirePrivacyAuthorize = value => value.fail({ errMsg: 'deny' });
  await p.login();
  assert.equal(h.api.session(), null);
  assert.equal(h.api.canRestoreSession(), false);
});

test('legacy expired sessions without current privacy consent never silently log in', async () => {
  const h = harness(), p = h.page({}, false);
  h.session({ expiresAt: '2000-01-01T00:00:00Z', noticeVersion: undefined });
  await p.onShow();
  assert.equal(h.calls.length, 0);
  assert.equal(h.wechatLogins.length, 0);
  assert.equal(p.data.authenticated, false);
});

test('a late background 401 during foreground renewal recovers once without leaving loading active', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.approved();
  await p.refresh();
  h.presenceReplies.push({ deferred: true });
  p.onHide();
  const background = h.presenceCalls().at(-1);
  h.renewalReplies.push({ deferred: true });
  const resume = p.onShow();
  await tick();
  const renewal = h.calls.find(call => call.url.endsWith('/auth/session'));
  h.replies.push({ data: { ...credentials, token: 'n'.repeat(43) } }, { data: profile('pending') });
  background.success({ statusCode: 401, data: { error: { code: 'UNAUTHORIZED' } } });
  renewal.success({ statusCode: 200, data: { expiresAt: credentials.expiresAt, user: { id: 'u1' } } });
  await resume;
  assert.equal(h.wechatLogins.length, 1);
  assert.equal(p.data.loading, false);
  assert.equal(p.data.authenticated, true);
  assert.equal(p.data.account.status, 'pending');
  assert.equal(p.data.canViewQuotes, false);
  assert.equal(h.api.session().token, 'n'.repeat(43));
  p.onUnload();
});

test('in-flight quotes cannot reappear after logout, even on a network failure', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.replies.push({ data: profile('approved') }, { deferred: true });
  const pending = p.refresh();
  await tick();
  h.replies.push({ network: true });
  await p.logout();
  h.calls.find(call => call.url.endsWith('/quote-board')).success({ statusCode: 200, data: board() });
  await pending;
  assert.equal(p.data.authenticated, false);
  assert.equal(p.data.groups.length, 0);
  assert.equal(h.api.session(), null);
  assert.match(p.data.error, /本机已退出/);
});

test('session lost during scroll measurement clears data, while session replacement preserves the new identity', async () => {
  for (const replace of [false, true]) {
    const h = harness(), p = h.page();
    h.session();
    h.approved();
    let measured;
    p.scrollAnchor = () => new Promise(resolve => { measured = resolve; });
    const pending = p.refresh();
    await tick();
    assert.equal(typeof measured, 'function');
    h.api.clearSession();
    if (replace) h.session({ token: 'n'.repeat(43) });
    measured(null);
    await pending;
    assert.equal(p.data.groups.length, 0);
    if (replace) assert.equal(h.api.session().token, 'n'.repeat(43));
    else assert.equal(p.data.account, null);
  }
});

test('an empty board puts the full preset catalog in the closed shelf, with no selected brand', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.replies.push({ data: profile() }, { data: { brands: [], quotes: [] } });
  await p.refresh();
  p.goToQuotes();
  assert.deepEqual(plain(p.data.brands), []);
  assert.deepEqual(plain(p.data.groups), []);
  assert.equal(p.data.selectedBrand, '');
  assert.equal(p.data.brandShelfOpen, false);
  assert.deepEqual(plain(p.data.emptyBrands.map(brand => brand.name)).sort(),
    ['大疆', '影石', '佳能', '尼康', '索尼', '适马', '华为', '苹果', 'OPPO', 'vivo', '小米', '一加', '荣耀', '戴森',
      '红米', '罗技', '技嘉', '微星', '七彩虹', '英特尔', 'AMD', '致钛', '宏碁', '三星', '西数', '影驰',
      '任天堂', 'Steam Deck', '拍立得', '联想', '华硕', '机械革命', '惠普', 'ThinkPad'].sort());
  assert.ok(p.data.emptyBrands.every(brand => brand.modelCount === 0 && brand.logoPath));
  p.toggleBrandShelf();
  assert.equal(p.data.brandShelfOpen, true);
  p.closeBrandShelf();
  assert.equal(p.data.brandShelfOpen, false);
  p.toggleBrandShelf();
  p.switchTab('mine');
  assert.equal(p.data.brandShelfOpen, false);
});

test('only explicit brand taps rank the empty shelf and the published row keeps model-count order', async () => {
  const h = harness(), p = h.page();
  h.session();
  const published = [quote('a', { model: 'A' }), quote('b', { model: 'B' }), quote('s', { brand: 'Sony' })];
  for (let i = 0; i < 3; i++) {
    h.approved(published);
    await p.refresh();
    p.goToQuotes();
    assert.equal(p.data.selectedBrand, 'DJI');
    p.toggleBrandShelf();
    p.closeBrandShelf();
  }
  p.selectBrand(tapQuote('Sony'));
  assert.deepEqual(plain(p.data.brands.map(brand => brand.id)), ['DJI', 'Sony']);
  assert.equal(p.data.selectedBrand, 'Sony');
  h.replies.push({ data: profile() }, { data: { brands: [], quotes: [] } });
  await p.refresh();
  p.toggleBrandShelf();
  assert.equal(p.data.brands.length, 0);
  assert.deepEqual(plain(p.data.emptyBrands.slice(0, 3).map(brand => brand.name)), ['索尼', '大疆', '影石']);
});

test('shelf taps keep the open grid stable, then rank by device-local frequency with stable ties', async () => {
  async function openEmptyShelf(device) {
    const p = device.page();
    device.session();
    device.approved([]);
    await p.refresh();
    p.goToQuotes();
    p.toggleBrandShelf();
    return p;
  }
  const names = p => plain(p.data.emptyBrands.map(brand => brand.name));
  const h = harness(), p = await openEmptyShelf(h);
  const original = names(p);
  for (const id of ['thinkpad', 'redmi', 'thinkpad']) {
    p.inspectShelfBrand(tapQuote(id));
    assert.equal(p.data.brandShelfOpen, true);
    assert.deepEqual(names(p), original);
  }
  assert.ok(h.toasts.at(-1)?.title, 'tapping an empty brand gives visible feedback');
  h.approved([]);
  await p.refresh();
  assert.deepEqual(names(p), original);
  p.closeBrandShelf();
  p.toggleBrandShelf();
  assert.deepEqual(names(p), ['ThinkPad', '红米', ...original.filter(name => !['红米', 'ThinkPad'].includes(name))]);
  p.inspectShelfBrand(tapQuote('redmi'));
  p.closeBrandShelf();
  p.toggleBrandShelf();
  assert.deepEqual(names(p).slice(0, 2), ['红米', 'ThinkPad']);
  p.inspectShelfBrand(tapQuote('thinkpad'));
  p.onUnload();
  const reopened = await openEmptyShelf(harness(undefined, h.storage));
  assert.deepEqual(names(reopened).slice(0, 2), ['ThinkPad', '红米']);
  assert.deepEqual(names(await openEmptyShelf(harness())), original);
});

test('publishing and withdrawing the last model move a brand between the main row and the shelf', async () => {
  const h = harness(), p = h.page();
  h.session();
  const brands = [{ id: 'a', name: '苹果' }, { id: 'v', name: 'vivo' }];
  const apple = quote('q-apple', { brand: 'a', model: 'iPhone' });
  const vivo = quote('q-vivo', { brand: 'v', model: 'X200' });
  async function refresh(quotes) {
    h.replies.push({ data: profile() }, { data: { brands, quotes } });
    await p.refresh();
  }
  await refresh([apple]);
  p.goToQuotes();
  assert.equal(p.data.selectedBrand, 'a');
  assert.ok(p.data.emptyBrands.some(brand => brand.id === 'v'));
  await refresh([apple, vivo]);
  assert.ok(p.data.brands.some(brand => brand.id === 'v'));
  assert.ok(!p.data.emptyBrands.some(brand => brand.id === 'v'));
  await refresh([vivo]);
  assert.equal(p.data.selectedBrand, 'v');
  assert.equal(p.data.groups[0].model, 'X200');
  assert.ok(p.data.emptyBrands.some(brand => brand.id === 'a'));
  p.toggleBrandShelf();
  p.onHide();
  assert.deepEqual(plain(p.data.emptyBrands), []);
  assert.equal(p.data.brandShelfOpen, false);
});

test('the service row opens the configured WeChat conversation from a guest tap without sharing quote or account data', () => {
  const route = { corpId: 'ww1234567890abcdef', url: 'https://work.weixin.qq.com/kfid/kf_test_fixture?enc_scene=test' };
  const h = harness(route), p = h.page();
  const chats = [];
  h.wx.openCustomerServiceChat = options => chats.push(options);
  p.switchTab('mine');
  p.openCustomerService();
  p.openCustomerService();
  assert.equal(chats.length, 1);
  assert.equal(chats[0].corpId, route.corpId);
  assert.deepEqual(plain(chats[0].extInfo), { url: route.url });
  assert.equal(chats[0].showMessageCard, false);
  assert.equal(p.data.customerServiceBusy, true);
  chats[0].complete();
  assert.equal(p.data.customerServiceBusy, false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.wechatLogins.length, 0);
});

test('native service failures allow another tap and stay quiet after a page is unloaded', () => {
  const h = harness(), p = h.page();
  const notices = [], chats = [];
  h.wx.showModal = options => notices.push(options);
  h.wx.openCustomerServiceChat = options => chats.push(options);

  p.openCustomerService();
  assert.match(chats[0].extInfo.url, /^https:\/\/work\.weixin\.qq\.com\/kfid\//);
  chats[0].fail({ errMsg: 'openCustomerServiceChat:fail cancel' });
  assert.equal(notices.length, 0);
  assert.equal(p.data.customerServiceBusy, false);

  p.openCustomerService();
  chats[1].fail({ errMsg: 'openCustomerServiceChat:fail' });
  assert.equal(notices.length, 1);
  p.openCustomerService();
  p.onUnload();
  p.setData = () => assert.fail('updated an unloaded page');
  chats[2].fail({ errMsg: 'openCustomerServiceChat:fail' });
  chats[2].complete();
  assert.equal(notices.length, 1);
});

test('the service row explains unavailable routing without opening a substitute conversation', () => {
  const h = harness({}), p = h.page();
  const notices = [];
  h.wx.showModal = options => notices.push(options);
  h.wx.openCustomerServiceChat = () => assert.fail('an unconfigured route must not open');
  p.openCustomerService();
  assert.equal(notices.length, 1);
  assert.match(notices[0].content + notices[0].title, /配置|未开通/);
  assert.equal(p.data.customerServiceBusy, false);
});

test('active package removes the legacy manager route and uses narrowly scoped official privacy controls', () => {
  const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));
  assert.deepEqual(app.pages, ['pages/index/index']);
  for (const name of ['js', 'json', 'wxml', 'wxss']) {
    assert.equal(fs.existsSync(path.join(root, 'pages/quote-edit/index.' + name)), false);
  }
  const paths = ['pages/index/index.js', 'pages/index/index.wxml', 'pages/index/access.wxml', 'pages/index/mine.wxml', 'lib/quote-api.js', 'lib/wechat-customer-service.js'];
  const sources = paths.map(file => fs.readFileSync(path.join(root, file), 'utf8')).join('\n');
  for (const forbidden of ['toggleManagement', '/admin/', 'getUserProfile', 'chooseMedia', 'chooseMessageFile', 'uploadFile',
    '/erp/', '/orders', '/payments', 'requestSubscribeMessage', 'getClipboardData']) {
    assert.equal(sources.includes(forbidden), false, forbidden);
  }
  for (const native of ['open-type="getPhoneNumber"', 'open-type="chooseAvatar"', 'type="nickname"', 'openCustomerServiceChat']) assert(sources.includes(native));
  assert.match(fs.readFileSync(path.join(root, 'pages/index/mine.wxml'), 'utf8'), /<button[^>]*bindtap="openCustomerService"/);
  const markup = fs.readFileSync(path.join(root, 'pages/index/index.wxml'), 'utf8');
  assert.doesNotMatch(markup, /&amp;/);
  assert.match(markup, /<scroll-view class="history-body" scroll-y/);
  assert.ok(markup.indexOf('class="close-history"') < markup.indexOf('class="history-body"'));
});

test('application sheet shows field errors independently, preserves drafts and resumes verified profiles', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.replies.push({ data: profile('unapplied') });
  await p.refresh();
  p.openApplication();
  assert.equal(p.data.applicationStep, 'profile');
  await p.prepareApplication(form(' '));
  assert.match(p.data.applicationErrors.nickname, /昵称/);
  assert.match(p.data.applicationErrors.phone, /手机号/);
  assert.equal(p.data.profileError, '');
  const pulse = p.data.applicationPulse;
  await p.prepareApplication(form(' '));
  assert.notEqual(p.data.applicationPulse, pulse);

  p.changeNickname({ detail: { value: '相机同行' } });
  assert.equal(p.data.applicationErrors.nickname, undefined);
  assert.match(p.data.applicationErrors.phone, /手机号/);
  p.authorizePhone({ detail: { errMsg: 'getPhoneNumber:fail deny' } });
  assert.match(p.data.applicationErrors.phone, /未完成微信手机号授权/);
  p.closeApplication();
  p.openApplication();
  assert.equal(p.data.draftNickname, '相机同行');
  assert.equal(p.data.applicationStep, 'profile');

  const phoneMasked = '188****1234';
  h.replies.push({ data: profile('unapplied', { phoneMasked }) });
  await p.authorizePhone({ detail: { code: 'single-use' } });
  assert.equal(p.data.applicationErrors.phone, undefined);
  h.replies.push({ data: profile('unapplied', { nickname: '相机同行', phoneMasked }) });
  await p.prepareApplication(form('相机同行'));
  assert.equal(p.data.applicationStep, 'review');
  p.editApplication();
  assert.equal(p.data.applicationStep, 'profile');
  assert.equal(p.data.draftNickname, '相机同行');
  p.closeApplication();
  p.openApplication();
  assert.equal(p.data.applicationStep, 'review');
  assert.equal(h.calls.filter(call => call.url.endsWith('/me/apply')).length, 0);
});

test('a late profile save may persist the nickname but cannot reopen a dismissed application sheet', async () => {
  const h = harness(), p = h.page();
  h.session();
  const phoneMasked = '188****1234';
  h.replies.push({ data: profile('unapplied', { phoneMasked }) });
  await p.refresh();
  p.openApplication();
  h.replies.push({ deferred: true });
  const saving = p.prepareApplication(form('申请人'));
  p.closeApplication();
  const save = h.calls.find(call => call.url.endsWith('/me/profile'));
  save.success({ statusCode: 200, data: profile('unapplied', { phoneMasked, nickname: '申请人' }) });
  await saving;
  assert.equal(p.data.applicationOpen, false);
  assert.equal(p.data.profileAction, '');
  p.openApplication();
  assert.equal(p.data.applicationStep, 'review');
  p.reviewNickname({ detail: { pass: false } });
  assert.equal(p.data.applicationStep, 'profile');
  await p.submitApplication();
  assert.equal(h.calls.filter(call => call.url.endsWith('/me/apply')).length, 0);
});

test('application height follows the displayed step and current errors, ignoring stale measurements', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.replies.push({ data: profile('unapplied', { phoneMasked: '188****1234', nickname: '摄影同行' }) });
  await p.refresh();
  const pending = [];
  h.wx.createSelectorQuery = () => {
    let selector, read;
    const query = {
      in() { return query; },
      select(value) { selector = value; return query; },
      boundingClientRect(callback) { read = callback; },
      exec() { pending.push({ selector, read }); }
    };
    return query;
  };
  p.openApplication();
  const review = pending.pop();
  assert.equal(review.selector, '#application-review-content');
  p.editApplication();
  const formStep = pending.pop();
  assert.equal(formStep.selector, '#application-profile-content');
  formStep.read({ height: 271.4 });
  review.read({ height: 191.1 });
  assert.equal(p.data.applicationContentHeight, 272);

  p.reviewNickname({ detail: { pass: false } });
  pending.pop().read({ height: 295.8 });
  assert.equal(p.data.applicationContentHeight, 296);
  p.changeNickname({ detail: { value: '试用昵称' } });
  pending.pop().read({ height: 271.4 });
  assert.equal(p.data.applicationContentHeight, 272);
  h.wx.createSelectorQuery = () => ({});
  assert.doesNotThrow(() => p.measureApplicationContent());
  p.closeApplication();
  assert.doesNotThrow(() => p.measureApplicationContent());
});

test('polling a pending decision closes the confirmation sheet even if the submit response then fails', async () => {
  const h = harness(), p = h.page();
  const verified = { nickname: '申请人甲', phoneMasked: '188****1122' };
  h.session();
  h.replies.push({ data: profile('unapplied', verified) });
  await p.refresh();
  p.openApplication();
  assert.equal(p.data.applicationStep, 'review');
  h.replies.push({ deferred: true });
  const submitting = p.submitApplication();
  const apply = h.calls.find(call => call.url.endsWith('/me/apply'));
  assert.equal(p.data.profileAction, 'apply');
  h.replies.push({ data: profile('pending', verified) });
  await p.refresh();
  assert.equal(p.data.account.status, 'pending');
  assert.equal(p.data.applicationOpen, false);
  apply.fail({});
  await submitting;
  assert.equal(p.data.profileAction, '');
  assert.equal(p.data.profileError, '');
  assert.equal(p.data.applicationOpen, false);
  assert.equal(h.calls.filter(call => call.url.endsWith('/me/apply')).length, 1);
});

test('foreground rechecks suspend submission, resume the same draft and isolate late writes across accounts', async () => {
  const h = harness(), p = h.page();
  const applicantA = profile('unapplied', { nickname: '申请人甲', phoneMasked: '188****1122' });
  const applicantB = profile('unapplied', { id: 'u2' });
  h.session();
  h.replies.push({ data: applicantA });
  await p.refresh();
  p.openApplication();
  p.editApplication();
  await p.prepareApplication(form(applicantA.user.nickname));
  assert.equal(p.data.applicationStep, 'review');
  p.onHide();
  h.replies.push({ deferred: true });
  const resumingA = p.onShow();
  await tick();
  assert.equal(p.data.accessChecked, false);
  await p.submitApplication();
  assert.equal(h.calls.filter(call => call.url.endsWith('/me/apply')).length, 0);
  h.calls.filter(call => call.url.endsWith('/me')).at(-1).success({ statusCode: 200, data: applicantA });
  await resumingA;
  assert.equal(p.data.accessChecked, true);
  assert.equal(p.data.applicationOpen, true);
  assert.equal(p.data.applicationStep, 'review');
  assert.equal(p.data.draftNickname, applicantA.user.nickname);

  p.editApplication();
  h.replies.push({ deferred: true });
  const savingA = p.prepareApplication(form('甲的修改'));
  const oldWrite = h.calls.find(call => call.url.endsWith('/me/profile'));
  p.onHide();
  h.session({ token: 'b'.repeat(43) });
  h.renewalReplies.push({ data: { expiresAt: credentials.expiresAt, user: { id: 'u2' } } });
  h.replies.push({ data: applicantB });
  await p.onShow();
  assert.equal(p.data.account.id, 'u2');
  assert.equal(p.data.account.phoneMasked, '');
  assert.equal(p.data.draftNickname, null);
  assert.equal(p.data.applicationOpen, false);
  assert.equal(p.data.applicationStep, 'profile');
  assert.equal(p.data.profileAction, '');
  p.openApplication();
  h.replies.push({ deferred: true });
  const phoneB = p.authorizePhone({ detail: { code: 'b-phone-code' } });
  oldWrite.success({ statusCode: 200, data: profile('unapplied', { ...applicantA.user, nickname: '甲的修改' }) });
  await savingA;
  assert.equal(p.data.account.id, 'u2');
  assert.equal(p.data.account.nickname, '');
  assert.equal(p.data.profileAction, 'phone');
  h.calls.find(call => call.url.endsWith('/me/phone')).success({
    statusCode: 200, data: profile('unapplied', { id: 'u2', phoneMasked: '189****2233' })
  });
  await phoneB;
  assert.equal(p.data.account.phoneMasked, '189****2233');
  assert.equal(p.data.profileAction, '');
});

test('managed home content applies for guests and uses the same effective address, banner action and WeChat route', async () => {
  const h = harness(), p = h.page();
  const content = plain(require('../lib/home-content.json'));
  content.version = 6;
  content.shippingAddress = { address: '本地验收路 12 号', name: '演示收件人', phone: '010-12345678' };
  content.customerService.url = 'https://work.weixin.qq.com/kfid/kfFixtureRoute';
  content.banners = [{ ...content.banners[0], id: 'new-id', action: 'contacts', cta: '找采销' }];
  h.homeReplies.push(content);
  await p.onShow();
  await tick();
  assert.deepEqual(plain(p.data.shippingAddress), content.shippingAddress);
  assert.deepEqual(plain(p.data.banners), content.banners);
  p.openBanner({ currentTarget: { dataset: { id: 'new-id' } } });
  assert.equal(h.scroll.at(-1).selector, '#home-contacts');
  let route;
  h.wx.openCustomerServiceChat = options => { route = options; options.complete(); };
  p.openCustomerService();
  assert.equal(route.extInfo.url, content.customerService.url);
  await p.copyShippingAddress();
  assert.equal(h.clipboard[0], '本地验收路 12 号\n演示收件人 010-12345678');
  const offline = h.page();
  await offline.refreshHomeContent();
  assert.deepEqual(plain(offline.data.shippingAddress), content.shippingAddress);
  assert.equal(h.wechatLogins.length, 0);
});

test('invalid or stale public configuration cannot displace the most recently fetched valid response', async () => {
  const h = harness(), p = h.page();
  h.session();
  const content = plain(require('../lib/home-content.json'));
  content.version = 5;
  content.banners = [content.banners[3]];
  h.homeReplies.push({ deferred: true }, content);
  const older = p.refreshHomeContent();
  await p.refreshHomeContent();
  assert.equal(h.homeCalls[0].header.Authorization, undefined);
  h.homeCalls[0].success({ statusCode: 200, data: { ...content, version: 3, banners: [] } });
  await older;
  h.homeReplies.push({ ...content, version: 6, customerService: { corpId: 'wrong', url: 'https://example.org/' } });
  await p.refreshHomeContent();
  assert.equal(p._homeVersion, 5);
  assert.equal(p.data.banners[0].id, 'trade');
});
