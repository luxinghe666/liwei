import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import { createQuoteService, initializeQuoteSchema } from '../quote-service.mjs';

const consent = { consentVersion: 'quote-access-v1' };
const config = { appId: 'wx1111111111111111', appSecret: 'fictional-credential' };
const verifiedAdmin = { userId: 'fixture-admin', permissions: ['quotes', 'users', 'presence', 'settings', 'audit'] };
const validPhone = { purePhoneNumber: '000000009876', countryCode: '86' };
const board = '/quote-board';
const edit = '/admin/quotes/q-a';
const visibleFields = /priceCents|deltaCents|"points"|"quotes"/;

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'quote-access-'));
  const dbPath = join(dir, 'isolated.sqlite');
  let time = Date.parse('2026-11-15T10:30:00Z');
  const at = new Date(time).toISOString();
  const inspect = callback => {
    const db = new DatabaseSync(dbPath);
    try { return callback(db); } finally { db.close(); }
  };
  inspect(db => {
    initializeQuoteSchema(db);
    const account = db.prepare("INSERT INTO users VALUES(?,?,?,NULL,?,?,?)");
    account.run('fixture-admin', 'old-admin', '旧管理员', '["admin"]', 'existing-hash', at);
    account.run('legacy-customer', 'legacy-customer', '旧用户', '["viewer"]', 'disabled', at);
    account.run('foreign-admin', 'foreign-admin', '其他小程序账号', '["admin"]', 'disabled', at);
    const bind = db.prepare('INSERT INTO wechat_identities VALUES(?,?,?,?)');
    bind.run(config.appId, 'openid_admin', verifiedAdmin.userId, at);
    bind.run(config.appId, 'openid_legacy', 'legacy-customer', at);
    bind.run('wx2222222222222222', 'openid_foreign', 'foreign-admin', at);
    db.exec(`CREATE TABLE user_profiles (user_id TEXT PRIMARY KEY, nickname TEXT, avatar BLOB, phone TEXT, country_code TEXT, phone_verified_at TEXT);
      INSERT INTO user_profiles VALUES('legacy-customer','历史昵称',NULL,'000000000123','86','2026-10-25T10:00:00Z');
      CREATE TABLE orders(id TEXT PRIMARY KEY);
      INSERT INTO orders VALUES('archived-order');`);
    db.prepare("INSERT INTO quote_catalog VALUES ('q-a','虚构品牌','虚构型号','规格一','[]',245000,'receiving',1,?,?)").run(at, at);
    db.prepare("INSERT INTO quote_price_events(quote_id,price_cents,published_at,actor_id,source) VALUES('q-a',245000,?,'fixture-admin','fixture')").run(at);
  });
  let providerCalls = 0;
  const settings = {
    dbPath, localTestOnly: true, wechatConfig: config, clock: () => time,
    wechatProvider: { exchange: async ({ code }) => ({ openid: 'openid_' + code }) },
    phoneProvider: async args => {
      providerCalls++;
      return options.phoneProvider ? options.phoneProvider(args) : validPhone;
    }
  };
  let service = createQuoteService(settings);
  t.after(() => { service.close(); rmSync(dir, { force: true, recursive: true }); });
  async function request(method, path, body, token, adminUser) {
    return service.dispatch({ method, path: '/api/v1' + path, body, adminUser,
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'idempotency-key': 'requested-change-123' } });
  }
  const ok = async (...args) => {
    const response = await request(...args);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const login = code => ok('POST', '/auth/wechat', { code });
  const asAdmin = (method, path, body) => ok(method, path, body, undefined, verifiedAdmin);
  const decision = (id, action, version, reason) => asAdmin('PATCH', '/admin/users/' + id, { action, version, reason });
  async function apply(code) {
    const session = await login(code);
    await ok('POST', '/me/profile', { ...consent, nickname: '虚构用户' }, session.token);
    await ok('POST', '/me/phone', { ...consent, code: 'phone_' + code }, session.token);
    return { ...session, profile: (await ok('POST', '/me/apply', consent, session.token)).user };
  }
  return {
    request, ok, login, asAdmin, decision, apply, inspect, isVerifiedAdmin: id => service.isVerifiedAdmin(id),
    now: () => new Date(time).toISOString(), advance: seconds => { time += seconds * 1000; },
    restart: () => { service.close(); service = createQuoteService(settings); },
    calls: () => providerCalls
  };
}

