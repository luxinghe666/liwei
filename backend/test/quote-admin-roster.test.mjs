import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { ADMIN_PERMISSIONS, OWNER_BOOTSTRAP_PERMISSIONS, createQuoteAdminAuth, hashAdminPassword } from '../quote-admin-auth.mjs';
import { createQuoteHttpServer } from '../quote-server.mjs';
import { createQuoteService, initializeQuoteSchema } from '../quote-service.mjs';

const origin = 'https://admin.example.test';
const wechatConfig = { appId: 'wx1111111111111111', appSecret: 'isolated-test-only' };
const ownerPassword = 'fixture-owner-roster-password';
const editorPassword = 'fixture-editor-roster-password';

function fixture(t, { fromVersion = '0.8.3', oldPermissions = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'quote-admin-roster-'));
  const dbPath = join(dir, 'longcheng.sqlite');
  let service, server;
  t.after(() => { service?.close(); rmSync(dir, { recursive: true, force: true }); });

  const db = new DatabaseSync(dbPath);
  try {
    initializeQuoteSchema(db);
    db.exec('ALTER TABLE quote_admin_accounts DROP COLUMN display_name');
    if (fromVersion === '0.8.3') db.exec('ALTER TABLE quote_admin_accounts DROP COLUMN enabled');
    const date = '2026-11-14T00:00:00.000Z';
    for (const [id, password] of [['owner', ownerPassword], ['editor', editorPassword]]) {
      db.prepare("INSERT INTO users VALUES(?,?,?,NULL,'[\"admin\"]','legacy-hash',?)").run(id, id, id, date);
      db.prepare('INSERT INTO wechat_identities VALUES(?,?,?,?)').run(wechatConfig.appId, 'openid_' + id, id, date);
      db.prepare(`INSERT INTO quote_admin_accounts
        (user_id,username,password_hash,permissions,revision,can_manage_accounts,legacy_role_required) VALUES(?,?,?,?,1,?,1)`)
        .run(id, id, hashAdminPassword(password), JSON.stringify(oldPermissions ? OWNER_BOOTSTRAP_PERMISSIONS : ADMIN_PERMISSIONS), Number(id === 'owner'));
    }
    db.prepare("INSERT INTO quote_settings VALUES ('admin-accounts-initialized','true')").run();
    db.prepare("INSERT INTO quote_applications VALUES ('editor','approved','',1,?)").run(date);
  } finally { db.close(); }

  function restart() {
    service?.close();
    service = createQuoteService({
      dbPath, localTestOnly: true, wechatConfig,
      wechatProvider: { exchange: async ({ code }) => ({ openid: 'openid_' + code }) }
    });
    const accountStore = service.openAdminAccounts([]);
    const adminAuth = createQuoteAdminAuth({ origin, accountStore, isVerifiedAdmin: service.isVerifiedAdmin });
    server = createQuoteHttpServer(service, { adminAuth });
  }

  function call(path, { method = 'GET', cookie, token, body, idempotencyKey } = {}) {
    const serialized = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = Object.assign(Readable.from(serialized), { url: '/api/v1' + path, method, socket: { remoteAddress: '127.0.0.1' }, headers: { origin } });
    if (serialized.length) req.headers['content-type'] = 'application/json';
    if (cookie) req.headers.cookie = cookie;
    if (token) req.headers.authorization = 'Bearer ' + token;
    if (idempotencyKey) req.headers['idempotency-key'] = idempotencyKey;
    // Exercise the production request handler without opening a local listener.
    return new Promise(resolve => {
      let status, headers;
      const res = {
        writeHead(code, values) { status = code; headers = values; this.headersSent = true; },
        end(payload) { resolve({ status, body: JSON.parse(payload), cookie: headers['set-cookie']?.split(';', 1)[0] }); }
      };
      server.emit('request', req, res);
    });
  }

  const login = (username, password) => call('/admin/login', { method: 'POST', body: { username, password } });
  async function signedIn(username, password) {
    const reply = await login(username, password);
    assert.equal(reply.status, 200);
    return reply.cookie;
  }
  restart();
  return { call, login, signedIn, restart };
}

