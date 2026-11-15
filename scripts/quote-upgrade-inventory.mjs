#!/usr/bin/env node
// Read-only inventory. No row contents, account identifiers or credentials are emitted.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const quote = value => '"' + value.replaceAll('"', '""') + '"';
const encode = value => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? { sqliteInteger: item.toString() } : item);
export function legacyFingerprint(db, tableNames) {
  const result = {};
  for (const name of tableNames) {
    const statement = db.prepare(`SELECT * FROM ${quote(name)}`);
    statement.setReadBigInts(true);
    // Hash each row before sorting so no secret field is used as a report key.
    const rows = statement.all().map(row => createHash('sha256').update(encode(row)).digest('hex')).sort();
    result[name] = { rows: rows.length, sha256: createHash('sha256').update(rows.join('\n')).digest('hex') };
  }
  return result;
}

export function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
}
export function jsonRows(db, name) {
  if (!tableNames(db).includes(name)) return [];
  const columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all().map(row => row.name);
  if (!columns.includes('data')) return [];
  return db.prepare(`SELECT id,data FROM ${quote(name)}`).all().map(row => {
    try { return { rowId: row.id, value: JSON.parse(row.data) }; }
    catch { return { rowId: row.id, invalid: true }; }
  });
}

export function inventoryDatabase(db, classification = 'unknown') {
  if (!['unknown', 'isolated-test', 'production-backup'].includes(classification)) throw new Error('Invalid inventory classification');
  const tables = tableNames(db);
  const legacy = tables.filter(name => !name.startsWith('quote_'));
  const orders = jsonRows(db, 'orders');
  let unfinished = 0, completed = 0, indeterminate = 0;
  for (const row of orders) {
    const order = row.value;
    if (!order) { indeterminate++; continue; }
    if (['cancelled', 'canceled'].includes(order.status)) { completed++; continue; }
    if (!Number.isSafeInteger(order.qty) || !Number.isSafeInteger(order.totalCents)) { indeterminate++; continue; }
    const paid = order.paidAmountCents ?? (order.paidAt ? order.totalCents : 0);
    const received = tables.includes('serials') ? db.prepare('SELECT COUNT(*) AS n FROM serials WHERE order_id=? AND received_at IS NOT NULL').get(row.rowId).n : 0;
    if (paid >= order.totalCents && received >= order.qty) completed++;
    else unfinished++;
  }
  const legacyQueues = {};
  for (const name of ['erp_outbox', 'erp_purchase_sync_outbox']) {
    if (!tables.includes(name)) continue;
    const columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all().map(row => row.name);
    if (!columns.includes('status')) continue;
    legacyQueues[name] = Object.fromEntries(db.prepare(`SELECT status,COUNT(*) AS n FROM ${quote(name)} GROUP BY status`).all().map(row => [row.status, row.n]));
  }
  return {
    classification,
    realBusinessVerified: classification === 'production-backup',
    integrity: db.prepare('PRAGMA integrity_check').get().integrity_check,
    tables: legacyFingerprint(db, legacy),
    legacyOrders: { total: orders.length, unfinished, completed, indeterminate },
    legacyQueues,
    notice: classification === 'production-backup'
      ? 'Counts refer to the supplied production backup only; current online changes are not included.'
      : 'These counts do not establish the existence or absence of unfinished real production business.'
  };
}

export function inspectQuoteUpgrade(path, classification = 'unknown') {
  const source = realpathSync(resolve(path));
  if (!lstatSync(source).isFile()) throw new Error('Source must be an existing SQLite file');
  const db = new DatabaseSync(source, { readOnly: true });
  try { return inventoryDatabase(db, classification); }
  finally { db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args[0] || args.length > 2) throw new Error('Usage: node scripts/quote-upgrade-inventory.mjs DATABASE [unknown|isolated-test|production-backup]');
  console.log(JSON.stringify(inspectQuoteUpgrade(args[0], args[1]), null, 2));
}