async function assertQuoteDenied(f, token, status = 403) {
  for (const path of [board, board + '/q-a', board + '/q-a/history', board + '/q-a/history?approved=1', board + '/unknown/history']) {
    const reply = await f.request('GET', path, undefined, token);
    assert.equal(reply.status, status);
    assert.doesNotMatch(JSON.stringify(reply.body), visibleFields);
  }
}

test('申请、通过、撤回、恢复与重启：旧会话不能读板块、明细或走势', async t => {
  const f = fixture(t);
  await assertQuoteDenied(f, undefined, 401);
  const applied = await f.apply('customer');
  const optimistic = await f.ok('POST', '/me/apply', consent, applied.token);
  assert.equal(optimistic.user.version, 1);
  assert.equal(optimistic.user.status, 'pending');
  assert.doesNotMatch(JSON.stringify(optimistic), visibleFields);
  await assertQuoteDenied(f, applied.token);
  await f.decision(applied.user.id, 'approve', 1, '资料核对');
  const b = await f.ok('GET', board, undefined, applied.token);
  assert.equal(b.quotes[0].priceCents, 245000);
  const history = await f.ok('GET', board + '/q-a/history', undefined, applied.token);
  assert.equal(history.points[0].priceCents, 245000);
  await f.decision(applied.user.id, 'revoke', 2, '权限到期');
  await assertQuoteDenied(f, applied.token);
  const retry = await f.login('customer');
  assert.equal(retry.user.id, applied.user.id);
  await assertQuoteDenied(f, retry.token);
  assert.equal((await f.request('POST', '/me/apply', consent, retry.token)).status, 409);
  f.restart();
  assert.equal((await f.ok('GET', '/me', undefined, retry.token)).user.status, 'revoked');
  await f.decision(applied.user.id, 'restore', 3, '恢复访问');
  assert.equal((await f.ok('GET', board, undefined, applied.token)).quotes[0].priceCents, 245000);
  const log = await f.asAdmin('GET', '/admin/audit');
  assert.deepEqual(log.events.map(e => e.action), ['restore', 'revoke', 'approve', 'apply']);
  const applicationEvent = log.events.find(event => event.action === 'apply');
  assert.equal(applicationEvent.actorId, applied.user.id);
  assert.equal(applicationEvent.actorName, '');
  assert.doesNotMatch(JSON.stringify(log), /000000009876|openid|fictional-credential/);
});

test('管理鉴权分离且保留已核验旧管理员；普通用户不会迁移为已通过', async t => {
  const f = fixture(t);
  const adminMini = await f.login('admin');
  assert.deepEqual(adminMini.user, { id: verifiedAdmin.userId });
  assert.equal(f.isVerifiedAdmin(verifiedAdmin.userId), true);
  assert.equal(f.isVerifiedAdmin('foreign-admin'), false);
  assert.equal(f.isVerifiedAdmin('legacy-customer'), false);
  await assertQuoteDenied(f, adminMini.token);
  for (const endpoint of ['/admin/board', '/admin/users', '/admin/presence', '/admin/settings', '/admin/audit']) {
    assert.equal((await f.request('GET', endpoint, undefined, adminMini.token)).status, 401);
    assert.equal((await f.request('GET', endpoint, undefined, undefined, { userId: 'legacy-customer', permissions: verifiedAdmin.permissions })).status, 403);
  }
  assert.equal((await f.request('GET', '/admin/presence', undefined, undefined, { ...verifiedAdmin, permissions: ['quotes'] })).status, 403);
  const body = { priceCents: 251000, status: 'receiving', version: 1 };
  assert.equal((await f.request('PATCH', '/quote-board/q-a', body, adminMini.token)).status, 404);
  const saved = await f.asAdmin('PATCH', edit, body);
  assert.equal(saved.quote.priceCents, 251000);
  const events = await f.asAdmin('GET', edit + '/history');
  assert.deepEqual(events.events.map(event => event.priceCents), [251000, 245000]);
  const old = await f.login('legacy');
  const me = await f.ok('GET', '/me', undefined, old.token);
  assert.equal(me.user.id, 'legacy-customer');
  assert.equal(me.user.status, 'unapplied');
  assert.equal(me.user.nickname, '历史昵称');
  assert.equal(me.user.phoneMasked, '000****0123');
  await assertQuoteDenied(f, old.token);
  const prereqs = await f.ok('POST', '/me/apply', consent, old.token);
  assert.equal(prereqs.user.status, 'pending');
  assert.equal(f.calls(), 0);
  assert.equal(f.inspect(db => db.prepare("SELECT password_hash FROM users WHERE id='fixture-admin'").get().password_hash), 'existing-hash');
  assert.equal(f.inspect(db => db.prepare('SELECT count(*) n FROM orders').get().n), 1);
});

