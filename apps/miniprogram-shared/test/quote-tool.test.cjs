const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.resolve(__dirname,'..');
const viewModule={exports:{}}; vm.runInNewContext(fs.readFileSync(path.join(root,'lib/quote-view.js'),'utf8'),{module:viewModule}); const view=viewModule.exports;
const plain=value=>JSON.parse(JSON.stringify(value));
const quote=(id,overrides={})=>({id,brand:'DJI',model:'Osmo Action',specification:'标准套装',conditions:['未激活','含税'],priceCents:162000,status:'receiving',version:1,updatedAt:'2026-11-14T07:30:00Z',priceChangedAt:'2026-11-14T07:30:00Z',deltaCents:2000,...overrides});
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
function harness() {
  const storage = new Map(), calls = [], replies = [], presenceReplies = [], timers = new Map(), toasts = [], scroll = [], clipboard = [];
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
    requirePrivacyAuthorize: value => value.success(),
    login: value => value.success({ code: 'real-wx-code' }),
    request(value) {
      calls.push(value);
      const reply = value.url.endsWith('/me/presence')
        ? presenceReplies.shift() || { data: { status: 'approved', heartbeatSeconds: 30 } }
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
  const config = { production: true, apiBaseUrl: 'https://quotes.example.com/api/v1' };
  const sessionKey = 'longcheng.quotes.v1.session.' + config.apiBaseUrl;
  function load(file) {
    const resolved = file.endsWith('.js') ? file : file + '.js';
    if (path.basename(resolved) === 'config.js') return config;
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
  return { wx, api, page, approved, session, storage, sessionKey, calls, replies, presenceReplies, timers, toasts, clipboard, scroll,
    emitNetwork: isConnected => networkListener({ isConnected }),
    nonPresenceCalls: () => calls.filter(call => !call.url.endsWith('/me/presence')),
    presenceCalls: () => calls.filter(call => call.url.endsWith('/me/presence'))
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const tapQuote = id => ({ currentTarget: { dataset: { id } } });
const form = nickname => ({ detail: { value: { nickname } } });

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
test('confirmed cash tax freight policy covers every row without rewriting stored identity or history',()=>{
 const defaults='原封 | 未激活 | 未绑未锁 | 非定制机 | 非租赁机 | 非国补 | 淘天未销售 | 含税（型号对应）';
 for(const status of ['receiving','full'])for(const conditions of [[],['未激活','含票'],['现款','含税','含运','未激活','含票']]){
  const original=quote('stable-id',{status,conditions}),before=JSON.stringify(original),row=view.decorate(original);
  assert.equal(row.cashPayment,true);assert.equal(row.taxIncluded,true);assert.equal(row.freightIncluded,true);
  assert.equal(row.conditionText,'现款 | 含运 | '+defaults);
  assert.equal(row.detailConditionText,defaults);
  assert.equal(JSON.stringify(original),before);for(const field of ['id','version','updatedAt','priceChangedAt','priceCents'])assert.equal(row[field],original[field]);
  if(status==='full')assert.equal(row.deltaText,'');
 }
});
test('SKU condition line keeps explicit activation, packaging and extra terms without repeating defaults',()=>{
 const sku=quote('q-active',{conditions:['未激活','激活未使用','已激活','原封（未激活）',' 全新国行原封 ','非国补','含税(型号对应)','配件齐全','配件齐全']});
 assert.equal(view.decorate(sku).detailConditionText,'全新国行原封 | 激活未使用 | 未绑未锁 | 非定制机 | 非租赁机 | 非国补 | 淘天未销售 | 配件齐全 | 含税（型号对应）');
 for(const [specification,state] of [['单机（激活）','激活'],['单机 已激活','已激活'],['单机（仅激活）','激活'],['单机（未激活）','未激活']]){
  const terms=view.decorate(quote('q',{specification,conditions:['未激活']})).detailConditionText.split(' | ');
  assert.equal(terms[1],state);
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
  assert.equal(h.api.baseUrl(), 'https://quotes.example.com/api/v1');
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

test('copy requires privacy permission, writes exact configured number, and reports actual failure', async () => {
  const h = harness(), p = h.page();
  p.setData({ contacts: [{ id: 'c1', wechat: 'confirmed-contact' }] });
  const event = { currentTarget: { dataset: { id: 'c1' } } };
  h.wx.requirePrivacyAuthorize = options => options.fail({ errMsg: 'deny' });
  await p.copyContact(event);
  assert.equal(h.clipboard.length, 0);
  h.wx.requirePrivacyAuthorize = options => options.success();
  await p.copyContact(event);
  assert.deepEqual(h.clipboard, ['confirmed-contact']);
  assert.equal(h.toasts.at(-1).title, '已复制');
  h.wx.setClipboardData = options => options.fail();
  await p.copyContact(event);
  assert.equal(h.toasts.at(-1).title, '复制失败，请重试');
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

test('local expired session clears prices and background timers before network calls', async () => {
  const h = harness(), p = h.page();
  h.session();
  h.approved();
  await p.refresh();
  p.startPolling();
  h.storage.get(h.sessionKey).expiresAt = '2000-01-01T00:00:00Z';
  const timer = h.timers.values().next().value;
  h.timers.clear();
  await timer.fn();
  assert.equal(h.nonPresenceCalls().length, 2);
  assert.equal(p.data.authenticated, false);
  assert.equal(p.data.groups.length, 0);
  assert.match(p.data.error, /登录已过期/);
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

test('empty brands persist through refresh without inventing quotes', async () => {
  const h = harness(), p = h.page();
  h.session();
  const brands = ['佳能', '尼康', '适马', '索尼'].map(name => ({ id: name, name }));
  for (const brand of brands) {
    p.setData({ selectedBrand: brand.id });
    h.replies.push({ data: profile() }, { data: { brands, quotes: [] } });
    await p.refresh();
    assert.equal(p.data.selectedBrand, brand.id);
    assert.deepEqual(plain(p.data.groups), []);
  }
});

test('active package removes the legacy manager route and uses narrowly scoped official privacy controls', () => {
  const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));
  assert.deepEqual(app.pages, ['pages/index/index']);
  for (const name of ['js', 'json', 'wxml', 'wxss']) {
    assert.equal(fs.existsSync(path.join(root, 'pages/quote-edit/index.' + name)), false);
  }
  const paths = ['pages/index/index.js', 'pages/index/index.wxml', 'pages/index/access.wxml', 'lib/quote-api.js'];
  const sources = paths.map(file => fs.readFileSync(path.join(root, file), 'utf8')).join('\n');
  for (const forbidden of ['toggleManagement', '/admin/', 'getUserProfile', 'chooseMedia', 'chooseMessageFile', 'uploadFile',
    'openCustomerServiceChat', '/erp/', '/orders', '/payments', 'requestSubscribeMessage', 'getClipboardData']) {
    assert.equal(sources.includes(forbidden), false, forbidden);
  }
  for (const native of ['open-type="getPhoneNumber"', 'open-type="chooseAvatar"', 'type="nickname"']) assert(sources.includes(native));
  const markup = fs.readFileSync(path.join(root, 'pages/index/index.wxml'), 'utf8');
  assert.doesNotMatch(markup, /&amp;/);
  assert.match(markup, /<scroll-view class="history-body" scroll-y/);
  assert.ok(markup.indexOf('class="close-history"') < markup.indexOf('class="history-body"'));
});