test('负责人可管理旧网页管理员，停用和改权即时退出旧会话，客户权限独立', async t => {
  const f = fixture(t);
  const roster = '/admin/accounts';
  const editorPath = roster + '/editor';
  let owner = await f.signedIn('owner', ownerPassword);
  const editor = await f.signedIn('editor', editorPassword);
  const anotherSession = await f.signedIn('editor', editorPassword);
  const wx = await f.call('/auth/wechat', { method: 'POST', body: { code: 'editor' } });
  assert.equal(wx.status, 200);

  assert.equal((await f.call(roster)).status, 401);
  assert.equal((await f.call(roster, { token: wx.body.token })).status, 401);
  assert.equal((await f.call(roster, { cookie: editor })).status, 403);
  const all = await f.call(roster, { cookie: owner });
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.accounts, [
    { userId: 'owner', username: 'owner', displayName: '', permissions: ADMIN_PERMISSIONS, enabled: true, revision: 1, canManageAccounts: true },
    { userId: 'editor', username: 'editor', displayName: '', permissions: ADMIN_PERMISSIONS, enabled: true, revision: 1, canManageAccounts: false }
  ]);

  const minimal = { currentPassword: ownerPassword, revision: 1, permissions: ['settings'], enabled: true, permissionSchema: 2 };
  const patch = (path, body, cookie = owner) => f.call(path, { method: 'PATCH', cookie, body });
  assert.equal((await patch(editorPath, minimal, editor)).status, 403);
  assert.equal((await patch(roster + '/owner', { ...minimal, enabled: false })).body.error.code, 'ADMIN_OWNER_PROTECTED');
  assert.equal((await patch(editorPath, { ...minimal, currentPassword: 'incorrect' })).body.error.code, 'ADMIN_CURRENT_PASSWORD_INVALID');
  assert.equal((await patch(editorPath, { ...minimal, enabled: 0 })).status, 400);
  assert.equal((await patch(editorPath, { ...minimal, permissions: ['accounts'] })).status, 400);
  const noChange = await patch(editorPath, { ...minimal, permissions: [...ADMIN_PERMISSIONS].reverse() });
  assert.equal(noChange.body.account.revision, 1);
  assert.equal((await f.call('/admin/session', { cookie: editor })).status, 200);

  const concurrent = await Promise.all([patch(editorPath, minimal), patch(editorPath, minimal)]);
  assert.deepEqual(concurrent.map(reply => reply.status).sort(), [200, 409]);
  assert.equal(concurrent.find(reply => reply.status === 409).body.error.code, 'VERSION_CONFLICT');
  assert.equal(concurrent.find(reply => reply.status === 200).body.account.revision, 2);
  for (const cookie of [editor, anotherSession]) assert.equal((await f.call('/admin/session', { cookie })).status, 401);
  const scoped = await f.signedIn('editor', editorPassword);
  assert.equal((await f.call('/admin/settings', { cookie: scoped })).status, 200);
  assert.equal((await f.call('/admin/board', { cookie: scoped })).status, 403);

  const disabled = await patch(editorPath, { ...minimal, revision: 2, enabled: false });
  assert.equal(disabled.body.account.enabled, false);
  assert.equal((await f.call('/admin/session', { cookie: scoped })).status, 401);
  assert.equal((await f.login('editor', editorPassword)).status, 401);
  assert.equal((await f.call('/quote-board', { token: wx.body.token })).status, 200);

  f.restart();
  owner = await f.signedIn('owner', ownerPassword);
  assert.equal((await f.login('editor', editorPassword)).status, 401);
  assert.equal((await patch(editorPath, { ...minimal, revision: 3 })).body.account.enabled, true);
  assert.equal((await f.call('/admin/settings', { cookie: await f.signedIn('editor', editorPassword) })).status, 200);
  const audit = await f.call('/admin/audit', { cookie: owner });
  assert.equal(audit.status, 200);
  assert.equal(audit.body.events.length, 3);
  assert.ok(audit.body.events.every(event => event.action === 'admin.account.manage' && event.actorId === 'owner' && event.targetId === 'editor'));
  assert.doesNotMatch(JSON.stringify(audit.body), /passwordHash|scrypt:|fixture-owner-roster-password|fixture-editor-roster-password/);
});

