import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createQuoteService, initializeQuoteSchema } from '../quote-service.mjs';

const at = '2026-11-15T05:00:00.000Z';
const priceTime = '2026-11-14T06:00:00.000Z';
const appId = 'wx0000000000000003';
const admin = { userId: 'draft-admin', permissions: ['quotes', 'audit'] };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'quote-drafts-'));
  const dbPath = join(dir, 'draft.sqlite');
  const inspect = fn => {
    const db = new DatabaseSync(dbPath);
    try { return fn(db); } finally { db.close(); }
  };
  inspect(db => {
    initializeQuoteSchema(db);
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?)').run(admin.userId, admin.userId, '隔离管理员', null, '["admin"]', 'disabled', at);
    db.prepare('INSERT INTO wechat_identities VALUES(?,?,?,?)').run(appId, 'openid_draft_admin', admin.userId, at);
  });
  const options = { dbPath, clock: () => Date.parse(at), localTestOnly: true,
    wechatConfig: { appId, appSecret: 'isolated-only' }, wechatProvider: { exchange: async () => ({ openid: 'openid_draft_viewer' }) } };
  let service = createQuoteService(options);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  function seed(id, { brand = '虚构品牌', model = '示例型号', specification = '规格一', status = 'receiving', price = 12000 } = {}) {
    inspect(db => {
      db.prepare('INSERT INTO quote_catalog VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, brand, model, specification, '[]', price, status, 1, priceTime, priceTime);
      db.prepare('INSERT INTO quote_price_events(quote_id,price_cents,published_at,actor_id,source) VALUES(?,?,?,?,?)').run(id, price, priceTime, admin.userId, 'fixture');
    });
  }
  async function request(method, path, { body, adminUser = admin, key, token } = {}) {
    return service.dispatch({ method, path: '/api/v1' + path, adminUser, body, headers: {
      ...(key ? { 'idempotency-key': key } : {}), ...(token ? { authorization: 'Bearer ' + token } : {})
    } });
  }
  async function ok(...args) {
    const response = await request(...args);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  }
  return { inspect, seed, request, ok, restart() { service.close(); service = createQuoteService(options); } };
}

test('整型号移入草稿并重发，保留报价与调价历史，拒绝普通用户读取草稿，重复请求只生效一次', async t => {
  const f = fixture(t);
  f.seed('q-a');
  f.seed('q-b', { specification: '规格二', status: 'full', price: 15500 });
  f.seed('q-other', { model: '另一型号' });
  const move = (id, key) => f.ok('DELETE', `/admin/quotes/${id}/model`, { key });
  const publish = id => f.ok('POST', `/admin/drafts/${id}/publish`, { body: {} });
  const viewer = await f.ok('POST', '/auth/wechat', { body: { code: 'fixture-viewer' }, adminUser: null });
  f.inspect(db => db.prepare("INSERT INTO quote_applications VALUES(?,'approved','fixture',1,?)").run(viewer.user.id, at));
  const asViewer = { token: viewer.token, adminUser: null };
  const publicQuotes = async () => (await f.ok('GET', '/quote-board', asViewer)).quotes.map(row => row.id).sort();
  const original = (await f.ok('GET', '/admin/board')).quotes;
  assert.deepEqual(await publicQuotes(), ['q-a', 'q-b', 'q-other']);
  assert.equal((await f.request('GET', '/admin/drafts', asViewer)).status, 401);
  const limited = { adminUser: { ...admin, permissions: ['users'] } };
  assert.equal((await f.request('GET', '/admin/drafts', limited)).status, 403);
  const moved = await Promise.all([move('q-a', 'move-group-01'), move('q-b', 'move-group-02')]);
  for (const result of moved) assert.deepEqual(result, { archived: true, quoteIds: ['q-a', 'q-b'] });
  assert.deepEqual(await publicQuotes(), ['q-other']);
  assert.equal((await f.request('GET', '/quote-board/q-a/history', asViewer)).status, 404);
  const { drafts, count } = await f.ok('GET', '/admin/drafts');
  assert.equal(count, 1);
  assert.deepEqual(drafts[0].quotes, original.filter(row => row.model === '示例型号'));
  assert.equal(drafts[0].archivedAt, at);
  assert.equal((await f.request('POST', `/admin/drafts/${drafts[0].id}/publish`, limited)).status, 403);

  f.restart();
  assert.equal((await f.ok('GET', '/admin/drafts')).drafts[0].id, drafts[0].id);
  for (const result of await Promise.all([publish(drafts[0].id), publish(drafts[0].id)])) {
    assert.deepEqual(result, { published: true, quoteIds: ['q-a', 'q-b'] });
  }
  assert.equal((await f.ok('GET', '/admin/drafts')).count, 0);
  assert.deepEqual(await publicQuotes(), ['q-a', 'q-b', 'q-other']);
  assert.deepEqual((await f.ok('GET', '/admin/board')).quotes, original.map(row => row.model === '示例型号' ? { ...row, version: 2 } : row));
  assert.equal((await f.ok('GET', '/quote-board/q-a/history', asViewer)).points.length, 1);
  assert.equal(f.inspect(db => db.prepare('SELECT count(*) n FROM quote_price_events').get().n), 3);
  assert.equal(f.inspect(db => db.prepare('SELECT count(*) n FROM quote_audit').get().n), 4);
  await move('q-a', 'move-group-01');
  assert.deepEqual(await publicQuotes(), ['q-a', 'q-b', 'q-other']);
  await move('q-a', 'move-group-03');
  const next = (await f.ok('GET', '/admin/drafts')).drafts[0];
  assert.notEqual(next.id, drafts[0].id);
  await publish(drafts[0].id);
  assert.equal((await f.ok('GET', '/admin/drafts')).drafts[0].id, next.id);
  assert.deepEqual(await publicQuotes(), ['q-other']);
});