test('拒绝、反复申请与并发审批保留审核版本，未另开价格通道', async t => {
  const f = fixture(t);
  const { token, user } = await f.apply('denial');
  const path = '/admin/users/' + user.id;
  const edits = await Promise.all([
    f.request('PATCH', path, { action: 'reject', version: 1, reason: '资料待补' }, undefined, verifiedAdmin),
    f.request('PATCH', path, { action: 'approve', version: 1 }, undefined, verifiedAdmin)
  ]);
  assert.deepEqual(edits.map(e => e.status), [200, 409]);
  assert.equal(edits[1].body.error.code, 'VERSION_CONFLICT');
  const me = await f.ok('GET', '/me', undefined, token);
  assert.equal(me.user.status, 'rejected');
  assert.equal(me.user.reason, '资料待补');
  await assertQuoteDenied(f, token);
  assert.equal((await f.request('POST', '/me/apply', consent, token)).status, 409);
  const list = await f.asAdmin('GET', '/admin/users?status=rejected');
  assert.equal(list.count, 1);
  assert.equal(list.users[0].phone, undefined);
  assert.equal((await f.asAdmin('GET', path)).user.phone, '+86 000000009876');
});

test('手机号凭证单次核验，不按同手机号、同名合并账号，不泄露异常内容', async t => {
  let resolvePhone, observed;
  const wait = new Promise(resolve => { resolvePhone = resolve; });
  const f = fixture(t, { phoneProvider: async ({ code, openid }) => {
    observed = openid;
    if (code === 'wait') return wait;
    if (code === 'denied') throw Object.assign(new Error('上游敏感异常'), { code: 'WECHAT_PHONE_CONFIG' });
    return validPhone;
  } });
  const a = await f.login('phonea'), b = await f.login('phoneb');
  const missingConsent = await f.request('POST', '/me/profile', { nickname: '昵称' }, a.token);
  assert.equal(missingConsent.body.error.code, 'PROFILE_CONSENT_REQUIRED');
  assert.equal((await f.request('POST', '/me/apply', consent, a.token)).body.error.code, 'PROFILE_INCOMPLETE');
  assert.equal((await f.request('POST', '/me/phone', { ...consent, code: 'manual', phone: '00012345678' }, a.token)).status, 400);
  const failed = await f.request('POST', '/me/phone', { ...consent, code: 'denied' }, a.token);
  assert.equal(failed.body.error.code, 'WECHAT_PHONE_CONFIG');
  assert.doesNotMatch(JSON.stringify(failed), /上游敏感异常/);
  const first = f.ok('POST', '/me/phone', { ...consent, code: 'wait' }, a.token);
  assert.equal(observed, 'openid_phonea');
  assert.equal((await f.request('POST', '/me/phone', { ...consent, code: 'wait' }, b.token)).body.error.code, 'WECHAT_PHONE_CODE_USED');
  assert.equal((await f.request('POST', '/me/phone', { ...consent, code: 'wait2' }, a.token)).body.error.code, 'WECHAT_PHONE_PENDING');
  resolvePhone(validPhone);
  assert.equal((await first).user.phoneMasked, '000****9876');
  await f.ok('POST', '/me/phone', { ...consent, code: 'redundant' }, a.token);
  assert.equal(f.calls(), 2);
  await f.ok('POST', '/me/phone', { ...consent, code: 'b-own' }, b.token);
  for (const session of [a,b]) await f.ok('POST', '/me/profile', { ...consent, nickname: '昵称' }, session.token);
  assert.notEqual(a.user.id, b.user.id);
  assert.equal((await f.ok('GET', '/me', undefined, b.token)).user.phoneMasked, '000****9876');
});

function pngChunk(type, contents) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(contents.length);
  header.write(type, 4);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), contents])));
  return Buffer.concat([header, contents, checksum]);
}

