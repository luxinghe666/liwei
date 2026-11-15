import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createQuoteAdminAuth, hashAdminPassword } from '../quote-admin-auth.mjs';
import { createQuoteHttpServer } from '../quote-server.mjs';
import { createQuoteService, initializeQuoteSchema } from '../quote-service.mjs';

const origin = 'https://admin.example.test';
const wechatConfig = { appId: 'wx1111111111111111', appSecret: 'isolated-test-only' };
const ownerPassword = 'fixture-owner-original-password';
const limitedPassword = 'fixture-limited-admin-password';
const updatedPassword = 'fixture-owner-updated-password';
const newAdminPassword = 'fixture-new-admin-password-only';
const fullScopes = ['quotes', 'users', 'presence', 'settings', 'audit'];
const storedLegacyAccounts = () => [
  { userId: 'owner', username: 'quote-owner', permissions: fullScopes, passwordHash: hashAdminPassword(ownerPassword) },
  { userId: 'editor', username: 'legacy-editor', permissions: ['quotes'], passwordHash: hashAdminPassword(limitedPassword) }
];

async function fixture(t, initialAccounts = storedLegacyAccounts()) {
  const dir = mkdtempSync(join(tmpdir(), 'quote-admin-accounts-'));
  const dbPath = join(dir, 'longcheng.sqlite');
  let service;
  let server;
  let base;

  async function stop() {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    service?.close();
    server = service = undefined;
  }

  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });

  function withDb(callback) {
    const db = new DatabaseSync(dbPath);
    try { return callback(db); } finally { db.close(); }
  }

  withDb(db => {
    initializeQuoteSchema(db);
    const createdAt = '2026-11-14T00:00:00.000Z';
    const user = db.prepare('INSERT INTO users VALUES(?,?,?,NULL,?,?,?)');
    const bind = db.prepare('INSERT INTO wechat_identities VALUES(?,?,?,?)');
    user.run('owner', 'old-owner', '报价后台负责人', '["admin"]', 'legacy-hash', createdAt);
    user.run('editor', 'old-editor', '报价编辑', '["admin"]', 'legacy-hash', createdAt);
    user.run('other-app', 'other-app', '其他小程序用户', '["viewer"]', 'disabled', createdAt);
    user.run('unbound', 'unbound', '尚未登录微信的用户', '["viewer"]', 'disabled', createdAt);
    bind.run(wechatConfig.appId, 'openid_owner', 'owner', createdAt);
    bind.run(wechatConfig.appId, 'openid_editor', 'editor', createdAt);
    bind.run('wx2222222222222222', 'openid_foreign', 'other-app', createdAt);
  });

  async function start() {
    service = createQuoteService({
      dbPath, localTestOnly: true, wechatConfig,
      wechatProvider: { exchange: async ({ code }) => ({ openid: 'openid_' + code }) }
    });
    const accountStore = service.openAdminAccounts(initialAccounts);
    const adminAuth = createQuoteAdminAuth({ origin, accountStore, isVerifiedAdmin: service.isVerifiedAdmin });
    server = createQuoteHttpServer(service, { adminAuth });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  }

  async function call(path, { method = 'GET', body, cookie, source = origin, token } = {}) {
    const headers = { origin: source };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    if (token) headers.authorization = 'Bearer ' + token;
    const response = await fetch(base + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
  }

  const login = (username, password) => call('/admin/login', { method: 'POST', body: { username, password } });
  async function signedIn(username, password) {
    const response = await login(username, password);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.cookie.split(';', 1)[0];
  }

  await start();
  return {
    call, login, signedIn, withDb,
    async restart() { await stop(); await start(); },
    async wechatLogin(code) {
      const response = await call('/auth/wechat', { method: 'POST', body: { code } });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    }
  };
}