test('既有归档自动成为草稿，重发可并入不同规格但不会覆盖同规格的当前报价', async t => {
  const f = fixture(t);
  f.seed('q-a');
  f.seed('q-b', { specification: '规格二' });
  f.seed('q-live-duplicate', { specification: '规格一', price: 19000 });
  f.inspect(db => {
    db.exec('DROP TABLE quote_model_drafts');
    const legacy = db.prepare('INSERT INTO quote_archive VALUES(?,?)');
    legacy.run('q-a', 'q-a');
    legacy.run('q-b', 'q-a');
    db.prepare(`INSERT INTO quote_audit(quote_id,actor_id,created_at,before_json,after_json,changed_fields)
      VALUES(?,?,?,'{}','{}','["archived"]')`).run('q-a', admin.userId, at);
  });
  f.restart();
  const draft = (await f.ok('GET', '/admin/drafts')).drafts[0];
  assert.equal(draft.archivedAt, at);
  const route = `/admin/drafts/${draft.id}/publish`;
  const denied = await f.request('POST', route, { body: {} });
  assert.equal(denied.status, 409);
  assert.equal(denied.body.error.code, 'DRAFT_MODEL_ALREADY_ACTIVE');
  assert.equal((await f.ok('GET', '/admin/drafts')).count, 1);
  assert.equal((await f.ok('GET', '/admin/board')).quotes[0].priceCents, 19000);

  await f.ok('PATCH', '/admin/quotes/q-live-duplicate', {
    key: 'updated-current-01', body: { specification: '规格三', priceCents: 19000, status: 'receiving', version: 1 }
  });
  await f.ok('POST', route, { body: {} });
  assert.equal((await f.ok('GET', '/admin/drafts')).count, 0);
  assert.deepEqual((await f.ok('GET', '/admin/board')).quotes.map(row => [row.id, row.priceCents]).sort(),
    [['q-a', 12000], ['q-b', 12000], ['q-live-duplicate', 19000]]);
  assert.equal((await f.ok('GET', '/admin/drafts?offset=30')).drafts.length, 0);
  assert.equal((await f.request('GET', '/admin/drafts?offset=-1')).status, 400);
});