test('旧账号补填姓名后历史日志按当前姓名显示，原账号权限和会话保留', async t => {
  const f = fixture(t, { fromVersion: '0.9.0' });
  const owner = await f.signedIn('owner', ownerPassword);
  const editor = await f.signedIn('editor', editorPassword);
  const audit = () => f.call('/admin/audit', { cookie: owner });
  const writeName = (userId, body, cookie = owner) => f.call('/admin/accounts/' + userId + '/name', {
    method: 'PATCH', cookie, body: { currentPassword: ownerPassword, previousDisplayName: '', ...body }
  });

  assert.equal((await f.call('/admin/quotes', { method: 'POST', cookie: owner, idempotencyKey: 'legacy-quote-model',
    body: { brand: '虚构品牌', model: '测试机型', priceCents: 123000, status: 'receiving' }
  })).status, 200);
  assert.equal((await f.call('/admin/contacts', { method: 'PUT', cookie: editor,
    body: { contacts: [{ id: 'fixture-contact', name: '测试采销', brands: ['虚构品牌'], wechat: 'fixture_contact' }], version: 0 }
  })).status, 200);
  const historical = (await audit()).body.events;
  assert.equal(historical.length, 2);
  assert.ok(historical.every(event => event.actorName === ''));

  assert.equal((await writeName('editor', { displayName: '袁编辑', currentPassword: editorPassword }, editor)).status, 403);
  const wrong = await writeName('editor', { displayName: '袁编辑', currentPassword: 'incorrect' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, 'ADMIN_CURRENT_PASSWORD_INVALID');
  for (const displayName of [undefined, '  ', '甲\u0000乙', '名'.repeat(33)]) {
    assert.equal((await writeName('editor', { displayName })).status, 400);
  }
  const editorName = await writeName('editor', { displayName: '  袁编辑  ' });
  assert.equal(editorName.status, 200);
  assert.deepEqual(editorName.body.account, {
    userId: 'editor', username: 'editor', displayName: '袁编辑', permissions: ADMIN_PERMISSIONS, enabled: true, revision: 1, canManageAccounts: false
  });
  const stale = await writeName('editor', { displayName: '错误覆盖' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'VERSION_CONFLICT');
  assert.equal((await writeName('owner', { displayName: '郭负责人' })).body.account.displayName, '郭负责人');
  for (const cookie of [owner, editor]) assert.equal((await f.call('/admin/session', { cookie })).status, 200);

  const events = (await audit()).body.events;
  assert.deepEqual(events.filter(event => event.action === 'admin.account.name').map(event => event.after.displayName).sort(), ['袁编辑', '郭负责人']);
  const names = { owner: '郭负责人', editor: '袁编辑' };
  for (const old of historical) {
    assert.deepEqual(events.find(event => event.id === old.id), { ...old, actorName: names[old.actorId] });
  }
  assert.doesNotMatch(JSON.stringify(events), /passwordHash|scrypt:|fixture-owner-roster-password|fixture-editor-roster-password/);

  f.restart();
  const restoredOwner = await f.signedIn('owner', ownerPassword);
  const restored = await f.call('/admin/accounts', { cookie: restoredOwner });
  assert.deepEqual(restored.body.accounts.map(account => account.displayName), ['郭负责人', '袁编辑']);
});

test('only the existing owner inherits content access, and older native editors preserve a delegated content grant', async t => {
  const f = fixture(t, { oldPermissions: true });
  const owner = await f.signedIn('owner', ownerPassword);
  const editor = await f.signedIn('editor', editorPassword);
  assert.equal((await f.call('/admin/home-content', { cookie: owner })).status, 200);
  assert.equal((await f.call('/admin/home-content', { cookie: editor })).status, 403);
  const update = values => f.call('/admin/accounts/editor', { cookie: owner, method: 'PATCH',
    body: { currentPassword: ownerPassword, enabled: true, ...values } });
  const grant = await update({ revision: 1, permissions: ['quotes', 'content'], permissionSchema: 2 });
  assert.equal(grant.status, 200);
  const legacy = await update({ revision: grant.body.account.revision, permissions: ['settings'] });
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.body.account.permissions, ['settings', 'content']);
  const revoked = await update({ revision: legacy.body.account.revision, permissions: ['settings'], permissionSchema: 2 });
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.body.account.permissions, ['settings']);
});
