import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previewQuoteMigration, planQuoteMigration } from '../../scripts/migrate-quote-board.mjs';
import { inspectQuoteUpgrade, legacyFingerprint, tableNames } from '../../scripts/quote-upgrade-inventory.mjs';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'longcheng-quote-migration-test-'));
  const source = join(dir, 'legacy.sqlite'), db = new DatabaseSync(source);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE products(id TEXT PRIMARY KEY,data TEXT);
    CREATE TABLE offers(id TEXT PRIMARY KEY,data TEXT);
    CREATE TABLE orders(id TEXT PRIMARY KEY,data TEXT);
    CREATE TABLE serials(serial TEXT PRIMARY KEY,order_id TEXT,received_at TEXT);
    CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT,display_name TEXT,merchant_id TEXT,roles TEXT,password_hash TEXT,created_at TEXT);
    CREATE TABLE standalone_document_files(id TEXT PRIMARY KEY,content BLOB);
    CREATE TABLE erp_outbox(id TEXT PRIMARY KEY,status TEXT,payload TEXT);
  `);
  const put = (table, value) => db.prepare(`INSERT INTO ${table} VALUES (?,?)`).run(value.id, JSON.stringify(value));
  put('products', { id: 'p-fixture', brand: '虚构测试品牌', name: '测试型号', variant: '测试规格', condition: 'unactivated' });
  put('offers', { id: 'of-fixture', productId: 'p-fixture', priceCents: 123456, targetQty: 10, status: 'open', createdAt: '2020-01-01T00:00:00.000Z' });
  put('orders', { id: 'order-fixture', offerId: 'of-fixture', qty: 1, totalCents: 123456, paidAmountCents: 10000 });
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?)').run('u-test', 'fictional-user', '虚构测试', null, '["admin"]', 'DO-NOT-PRINT-TEST-PASSWORD', '2020-01-01');
  db.prepare('INSERT INTO standalone_document_files VALUES(?,?)').run('file-test', Buffer.from('%PDF-TEST-ONLY'));
  db.prepare('INSERT INTO erp_outbox VALUES(?,?,?)').run('outbox-test', 'retry', '{"testOnly":true}');
  return { dir, source, db, put };
}

test('preview copies WAL, accounts, orders and BLOB files; imports no invented dates or history', async () => {
  const f = fixture(), destination = join(f.dir, 'preview.sqlite');
  const before = legacyFingerprint(f.db, tableNames(f.db));
  const report = await previewQuoteMigration({ source: f.source, destination, preview: true, classification: 'isolated-test' });
  assert.equal(report.legacyTablesUnchanged, true);
  assert.equal(report.sourceInventory.legacyOrders.unfinished, 1);
  assert.equal(report.sourceInventory.realBusinessVerified, false);
  assert.equal(report.sourceInventory.legacyQueues.erp_outbox.retry, 1);
  assert.equal(report.importedQuotes.length, 1);
  assert.equal(report.historicalPricesImported, 0);
  assert.deepEqual(legacyFingerprint(f.db, tableNames(f.db)), before);
  assert.equal(tableNames(f.db).includes('quote_catalog'), false);
  const copy = new DatabaseSync(destination, { readOnly: true });
  assert.deepEqual(legacyFingerprint(copy, Object.keys(before)), before);
  const quote = copy.prepare('SELECT * FROM quote_catalog').get();
  assert.equal(quote.price_cents, 123456);
  assert.equal(quote.updated_at, ''); assert.equal(quote.price_changed_at, '');
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM quote_price_events').get().n, 0);
  assert.equal(Buffer.from(copy.prepare('SELECT content FROM standalone_document_files').get().content).toString(), '%PDF-TEST-ONLY');
  assert.ok(!JSON.stringify(report).includes('DO-NOT-PRINT-TEST-PASSWORD'));
  assert.ok(existsSync(destination + '.preview.json'));
  copy.close(); f.db.close();
});

test('ambiguous offers and duplicate specification identities are never arbitrarily merged', () => {
  const f = fixture();
  f.put('offers', { id: 'of-duplicate', productId: 'p-fixture', priceCents: 99999, targetQty: 10, status: 'open' });
  let plan = planQuoteMigration(f.db);
  assert.equal(plan.imported.length, 0);
  assert.equal(plan.skipped.filter(row => row.code === 'AMBIGUOUS_SPECIFICATION_OR_MULTIPLE_OFFERS').length, 2);
  f.db.prepare('DELETE FROM offers WHERE id=?').run('of-duplicate');
  f.put('products', { id: 'p-duplicate', brand: '虚构测试品牌', name: '测试型号', variant: '测试规格', condition: 'unactivated' });
  f.put('offers', { id: 'of-duplicate', productId: 'p-duplicate', priceCents: 99999, targetQty: 10, status: 'open' });
  plan = planQuoteMigration(f.db);
  assert.equal(plan.imported.length, 0);
  assert.equal(plan.skipped.filter(row => row.code === 'AMBIGUOUS_SPECIFICATION_OR_MULTIPLE_OFFERS').length, 2);
  f.db.close();
});

test('missing brand, paused and quantity-derived states require explicit mappings', () => {
  const f = fixture();
  const product = JSON.parse(f.db.prepare('SELECT data FROM products').get().data); delete product.brand;
  f.db.prepare('UPDATE products SET data=?').run(JSON.stringify(product));
  assert.equal(planQuoteMigration(f.db).skipped[0].code, 'BRAND_REQUIRES_CONFIRMED_MAPPING');
  const options = { brandMap: { 'p-fixture': '虚构测试品牌' } };
  assert.equal(planQuoteMigration(f.db, options).imported[0].status, 'receiving');
  const offer = JSON.parse(f.db.prepare('SELECT data FROM offers').get().data); offer.status = 'closed';
  f.db.prepare('UPDATE offers SET data=?').run(JSON.stringify(offer));
  assert.equal(planQuoteMigration(f.db, options).skipped[0].code, 'LEGACY_PAUSED_STATUS_REQUIRES_REVIEW');
  assert.equal(planQuoteMigration(f.db, { ...options, statusMap: { 'of-fixture': 'full' } }).imported[0].status, 'full');
  offer.status = 'open'; offer.targetQty = 1;
  f.db.prepare('UPDATE offers SET data=?').run(JSON.stringify(offer));
  assert.equal(planQuoteMigration(f.db, options).skipped[0].code, 'LEGACY_QUANTITY_DERIVED_STATE_REQUIRES_REVIEW');
  f.db.close();
});

test('repeated preview, in-place target and missing preview flag cannot overwrite data', async () => {
  const f = fixture(), destination = join(f.dir, 'preview.sqlite');
  await assert.rejects(previewQuoteMigration({ source: f.source, destination }), /explicit preview/);
  await assert.rejects(previewQuoteMigration({ source: f.source, destination: f.source, preview: true }), /already exists/);
  const report = await previewQuoteMigration({ source: f.source, destination, preview: true });
  const bytes = readFileSync(destination);
  await assert.rejects(previewQuoteMigration({ source: f.source, destination, preview: true }), /already exists/);
  assert.deepEqual(readFileSync(destination), bytes);
  const second = await previewQuoteMigration({ source: f.source, destination: join(f.dir, 'second.sqlite'), preview: true });
  assert.equal(second.importedQuotes[0].quoteId, report.importedQuotes[0].quoteId);
  f.db.close();
});

test('external files are copied byte-for-byte, source inventory reveals no credential fields', async () => {
  const f = fixture(), filesSource = join(f.dir, 'files'), filesDestination = join(f.dir, 'archive');
  mkdirSync(filesSource); writeFileSync(join(filesSource, 'fictional-contract.pdf'), '%PDF-ISOLATED-FIXTURE');
  const report = await previewQuoteMigration({ source: f.source, destination: join(f.dir, 'preview.sqlite'), preview: true, filesSource, filesDestination });
  assert.equal(report.files.manifest.length, 1);
  assert.deepEqual(readFileSync(join(filesSource, 'fictional-contract.pdf')), readFileSync(join(filesDestination, 'fictional-contract.pdf')));
  const inventory = inspectQuoteUpgrade(f.source, 'isolated-test');
  assert.equal(inventory.tables.users.rows, 1);
  assert.equal(inventory.legacyOrders.unfinished, 1);
  assert.equal(JSON.stringify(inventory).includes('fictional-user'), false);
  f.db.close();
});
