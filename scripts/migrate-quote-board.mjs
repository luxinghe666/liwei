#!/usr/bin/env node
// Preview-only additive migration. Never mutates the source database or files.
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, openSync, existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, writeFileSync, chmodSync, readdirSync, copyFileSync, constants } from 'node:fs';
import { resolve, dirname, basename, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inventoryDatabase, legacyFingerprint, tableNames, jsonRows } from './quote-upgrade-inventory.mjs';
import { initializeQuoteSchema } from '../backend/quote-service.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const text = value => typeof value === 'string' && value.trim() && value.length <= 300 && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : null;
const stableId = oldId => 'legacy_' + sha('offers:' + oldId).slice(0, 40);
const conditionsFor = product => Array.isArray(product.conditions) && product.conditions.every(value => text(value))
  ? product.conditions.map(value => value.trim())
  : ({ unactivated: ['未激活'], activated_unused: ['激活未使用'] })[product.condition] || null;

export function planQuoteMigration(db, { brandMap = {}, statusMap = {} } = {}) {
  const products = new Map(jsonRows(db, 'products').filter(row => row.value && row.value.id === row.rowId).map(row => [row.rowId, row.value]));
  const offers = jsonRows(db, 'offers'), orders = jsonRows(db, 'orders').filter(row => row.value).map(row => row.value);
  const report = { imported: [], skipped: [], warnings: [], noHistoricalPriceImport: true };
  const candidates = [];
  for (const row of offers) {
    const skip = code => report.skipped.push({ offerId: row.rowId, code });
    const offer = row.value;
    if (!offer || offer.id !== row.rowId || !text(offer.productId)) { skip('INVALID_OFFER_IDENTITY'); continue; }
    const product = products.get(offer.productId);
    if (!product) { skip('PRODUCT_NOT_FOUND'); continue; }
    const brand = text(brandMap[product.id] || product.brand);
    const model = text(product.name), specification = text(product.variant), conditions = conditionsFor(product);
    if (!brand) { skip('BRAND_REQUIRES_CONFIRMED_MAPPING'); continue; }
    if (!model || !specification || !conditions) { skip('SPECIFICATION_OR_CONDITIONS_UNCLEAR'); continue; }
    if (!Number.isSafeInteger(offer.priceCents) || offer.priceCents <= 0 || offer.priceCents > 100000000) { skip('INVALID_PRICE_CENTS'); continue; }
    let status = statusMap[offer.id];
    if (status !== undefined && !['receiving', 'full'].includes(status)) { skip('INVALID_STATUS_MAPPING'); continue; }
    if (status === undefined) {
      if (offer.status !== 'open') { skip('LEGACY_PAUSED_STATUS_REQUIRES_REVIEW'); continue; }
      const committed = orders.flatMap(order => order.lines?.length ? order.lines : [order]).filter(line => line.offerId === offer.id).reduce((sum, line) => sum + (Number.isSafeInteger(line.qty) ? line.qty : 0), 0);
      if (Number.isSafeInteger(offer.targetQty) && committed >= offer.targetQty) { skip('LEGACY_QUANTITY_DERIVED_STATE_REQUIRES_REVIEW'); continue; }
      status = 'receiving';
    }
    const candidate = { id: stableId(offer.id), sourceOfferId: offer.id, sourceProductId: product.id, brand, model, specification, conditions, priceCents: offer.priceCents, status };
    candidate.identity = JSON.stringify([brand, model, specification, [...conditions].sort()]);
    candidates.push(candidate);
  }
  const productCounts = new Map(), identityCounts = new Map();
  // All source offers count, including invalid/closed rows; selecting a convenient
  // row out of an ambiguous source would silently invent a unique active quote.
  for (const row of offers) if (row.value?.productId) productCounts.set(row.value.productId, (productCounts.get(row.value.productId) || 0) + 1);
  for (const row of candidates) identityCounts.set(row.identity, (identityCounts.get(row.identity) || 0) + 1);
  for (const candidate of candidates) {
    if (productCounts.get(candidate.sourceProductId) > 1 || identityCounts.get(candidate.identity) > 1) {
      report.skipped.push({ offerId: candidate.sourceOfferId, code: 'AMBIGUOUS_SPECIFICATION_OR_MULTIPLE_OFFERS' });
      continue;
    }
    delete candidate.identity;
    report.imported.push(candidate);
  }
  if (report.imported.length) report.warnings.push('Legacy offer mutations did not retain a trustworthy publication timestamp or price audit. Imported snapshots have unknown timestamps and zero price-history points; createdAt is not reused as a publication time.');
  return report;
}