test('头像选择持久化，拒收无效图像，去除附带文本且用户之间隔离', async t => {
  const f = fixture(t), a = await f.login('avatara'), b = await f.login('avatarb');
  const header = Buffer.from([0,0,0,1,0,0,0,1,8,2,0,0,0]);
  const bytes = Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', header),
    pngChunk('tEXt', Buffer.from('Comment\0unneeded-location')),
    pngChunk('IDAT', deflateSync(Buffer.from([0,200,150,15]))), pngChunk('IEND', Buffer.alloc(0))
  ]);
  const invalid = Buffer.from(bytes);
  invalid[22] = 34;
  assert.equal((await f.request('POST', '/me/avatar', { ...consent, imageBase64: invalid.toString('base64') }, a.token)).status, 400);
  const { user } = await f.ok('POST', '/me/avatar', { ...consent, imageBase64: bytes.toString('base64') }, a.token);
  assert.match(user.avatarDataUrl, /^data:image\/png;base64,/);
  assert.doesNotMatch(Buffer.from(user.avatarDataUrl.split(',')[1], 'base64').toString(), /unneeded|tEXt/);
  assert.equal((await f.ok('GET', '/me', undefined, b.token)).user.avatarDataUrl, '');
  f.restart();
  assert.equal((await f.ok('GET', '/me', undefined, a.token)).user.avatarDataUrl, user.avatarDataUrl);
});

test('活跃名单按账号去重，过期移除，后台乱序和撤销后不会显示旧页面', async t => {
  const f = fixture(t), a = await f.apply('active'), a2 = await f.login('active');
  await f.decision(a.user.id, 'approve', 1);
  const pulse = (token, body) => f.ok('POST', '/me/presence', body, token);
  const list = () => f.asAdmin('GET', '/admin/presence');
  await pulse(a.token, { foreground: true, tab: 'home', sequence: 1 });
  f.advance(1);
  await pulse(a2.token, { foreground: true, tab: 'quote', brand: '虚构品牌', model: 'q-a', sequence: 2 });
  await pulse(a2.token, { foreground: false, sequence: 1 });
  assert.equal((await list()).count, 1);
  assert.equal((await list()).users[0].model, '虚构型号');
  await f.ok('POST', '/auth/logout', {}, a.token);
  assert.equal((await list()).count, 1);
  await f.decision(a.user.id, 'revoke', 2, '权限到期');
  const revoked = (await list()).users[0];
  assert.equal(revoked.tab, 'approval');
  assert.equal(revoked.brand, '');
  assert.equal(revoked.model, '');
  assert.equal((await pulse(a2.token, { foreground: true, tab: 'quote', sequence: 3 })).status, 'revoked');
  assert.equal((await f.request('POST', '/me/presence', { foreground: true, tab: 'home', userId: 'legacy-customer' }, a2.token)).status, 400);
  f.advance(90);
  assert.equal((await list()).count, 0);
  assert.equal(f.inspect(db => db.prepare('SELECT reported_at FROM quote_activity').get().reported_at), null);
  await pulse(a2.token, { foreground: true, tab: 'profile', sequence: 4 });
  assert.equal((await list()).count, 1);
  await pulse(a2.token, { foreground: false, sequence: 5 });
  assert.equal((await list()).count, 0);
});

test('采销资料和活动设置保存持久化并使用独立版本', async t => {
  const f = fixture(t);
  const contacts = [{ id: 'fictional-contact', name: '虚构采销', brands: ['虚构品牌'], wechat: 'Fictional-Wechat' }];
  await f.asAdmin('PUT', '/admin/contacts', { contacts, version: 0 });
  const user = await f.login('contact');
  assert.deepEqual((await f.ok('GET', '/me', undefined, user.token)).contacts, contacts);
  assert.equal((await f.request('PUT', '/admin/contacts', { contacts: [], version: 0 }, undefined, verifiedAdmin)).body.error.code, 'VERSION_CONFLICT');
  const settings = { heartbeatSeconds: 20, presenceSeconds: 60 };
  await f.asAdmin('PATCH', '/admin/settings', { settings, version: 0 });
  f.restart();
  assert.equal((await f.ok('GET', '/me', undefined, user.token)).heartbeatSeconds, 20);
  assert.deepEqual((await f.asAdmin('GET', '/admin/settings')).settings, settings);
  assert.doesNotMatch(JSON.stringify(await f.asAdmin('GET', '/admin/audit')), /Fictional-Wechat/);
});

