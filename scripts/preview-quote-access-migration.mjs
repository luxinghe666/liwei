#!/usr/bin/env node
// Reads a reviewed existing snapshot, then applies additive schema to a new private copy.
import { DatabaseSync, backup } from 'node:sqlite';
import { closeSync, chmodSync, existsSync, mkdirSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { initializeQuoteSchema } from '../backend/quote-service.mjs';
import { inventoryDatabase, legacyFingerprint, tableNames } from './quote-upgrade-inventory.mjs';

async function main() {
  const [mode, sourceArg, destinationArg, classification] = process.argv.slice(2);
  if (process.argv.length !== 6 || process.env.NODE_ENV === 'production' || mode !== '--preview' ||
      !['isolated-test', 'production-backup'].includes(classification)) {
    throw new Error('Usage: node scripts/preview-quote-access-migration.mjs --preview SOURCE_DB NEW_DB isolated-test|production-backup');
  }
  const sourcePath = realpathSync(sourceArg);
  const destinationPath = resolve(destinationArg);
  if (existsSync(destinationPath) || existsSync(destinationPath + '.preview.json')) throw new Error('Destination must be new');
  mkdirSync(dirname(destinationPath), { recursive: true, mode: 0o700 });
  if (join(realpathSync(dirname(destinationPath)), basename(destinationPath)) === sourcePath) throw new Error('Cannot migrate in place');

  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    const tables = tableNames(source);
    if (!['quote_catalog', 'quote_price_events', 'users', 'wechat_identities'].every(table => tables.includes(table))) throw new Error('Expected the current standalone quote database');
    closeSync(openSync(destinationPath, 'wx', 0o600));
    await backup(source, destinationPath);
    chmodSync(destinationPath, 0o600);
  } finally { source.close(); }
  const work = new DatabaseSync(destinationPath);
  let report;
  try {
    const before = inventoryDatabase(work, classification);
    if (before.integrity !== 'ok') throw new Error('Snapshot integrity check failed');
    const originalTables = tableNames(work);
    const fingerprints = legacyFingerprint(work, originalTables);
    work.exec('BEGIN IMMEDIATE');
    try {
      initializeQuoteSchema(work);
      if (!isDeepStrictEqual(legacyFingerprint(work, originalTables), fingerprints)) throw new Error('Existing rows changed during migration');
      if (work.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('Migration integrity check failed');
      work.exec('COMMIT');
    } catch (error) { work.exec('ROLLBACK'); throw error; }
    report = {
      previewOnly: true, classification, unchangedExistingTables: true,
      addedTables: tableNames(work).filter(name => !originalTables.includes(name)),
      quoteRows: fingerprints.quote_catalog.rows, priceHistoryRows: fingerprints.quote_price_events.rows,
      existingAccounts: fingerprints.users.rows, existingWechatBindings: fingerprints.wechat_identities.rows,
      legacyOperations: before.legacyOrders,
      disposition: '原账号与管理员绑定保留。无本系统审核记录的账号为未申请。历史交易与外部同步队列留档，报价进程不启动遗留任务。'
    };
  } finally { work.close(); }
  writeFileSync(destinationPath + '.preview.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