function copyArchive(sourcePath, targetPath) {
  if (existsSync(targetPath)) throw new Error('File archive destination already exists');
  const source = realpathSync(sourcePath);
  const target = join(realpathSync(dirname(resolve(targetPath))), basename(targetPath));
  const rel = relative(source, target);
  if (!rel || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error('File archive must be outside the source tree');
  const manifest = [];
  function walk(from, to, prefix) {
    if (lstatSync(from).isSymbolicLink() || !lstatSync(from).isDirectory()) throw new Error('Archive source must be a directory without symlinks');
    mkdirSync(to, { mode: 0o700 });
    for (const item of readdirSync(from, { withFileTypes: true })) {
      const a = join(from, item.name), b = join(to, item.name), name = prefix ? prefix + '/' + item.name : item.name;
      if (item.isSymbolicLink()) throw new Error('Archive source contains a symlink');
      if (item.isDirectory()) walk(a, b, name);
      else if (item.isFile()) {
        const before = sha(readFileSync(a));
        copyFileSync(a, b, constants.COPYFILE_EXCL); chmodSync(b, 0o600);
        const after = sha(readFileSync(a)), copied = sha(readFileSync(b));
        if (before !== after || before !== copied) throw new Error('Archive file changed during copying; rerun from a stable backup');
        manifest.push({ path: name, bytes: lstatSync(b).size, sha256: copied });
      } else throw new Error('Archive source contains a non-regular file');
    }
  }
  walk(source, target, '');
  return manifest;
}

export async function previewQuoteMigration({ source, destination, classification = 'unknown', brandMap = {}, statusMap = {}, filesSource, filesDestination, preview = false }) {
  if (!preview || process.env.NODE_ENV === 'production') throw new Error('This tool only supports explicit preview mode outside production');
  const sourcePath = realpathSync(resolve(source));
  const destinationPath = resolve(destination);
  if (!lstatSync(sourcePath).isFile()) throw new Error('Source must be an existing SQLite database');
  if (existsSync(destinationPath)) throw new Error('Destination already exists; source and existing copies will never be overwritten');
  mkdirSync(dirname(destinationPath), { recursive: true, mode: 0o700 });
  if (join(realpathSync(dirname(destinationPath)), destinationPath.split('/').at(-1)) === sourcePath) throw new Error('Source and destination must differ');
  if (!!filesSource !== !!filesDestination) throw new Error('Both file archive paths are required together');
  const db = new DatabaseSync(sourcePath, { readOnly: true });
  let before;
  try {
    before = inventoryDatabase(db, classification);
    if (before.integrity !== 'ok') throw new Error('Source SQLite integrity check failed');
    const fd = openSync(destinationPath, 'wx', 0o600); closeSync(fd);
    await backup(db, destinationPath);
  } finally { db.close(); }
  const archive = filesSource ? copyArchive(filesSource, filesDestination) : null;
  const copied = new DatabaseSync(destinationPath);
  let plan, preserved;
  try {
    const sourceTables = Object.keys(before.tables);
    // Plan from the consistent copied snapshot, not from independently reread live rows.
    plan = planQuoteMigration(copied, { brandMap, statusMap });
    initializeQuoteSchema(copied);
    copied.exec('BEGIN IMMEDIATE');
    try {
      for (const row of plan.imported) {
        if (copied.prepare('SELECT 1 FROM quote_catalog WHERE id=?').get(row.id)) throw new Error('Migration quote already exists; never overwrite newer quote prices');
        copied.prepare('INSERT INTO quote_catalog(id,brand,model,specification,conditions,price_cents,status,version,updated_at,price_changed_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(row.id, row.brand, row.model, row.specification, JSON.stringify(row.conditions), row.priceCents, row.status, 1, '', '');
      }
      copied.prepare('INSERT INTO quote_settings(key,data) VALUES (?,?)').run('legacy-migration-provenance', JSON.stringify({
        previewOnly: true, classification, copiedAt: new Date().toISOString(),
        sourceFingerprint: sha(JSON.stringify(before.tables)),
        bindings: plan.imported.map(row => ({ quoteId: row.id, offerId: row.sourceOfferId, productId: row.sourceProductId })),
        historicalPricesImported: 0
      }));
      copied.exec('COMMIT');
    } catch (error) { copied.exec('ROLLBACK'); throw error; }
    preserved = legacyFingerprint(copied, sourceTables);
    if (JSON.stringify(preserved) !== JSON.stringify(before.tables)) throw new Error('Legacy table preservation verification failed');
    if (copied.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('Destination SQLite integrity check failed');
  } finally { copied.close(); }
  const report = {
    previewOnly: true, classification, source: sourcePath, destination: destinationPath,
    sourceInventory: before, legacyTablesUnchanged: true,
    importedQuotes: plan.imported.map(row => ({ quoteId: row.id, sourceOfferId: row.sourceOfferId, sourceProductId: row.sourceProductId })),
    skipped: plan.skipped, warnings: plan.warnings, historicalPricesImported: 0,
    files: archive === null ? { copied: false, notice: 'External file archive was not requested; database BLOB attachments remain in the preserved tables.' } : { copied: true, destination: resolve(filesDestination), manifest: archive }
  };
  writeFileSync(destinationPath + '.preview.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = {}; const flags = { '--source': 'source', '--destination': 'destination', '--classification': 'classification', '--mapping': 'mapping', '--files-source': 'filesSource', '--files-destination': 'filesDestination' };
  for (let i = 2; i < process.argv.length; i++) {
    const flag = process.argv[i];
    if (flag === '--preview') { options.preview = true; continue; }
    if (!flags[flag] || !process.argv[i + 1] || process.argv[i + 1].startsWith('--') || Object.hasOwn(options, flags[flag])) throw new Error('Usage: --preview --source DB --destination NEW_DB [--classification isolated-test|production-backup|unknown] [--mapping JSON] [--files-source DIR --files-destination NEW_DIR]');
    options[flags[flag]] = process.argv[++i];
  }
  if (!options.source || !options.destination) throw new Error('Explicit source and new destination paths are required');
  if (options.mapping) {
    const mapping = JSON.parse(readFileSync(options.mapping, 'utf8'));
    if (!mapping || typeof mapping !== 'object' || Object.keys(mapping).some(key => !['brandMap', 'statusMap'].includes(key))) throw new Error('Mapping only accepts brandMap and statusMap');
    Object.assign(options, mapping); delete options.mapping;
  }
  console.log(JSON.stringify(await previewQuoteMigration(options), null, 2));
}
