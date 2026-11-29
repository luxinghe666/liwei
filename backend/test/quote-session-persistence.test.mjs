import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createQuoteAdminAuth, hashAdminPassword } from '../quote-admin-auth.mjs';
import { createQuoteService, initializeQuoteSchema } from '../quote-service.mjs';

const day = 24 * 3600000;
const config = { appId: 'wx1111111111111111', appSecret: 'isolated-only-secret' };
const password = 'isolated-session-password';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'quote-session-persistence-'));
  const dbPath = join(dir, 'isolated.sqlite');
  let at = Date.parse('2026-11-22T00:00:00Z');
  const services = [];
  const inspect = callback => {
    const db = new DatabaseSync(dbPath);
    try { return callback(db); } finally { db.close(); }
  };
  inspect(db => {
    initializeQuoteSchema(db);
    db.prepare('INSERT INTO users VALUES(?,?,?,NULL,?,?,?)')
      .run('admin', 'admin', '管理员', '["admin"]', 'disabled', new Date(at).toISOString());
    db.prepare('INSERT INTO wechat_identities VALUES(?,?,?,?)')
      .run(config.appId, 'openid_admin', 'admin', new Date(at).toISOString());
  });
  const initial = [{ username: 'session-owner', userId: 'admin', permissions: ['quotes'], passwordHash: hashAdminPassword(password) }];
  function open() {
    const service = createQuoteService({ dbPath, clock: () => at, localTestOnly: true, wechatConfig: config,
      wechatProvider: { exchange: async ({ code }) => ({ openid: 'openid_' + code }) } });
    services.push(service);
    const accountStore = service.openAdminAccounts(initial);
    const auth = createQuoteAdminAuth({ origin: 'https://admin.example.test', accountStore,
      clock: () => at, isVerifiedAdmin: service.isVerifiedAdmin });
    return { service, auth, accountStore };
  }
  t.after(() => {
    for (const service of services) service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { open, inspect, advance: days => { at += days * day; } };
}

test('durable admin sessions are shared across instances, roll forward and honor logout and credential changes', async t => {
  const f = fixture(t);
  const first = f.open();
  const login = await first.auth.login({ username: 'session-owner', password }, '127.0.0.1', {});
  assert.equal(login.status, 200);
  assert.match(login.cookie, /Max-Age=604800;/);
  const headers = { cookie: login.cookie.split(';', 1)[0] };
  const token = headers.cookie.split('=')[1];
  const stored = f.inspect(db => db.prepare('SELECT * FROM quote_admin_sessions').get());
  assert.equal(stored.token_hash.length, 64);
  assert.notEqual(stored.token_hash, token);

  const second = f.open();
  assert.equal(second.auth.identity(headers).userId, 'admin');
  const beforeRenewal = stored.expires_at;
  second.auth.renew(headers);
  assert.equal(f.inspect(db => db.prepare('SELECT expires_at FROM quote_admin_sessions').get()).expires_at, beforeRenewal);
  f.advance(4);
  assert.match(second.auth.renew(headers), /Max-Age=604800;/);
  f.advance(5);
  assert.equal(first.auth.identity(headers).userId, 'admin');

  const newPassword = 'isolated-updated-session-password';
  const changed = await first.auth.updateAccount(headers, { currentPassword: password, newPassword }, '127.0.0.1');
  assert.match(changed.cookie, /Max-Age=0;/);
  assert.equal(second.auth.identity(headers), null);
  assert.equal(second.auth.renew(headers), null);
  const third = f.open();
  assert.equal(third.auth.identity(headers), null);

  const newLogin = await third.auth.login({ username: 'session-owner', password: newPassword }, '127.0.0.1', {});
  const newHeaders = { cookie: newLogin.cookie.split(';', 1)[0] };
  assert.equal(second.auth.identity(newHeaders).userId, 'admin');
  second.auth.logout(newHeaders);
  assert.equal(third.auth.renew(newHeaders), null);
  assert.equal(first.auth.identity(newHeaders), null);
  const removedHash = f.inspect(db => db.prepare('SELECT token_hash FROM quote_admin_sessions').get()?.token_hash);
  assert.equal(second.accountStore.sessions.extend(stored.token_hash, Date.now() + day, 0), null);
  assert.equal(removedHash, undefined);

  const finalLogin = await first.auth.login({ username: 'session-owner', password: newPassword }, '127.0.0.1', {});
  f.advance(8);
  const expired = { cookie: finalLogin.cookie.split(';', 1)[0] };
  assert.equal(second.auth.renew(expired), null);
  assert.equal(third.auth.identity(expired), null);
});

test('disabled admins cannot renew persistent sessions or regain them by being enabled again', async t => {
  const f = fixture(t);
  const first = f.open();
  const response = await first.auth.login({ username: 'session-owner', password }, '127.0.0.1', {});
  const headers = { cookie: response.cookie.split(';', 1)[0] };
  f.inspect(db => db.prepare('UPDATE quote_admin_accounts SET enabled=0,revision=revision+1 WHERE user_id=?').run('admin'));
  const second = f.open();
  assert.equal(second.auth.renew(headers), null);
  f.inspect(db => db.prepare('UPDATE quote_admin_accounts SET enabled=1,revision=revision+1 WHERE user_id=?').run('admin'));
  assert.equal(first.auth.identity(headers), null);
  assert.equal((await second.auth.login({ username: 'session-owner', password }, '127.0.0.1', {})).status, 200);
});

test('mini sessions renew without losing the stable account or granting approval, and cannot revive after logout or expiry', async t => {
  const f = fixture(t);
  const first = f.open();
  const request = (service, method, path, token, body = {}) => service.dispatch({ method,
    path: '/api/v1' + path, body, headers: token ? { authorization: 'Bearer ' + token } : {} });
  const login = await request(first.service, 'POST', '/auth/wechat', null, { code: 'customer' });
  assert.equal(login.status, 200);
  const session = login.body;
  const initialExpiry = Date.parse(session.expiresAt);
  assert.equal(initialExpiry - Date.parse('2026-11-22T00:00:00Z'), 30 * day);
  f.advance(16);
  const second = f.open();
  const refreshed = await request(second.service, 'POST', '/auth/session', session.token);
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.body.user, session.user);
  assert.equal(Date.parse(refreshed.body.expiresAt), initialExpiry + 16 * day);
  const denied = await request(second.service, 'GET', '/quote-board', session.token);
  assert.equal(denied.status, 403);
  const again = await request(first.service, 'POST', '/auth/session', session.token);
  assert.equal(again.body.expiresAt, refreshed.body.expiresAt);
  assert.equal((await request(first.service, 'POST', '/auth/logout', session.token)).status, 200);
  assert.equal((await request(second.service, 'POST', '/auth/session', session.token)).status, 401);
  const next = await request(first.service, 'POST', '/auth/wechat', null, { code: 'customer' });
  assert.deepEqual(next.body.user, session.user);
  f.advance(31);
  assert.equal((await request(second.service, 'POST', '/auth/session', next.body.token)).status, 401);
});