test('小程序内容仅由内容管理员维护，访客可读取启用轮播，旧库和重启保留现有数据', async t => {
  const f = fixture(t);
  const publicPath = '/home-content', adminPath = '/admin/home-content';
  const editor = { ...verifiedAdmin, permissions: ['content'] };
  const save = value => f.request('PUT', adminPath, value, undefined, editor);
  const initial = await f.ok('GET', publicPath);
  assert.equal(initial.version, 0);
  assert.deepEqual(initial.banners.map(b => b.id), ['brand', 'focus', 'guide', 'trade']);
  assert.deepEqual(await f.ok('GET', adminPath, undefined, undefined, editor), initial);
  const storedRow = () => f.inspect(db => db.prepare("SELECT data FROM quote_settings WHERE key='homeContent'").get());
  assert.equal(storedRow(), undefined);
  assert.equal((await f.request('GET', adminPath)).status, 401);
  for (const method of ['GET', 'PUT']) {
    const statsOnly = { ...verifiedAdmin, permissions: ['quotes', 'settings'] };
    assert.equal((await f.request(method, adminPath, initial, undefined, statsOnly)).status, 403);
  }
  const beforeBoard = await f.asAdmin('GET', '/admin/board');
  const updated = structuredClone(initial);
  updated.shippingAddress = { address: '测试收货点', name: '测试', phone: '+86 00000000000' };
  updated.customerService = { corpId: 'ww1234567890abcdef', url: 'https://work.weixin.qq.com/kfid/account-test?scene=home' };
  updated.banners.reverse();
  updated.banners[1].enabled = false;
  updated.banners[2].action = 'contacts';
  const parallel = await Promise.all([save(updated), save(updated)]);
  assert.deepEqual(parallel.map(v => v.status).sort(), [200,409]);
  const saved = parallel.find(v => v.status === 200).body;
  assert.deepEqual(saved, { ...updated, version: 1 });
  assert.equal((await save(saved)).body.version, 1);
  assert.deepEqual((await f.ok('GET', publicPath)), { ...saved, banners: saved.banners.filter(b => b.enabled) });
  assert.equal((await f.request('PUT', publicPath, saved)).status, 404);
  const log = (await f.asAdmin('GET', '/admin/audit')).events.filter(entry => entry.action === 'home-content.update');
  assert.equal(log.length, 1);
  assert.deepEqual(log[0].after.fields, ['shippingAddress', 'customerService', 'banners']);
  assert.equal(log[0].actorId, editor.userId);
  assert.ok(!JSON.stringify(log).includes('测试收货点') && !JSON.stringify(log).includes('account-test'));
  f.restart();
  assert.deepEqual(await f.ok('GET', adminPath, undefined, undefined, editor), saved);
  assert.deepEqual((await f.asAdmin('GET', '/admin/board')).quotes, beforeBoard.quotes);
});

test('小程序内容验证轮播、跳转、收货电话及企业微信公开链接，失败时不产生部分保存', async t => {
  const f = fixture(t);
  const editor = { ...verifiedAdmin, permissions: ['content'] };
  const base = await f.ok('GET', '/home-content');
  for (const bad of [
    c => { c.banners = []; },
    c => { c.banners.push(c.banners[0]); },
    c => { c.banners.forEach(b => { b.enabled = false; }); },
    c => { c.banners[0].image = '/admin/unknown.jpg'; },
    c => { c.banners[0].action = 'https://example.invalid'; },
    c => { c.banners[0].lines = ['']; },
    c => { c.banners[0].enabled = 'true'; },
    c => { c.banners[0].extra = 'test'; },
    c => { c.shippingAddress.phone = 'abcdefg'; },
    c => { c.customerService.corpId = 'invalid'; },
    c => { c.customerService.url = 'https://work.weixin.qq.com.evil.test/kfid/account'; },
    c => { c.customerService.url = 'https://work.weixin.qq.com/kfid/account?access_token=hidden'; },
    c => { c.customerService.secret = 'hidden'; },
    c => { c.version = -1; }
  ]) {
    const next = structuredClone(base); bad(next);
    const response = await f.request('PUT', '/admin/home-content', next, undefined, editor);
    assert.equal(response.body.error.code, 'INVALID_INPUT');
  }
  assert.deepEqual(await f.ok('GET', '/home-content'), base);
  assert.equal((await f.asAdmin('GET', '/admin/audit')).events.filter(row => row.action === 'home-content.update').length, 0);
});