test('修改本人账号密码需验证原密码，使旧会话失效并在重启后保留新凭据', async t => {
  const f = await fixture(t);
  const owner = await f.signedIn('quote-owner', ownerPassword);
  const anotherOwnerSession = await f.signedIn('quote-owner', ownerPassword);
  const editor = await f.signedIn('legacy-editor', limitedPassword);
  const route = '/admin/account';
  const update = { currentPassword: ownerPassword, username: 'renamed-owner', newPassword: updatedPassword };

  assert.equal((await f.call(route, { method: 'PATCH', body: update })).status, 401);
  const current = await f.call(route, { cookie: owner });
  assert.equal(current.status, 200);
  assert.equal(current.body.canManageAccounts, true);
  assert.equal(current.body.account.username, 'quote-owner');
  assert.equal(current.body.account.passwordHash, undefined);
  assert.equal((await f.call(route, { cookie: editor })).body.canManageAccounts, false);
  assert.equal((await f.call('/admin/settings', { cookie: editor })).status, 403);
  assert.equal((await f.call(route, { method: 'PATCH', cookie: owner, source: 'https://other.example.test', body: update })).status, 403);
  const wrong = await f.call(route, { method: 'PATCH', cookie: owner, body: { ...update, currentPassword: 'incorrect' } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, 'ADMIN_CURRENT_PASSWORD_INVALID');
  assert.equal((await f.call(route, { cookie: owner })).status, 200);
  assert.equal((await f.call(route, { method: 'PATCH', cookie: owner, body: { ...update, newPassword: ownerPassword } })).status, 400);
  assert.equal((await f.call(route, { method: 'PATCH', cookie: owner, body: { ...update, username: 'legacy-editor' } })).status, 409);

  const changed = await f.call(route, { method: 'PATCH', cookie: owner, body: update });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.match(changed.cookie, /Max-Age=0/);
  for (const cookie of [owner, anotherOwnerSession]) {
    assert.equal((await f.call('/admin/session', { cookie })).status, 401);
  }
  assert.equal((await f.call('/admin/session', { cookie: editor })).status, 200);
  assert.equal((await f.login('quote-owner', ownerPassword)).status, 401);
  assert.equal((await f.login('renamed-owner', ownerPassword)).status, 401);
  const renamed = await f.signedIn('renamed-owner', updatedPassword);
  const audit = await f.call('/admin/audit', { cookie: renamed });
  assert.equal(audit.status, 200);
  assert.deepEqual(audit.body.events.map(event => event.action), ['admin.account.update']);
  const auditText = JSON.stringify(audit.body);
  assert.ok(!auditText.includes(ownerPassword) && !auditText.includes(updatedPassword));
  assert.doesNotMatch(auditText, /passwordHash|scrypt:/);
  assert.equal(f.withDb(db => db.prepare('SELECT password_hash FROM users WHERE id=?').get('owner').password_hash), 'legacy-hash');

  await f.restart();
  assert.equal((await f.login('quote-owner', ownerPassword)).status, 401);
  assert.equal((await f.call(route, { cookie: await f.signedIn('renamed-owner', updatedPassword) })).body.canManageAccounts, true);

  const originalEditor = await f.signedIn('legacy-editor', limitedPassword);
  const renameEditor = await f.call(route, { method: 'PATCH', cookie: originalEditor, body: { currentPassword: limitedPassword, username: 'renamed-editor' } });
  assert.equal(renameEditor.status, 200);
  const renamedEditor = await f.signedIn('renamed-editor', limitedPassword);
  const rotateEditor = await f.call(route, { method: 'PATCH', cookie: renamedEditor, body: { currentPassword: limitedPassword, newPassword: updatedPassword } });
  assert.equal(rotateEditor.status, 200);
  assert.equal((await f.login('renamed-editor', limitedPassword)).status, 401);
  const rotatedEditor = await f.signedIn('renamed-editor', updatedPassword);
  assert.equal((await f.call(route, { cookie: rotatedEditor })).body.canManageAccounts, false);
});

test('只有负责人能为本小程序身份创建管理员，网页权限受限且重启后仍可用', async t => {
  const f = await fixture(t);
  const wechat = await f.wechatLogin('new_admin');
  const other = await f.wechatLogin('collision_candidate');
  const owner = await f.signedIn('quote-owner', ownerPassword);
  const editor = await f.signedIn('legacy-editor', limitedPassword);
  const route = '/admin/accounts';
  const create = { currentPassword: ownerPassword, userId: wechat.user.id, username: 'new-quote-admin', displayName: '  虚构管理员  ', password: newAdminPassword, permissions: ['quotes'] };
  const send = (cookie, body = create) => f.call(route, { method: 'POST', cookie, body });

  assert.equal((await f.call(route, { method: 'POST', token: wechat.token, body: create })).status, 401);
  assert.equal((await send(editor, { ...create, currentPassword: limitedPassword })).status, 403);
  assert.equal((await send(owner, { ...create, currentPassword: 'incorrect' })).status, 403);
  assert.equal((await send(owner, { ...create, permissions: ['accounts'] })).status, 400);
  assert.equal((await send(owner, { ...create, permissions: [] })).status, 400);
  for (const displayName of [undefined, '  ', '甲\u0000乙', '名'.repeat(33)]) {
    assert.equal((await send(owner, { ...create, displayName })).status, 400);
  }
  for (const userId of ['other-app', 'unbound']) {
    assert.equal((await send(owner, { ...create, userId })).status, 404);
  }

  const concurrent = await Promise.all([
    send(owner),
    send(owner, { ...create, username: 'concurrent-alias' })
  ]);
  assert.deepEqual(concurrent.map(reply => reply.status).sort(), [201, 409]);
  assert.equal(concurrent.find(reply => reply.status === 201).body.account.displayName, '虚构管理员');
  const loginName = concurrent[0].status === 201 ? create.username : 'concurrent-alias';
  assert.equal((await send(owner, { ...create, username: 'duplicate-id' })).status, 409);
  assert.equal((await send(owner, { ...create, userId: other.user.id, username: loginName })).status, 409);

  const created = await f.signedIn(loginName, newAdminPassword);
  const account = await f.call('/admin/account', { cookie: created });
  assert.equal(account.body.canManageAccounts, false);
  assert.equal(account.body.account.userId, wechat.user.id);
  assert.deepEqual(account.body.account.permissions, ['quotes']);
  assert.equal((await f.call('/admin/board', { cookie: created })).status, 200);
  for (const path of ['/admin/users', '/admin/settings']) {
    assert.equal((await f.call(path, { cookie: created })).status, 403);
  }
  assert.equal((await send(created, { ...create, currentPassword: newAdminPassword, userId: other.user.id, username: 'unauthorized' })).status, 403);
  assert.equal((await f.call('/quote-board', { token: wechat.token })).status, 403);
  assert.equal(f.withDb(db => db.prepare('SELECT roles FROM users WHERE id=?').get(wechat.user.id).roles), '["viewer"]');

  const audit = await f.call('/admin/audit', { cookie: owner });
  assert.equal(audit.status, 200);
  assert.deepEqual(audit.body.events.map(event => [event.action, event.targetId]), [['admin.account.create', wechat.user.id]]);
  const auditText = JSON.stringify(audit.body);
  assert.ok(!auditText.includes(newAdminPassword));
  assert.doesNotMatch(auditText, /passwordHash|scrypt:/);
  await f.restart();
  const restored = await f.signedIn(loginName, newAdminPassword);
  assert.deepEqual((await f.call('/admin/account', { cookie: restored })).body.account.permissions, ['quotes']);
  const restoredOwner = await f.signedIn('quote-owner', ownerPassword);
  const roster = await f.call(route, { cookie: restoredOwner });
  assert.equal(roster.body.accounts.find(item => item.userId === wechat.user.id).displayName, '虚构管理员');
  f.withDb(db => {
    db.prepare('DELETE FROM quote_sessions WHERE app_id=? AND user_id=?').run(wechatConfig.appId, wechat.user.id);
    db.prepare('DELETE FROM wechat_identities WHERE app_id=? AND user_id=?').run(wechatConfig.appId, wechat.user.id);
  });
  assert.equal((await f.call('/admin/session', { cookie: restored })).status, 401);
  assert.equal((await f.login(loginName, newAdminPassword)).status, 401);
});

test('多个原全权限账号不能在迁移时被擅自授予新增管理员权限', async t => {
  const initialAccounts = storedLegacyAccounts();
  initialAccounts[1].permissions = fullScopes;
  const f = await fixture(t, initialAccounts);
  const customer = await f.wechatLogin('customer');

  for (const [username, password] of [['quote-owner', ownerPassword], ['legacy-editor', limitedPassword]]) {
    const cookie = await f.signedIn(username, password);
    assert.equal((await f.call('/admin/account', { cookie })).body.canManageAccounts, false);
    const reply = await f.call('/admin/accounts', { method: 'POST', cookie, body: {
      currentPassword: password, userId: customer.user.id, username: 'new-admin', displayName: '虚构管理员', password: newAdminPassword, permissions: ['quotes']
    } });
    assert.equal(reply.status, 403);
  }
});
