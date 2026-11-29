import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createWechatProvider, wechatConfigFromEnv, WechatProviderError } from './wechat.mjs';
import { createQuoteAccess, initializeQuoteAccessSchema } from './quote-access.mjs';
import { OWNER_BOOTSTRAP_PERMISSIONS } from './quote-admin-auth.mjs';
import { homeBannerFiles } from './quote-web-assets.mjs';
import homeDefaults from '../apps/miniprogram-shared/lib/home-content.json' with { type: 'json' };

const sha = value => createHash('sha256').update(value).digest('hex');
const DAY = 86400000;
const MAX_PRICE = 100000000;
const CATALOG_BRANDS = ['佳能', '尼康', '适马', '索尼'];
const BRAND_PRIORITY = new Map(['大疆', '影石', '佳能', '尼康', '索尼', '适马'].map((brand, index) => [brand, index]));
const BRAND_LABELS = new Map([['dji', '大疆'], ['insta360', '影石']]);
const brandLabel = name => BRAND_LABELS.get(name.toLowerCase()) ?? name;
const brandPriority = label => BRAND_PRIORITY.get(label) ?? BRAND_PRIORITY.size;
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}' : JSON.stringify(value);
export class QuoteError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
const reject = (status, code, message, extra) => { throw new QuoteError(status, code, message, extra); };
export function beijingDay(value) { return new Date(new Date(value).getTime() + 8 * 3600000).toISOString().slice(0, 10); }
function dayOffset(day, offset) { return new Date(Date.parse(day + 'T00:00:00.000Z') + offset * DAY).toISOString().slice(0, 10); }
function validPrice(price) { return Number.isSafeInteger(price) && price > 0 && price <= MAX_PRICE; }
function text(value, max) { return typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function knownFields(body, fields) { if (!object(body) || Object.keys(body).some(k => !fields.includes(k))) reject(400, 'INVALID_INPUT', '请求包含不支持的字段'); }
function result(status, body) { return { status, body }; }
const homeImages = new Set(homeBannerFiles.map(file => '/assets/' + file));
function homeText(value, max, label) {
  if (!text(value, max)) reject(400, 'INVALID_INPUT', label + '不能为空、包含控制字符或超过 ' + max + ' 字');
  return value.trim();
}
function homeContentInput(body) {
  knownFields(body, ['version', 'shippingAddress', 'customerService', 'banners']);
  if (!Number.isSafeInteger(body.version) || body.version < 0) reject(400, 'INVALID_INPUT', '首页配置版本无效');
  knownFields(body.shippingAddress, ['address', 'name', 'phone']);
  const shippingAddress = {
    address: homeText(body.shippingAddress.address, 300, '收货地址'),
    name: homeText(body.shippingAddress.name, 50, '收件人'),
    phone: homeText(body.shippingAddress.phone, 30, '收货电话')
  };
  if (!/^\+?[\d() -]+$/.test(shippingAddress.phone) || shippingAddress.phone.replace(/\D/g, '').length < 7) {
    reject(400, 'INVALID_INPUT', '收货电话至少需要七位数字，可包含区号和分隔符');
  }
  knownFields(body.customerService, ['corpId', 'url']);
  const customerService = {
    corpId: homeText(body.customerService.corpId, 18, '企业 ID'),
    url: homeText(body.customerService.url, 2048, '客服链接')
  };
  if (!/^(ww|wx)[0-9a-f]{16}$/i.test(customerService.corpId) ||
      !/^https:\/\/work\.weixin\.qq\.com\/kf(?:id)?\/[A-Za-z0-9_-]+(?:\?[^\s#\\]+)?$/.test(customerService.url) ||
      /secret|access_token/i.test(customerService.url)) reject(400, 'INVALID_INPUT', '请填写有效企业 ID 和企业微信生成的公开客服链接');
  if (!Array.isArray(body.banners) || body.banners.length < 1 || body.banners.length > 12) {
    reject(400, 'INVALID_INPUT', '首页轮播数量应为 1 至 12 张');
  }
  const ids = new Set();
  const banners = body.banners.map(banner => {
    knownFields(banner, ['id', 'title', 'lines', 'subtitle', 'cta', 'image', 'action', 'enabled']);
    if (typeof banner.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(banner.id) || ids.has(banner.id)) {
      reject(400, 'INVALID_INPUT', '轮播标识无效或重复');
    }
    ids.add(banner.id);
    if (!Array.isArray(banner.lines) || banner.lines.length < 1 || banner.lines.length > 2 ||
        !homeImages.has(banner.image) || !['quotes', 'contacts', 'rules'].includes(banner.action) || typeof banner.enabled !== 'boolean') {
      reject(400, 'INVALID_INPUT', '请核对轮播标题行、配图、按钮跳转和显示状态');
    }
    return { id: banner.id, title: homeText(banner.title, 40, '轮播标题'), lines: banner.lines.map(line => homeText(line, 20, '标题行')),
      subtitle: homeText(banner.subtitle, 80, '轮播副标题'), cta: homeText(banner.cta, 20, '按钮文字'),
      image: banner.image, action: banner.action, enabled: banner.enabled };
  });
  if (!banners.some(banner => banner.enabled)) reject(400, 'INVALID_INPUT', '首页至少需要一张已启用的轮播');
  return { version: body.version, shippingAddress, customerService, banners };
}
function metadata(body) {
  if (!text(body.brand, 80) || !text(body.model, 120)) reject(400, 'INVALID_INPUT', '品牌和型号不能为空或超过长度限制');
  const specification = body.specification ?? '', conditions = body.conditions ?? [];
  if (typeof specification !== 'string' || specification.length > 200 || /[\x00-\x1f\x7f]/.test(specification) ||
      !Array.isArray(conditions) || conditions.length > 20 || conditions.some(value => !text(value, 200))) reject(400, 'INVALID_INPUT', '规格或收货条件格式无效');
  return { brand: body.brand.trim(), model: body.model.trim(), specification: specification.trim(), conditions: [...new Set(conditions.map(value => value.trim()))] };
}
const identityPart = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const GLOBAL_QUOTE_TERMS = new Set(['现款', '含票', '含税', '含运']);
const DISPLAY_TERMS = ['未绑未锁', '非定制机', '非租赁机', '非国补', '淘天未销售'];
const TAX_DISPLAY_TERM = '含税（型号对应）';
const INACTIVE_LABEL = /(?:仅收|仅限|仅|尚|仍|从)?未(?:曾)?激活(?:未使用|未用)?/g;
function withoutInactiveLabel(value) {
  return value.replace(INACTIVE_LABEL, '').replace(/[（(]\s*[）)]/g, '').trim();
}
function isActivated(value) {
  const label = withoutInactiveLabel(value);
  return /已(?:经)?激活|激活(?:后?未使用|后?未用|使用过|过)|(?:^|[\s（(，、/]|仅(?:收|限)?)激活(?=$|[\s）)，、/]|含(?:税|票))/.test(label);
}
export function customerQuote(quote) {
  const saved = quote.conditions.flatMap(value => value.split(/[|｜·]/)).map(value => value.trim()).filter(Boolean);
  const active = isActivated(quote.specification) || isActivated(quote.model) || saved.some(isActivated);
  const terms = (active ? saved.map(withoutInactiveLabel).filter(Boolean) : saved)
    .filter(value => !GLOBAL_QUOTE_TERMS.has(value) && !/^含税[（(]型号对应[）)]$/.test(value));
  const identityTerms = terms.filter(value => /原封|拆封|开封|未(?:曾)?激活/.test(value) || isActivated(value));
  const extras = terms.filter(value => !identityTerms.includes(value));
  return { ...quote, displayConditions: [...new Set([...identityTerms, ...DISPLAY_TERMS, ...extras, TAX_DISPLAY_TERM])] };
}
function rankPublishedBrands(brands, publishedGroups) {
  const modelCounts = new Map();
  for (const [{ brand }] of publishedGroups) {
    modelCounts.set(brand, (modelCounts.get(brand) ?? 0) + 1);
  }
  return brands.map(brand => ({ ...brand, modelCount: modelCounts.get(brand.id) ?? 0 }))
    .sort((a, b) => {
      const aLabel = brandLabel(a.name), bLabel = brandLabel(b.name);
      return b.modelCount - a.modelCount ||
        brandPriority(aLabel) - brandPriority(bLabel) ||
        aLabel.localeCompare(bLabel) || a.id.localeCompare(b.id);
    });
}
// Confirmed global terms are not SKU distinctions. Compare only; never rewrite
// stored conditions or merge existing quote IDs and their price histories.
function quoteIdentity(value) {
  const terms = value.conditions.map(identityPart)
    .filter(condition => condition !== '主收型号' && !GLOBAL_QUOTE_TERMS.has(condition));
  return canonical([identityPart(value.brand), identityPart(value.model), identityPart(value.specification), [...new Set(terms)].sort()]);
}

// Additive quote schema only. Existing transaction, legacy account and file tables stay intact.
export function initializeQuoteSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, merchant_id TEXT, roles TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS wechat_identities (app_id TEXT NOT NULL, openid TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, PRIMARY KEY(app_id,openid), UNIQUE(app_id,user_id));
    CREATE TABLE IF NOT EXISTS quote_catalog (
      id TEXT PRIMARY KEY, brand TEXT NOT NULL, model TEXT NOT NULL, specification TEXT NOT NULL,
      conditions TEXT NOT NULL CHECK(json_valid(conditions)), price_cents INTEGER NOT NULL CHECK(price_cents>0 AND price_cents<=100000000),
      status TEXT NOT NULL CHECK(status IN ('receiving','full')), version INTEGER NOT NULL CHECK(version>0),
      updated_at TEXT NOT NULL, price_changed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS quote_price_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, quote_id TEXT NOT NULL REFERENCES quote_catalog(id),
      price_cents INTEGER NOT NULL CHECK(price_cents>0 AND price_cents<=100000000), published_at TEXT NOT NULL,
      actor_id TEXT NOT NULL, source TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS quote_price_events_history ON quote_price_events(quote_id,published_at,id);
    CREATE TABLE IF NOT EXISTS quote_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, quote_id TEXT NOT NULL REFERENCES quote_catalog(id), actor_id TEXT NOT NULL,
      created_at TEXT NOT NULL, before_json TEXT NOT NULL CHECK(json_valid(before_json)), after_json TEXT NOT NULL CHECK(json_valid(after_json)),
      changed_fields TEXT NOT NULL CHECK(json_valid(changed_fields))
    );
    CREATE TABLE IF NOT EXISTS quote_archive (
      quote_id TEXT PRIMARY KEY REFERENCES quote_catalog(id),
      anchor_id TEXT NOT NULL REFERENCES quote_catalog(id)
    );
    CREATE INDEX IF NOT EXISTS quote_archive_anchor ON quote_archive(anchor_id);
    CREATE TABLE IF NOT EXISTS quote_model_drafts (
      id TEXT PRIMARY KEY, anchor_id TEXT NOT NULL REFERENCES quote_catalog(id), archived_at TEXT NOT NULL,
      published_quote_ids TEXT CHECK(published_quote_ids IS NULL OR json_valid(published_quote_ids))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS quote_model_drafts_open_anchor ON quote_model_drafts(anchor_id) WHERE published_quote_ids IS NULL;
    INSERT OR IGNORE INTO quote_model_drafts(id,anchor_id,archived_at)
      SELECT 'draft_' || lower(hex(randomblob(16))), archive.anchor_id,
        COALESCE((SELECT MAX(audit.created_at) FROM quote_audit audit
          WHERE audit.quote_id=archive.anchor_id AND audit.changed_fields='["archived"]'), '')
      FROM (SELECT DISTINCT anchor_id FROM quote_archive) archive
      WHERE NOT EXISTS (SELECT 1 FROM quote_model_drafts draft WHERE draft.anchor_id=archive.anchor_id AND draft.published_quote_ids IS NULL);
    CREATE TABLE IF NOT EXISTS quote_settings (key TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)));
    CREATE TABLE IF NOT EXISTS quote_admin_accounts (
      user_id TEXT PRIMARY KEY REFERENCES users(id), username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      permissions TEXT NOT NULL CHECK(json_valid(permissions)), revision INTEGER NOT NULL CHECK(revision>0),
      can_manage_accounts INTEGER NOT NULL CHECK(can_manage_accounts IN (0,1)),
      legacy_role_required INTEGER NOT NULL CHECK(legacy_role_required IN (0,1)),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      display_name TEXT NOT NULL DEFAULT '' CHECK(length(display_name)<=32)
    );
    CREATE TABLE IF NOT EXISTS quote_admin_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES quote_admin_accounts(user_id),
      account_revision INTEGER NOT NULL CHECK(account_revision>0),
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS quote_admin_sessions_expiry ON quote_admin_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS quote_sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), app_id TEXT NOT NULL, openid TEXT NOT NULL,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY(app_id,openid) REFERENCES wechat_identities(app_id,openid)
    );
    CREATE TABLE IF NOT EXISTS quote_login_attempts (key TEXT PRIMARY KEY,count INTEGER NOT NULL,until_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quote_idempotency (
      user_id TEXT NOT NULL REFERENCES users(id), route TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL,
      response TEXT NOT NULL CHECK(json_valid(response)), created_at TEXT NOT NULL, PRIMARY KEY(user_id,route,key)
    );
  `);
  const hasAccountColumn = db.prepare("SELECT 1 FROM pragma_table_info('quote_admin_accounts') WHERE name=?");
  for (const [name, definition] of [
    ['enabled', 'INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1))'],
    ['display_name', "TEXT NOT NULL DEFAULT '' CHECK(length(display_name)<=32)"]
  ]) {
    if (hasAccountColumn.get(name)) continue;
    try { db.exec('ALTER TABLE quote_admin_accounts ADD COLUMN ' + name + ' ' + definition); }
    catch (error) { if (!hasAccountColumn.get(name)) throw error; }
  }
  initializeQuoteAccessSchema(db);
}

export function createQuoteService(options = {}) {
  const production = options.production === true;
  if ((options.wechatProvider || options.phoneProvider) && (production || options.localTestOnly !== true)) throw new Error('自定义微信身份或手机号提供方仅允许显式隔离测试');
  if (production && (!options.dbPath || options.dbPath === ':memory:' || options.localTestOnly)) throw new Error('正式报价服务必须使用持久化业务库');
  const dbPath = options.dbPath || ':memory:';
  if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  initializeQuoteSchema(db);
  const clock = options.clock || (() => Date.now());
  const now = () => new Date(clock()).toISOString();
  const rawConfig = options.wechatConfig || wechatConfigFromEnv();
  const config = rawConfig.appId ? rawConfig : rawConfig.internal || rawConfig.merchant || {};
  const provider = options.wechatProvider || createWechatProvider();
  function tx(fn) { db.exec('BEGIN IMMEDIATE'); try { const value = fn(); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; } }
  function readTx(fn) { db.exec('BEGIN'); try { const value = fn(); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; } }
  const access = createQuoteAccess({ db, reject, knownFields, text, clock, now, tx, config, phoneProvider: options.phoneProvider });
  const cleanupTimer = setInterval(() => {
    try {
      access.cleanup();
      db.prepare('DELETE FROM quote_admin_sessions WHERE expires_at<=?').run(clock());
    } catch { options.onError?.({ code: 'QUOTE_ACTIVITY_CLEANUP_ERROR' }); }
  }, 60000);
  cleanupTimer.unref();
  const readBoundUser = db.prepare(`SELECT u.roles FROM users u JOIN wechat_identities i ON i.user_id=u.id
    WHERE u.id=? AND i.app_id=?`);
  const adminById = db.prepare('SELECT * FROM quote_admin_accounts WHERE user_id=?');
  const adminByUsername = db.prepare('SELECT * FROM quote_admin_accounts WHERE username=?');
  function hasLegacyAdminRole(row) {
    try { const roles = JSON.parse(row.roles); return Array.isArray(roles) && roles.includes('admin'); }
    catch { return false; }
  }
  function isVerifiedAdmin(id) {
    if (typeof id !== 'string') return false;
    const row = readBoundUser.get(id, config.appId || '');
    if (!row) return false;
    const account = adminById.get(id);
    return account?.enabled !== 0 && (account?.legacy_role_required === 0 || hasLegacyAdminRole(row));
  }
  function persistedAdmin(row) {
    if (!row) return row;
    const permissions = JSON.parse(row.permissions);
    const owner = row.can_manage_accounts === 1;
    if (owner && !permissions.includes('content')) permissions.push('content');
    return { userId: row.user_id, username: row.username, passwordHash: row.password_hash,
      permissions, canManageAccounts: owner, revision: row.revision,
      enabled: row.enabled === 1, displayName: row.display_name };
  }
  function openAdminAccounts(initialAccounts, ownerId) {
    const insert = db.prepare(`INSERT INTO quote_admin_accounts
      (user_id,username,password_hash,permissions,revision,can_manage_accounts,legacy_role_required,display_name) VALUES(?,?,?,?,1,?,?,?)`);
    const add = (account, canManageAccounts, legacyRoleRequired) => insert.run(account.userId, account.username, account.passwordHash,
      JSON.stringify(account.permissions), Number(canManageAccounts), Number(legacyRoleRequired), account.displayName ?? '');
    tx(() => {
      const key = 'admin-accounts-initialized';
      if (db.prepare('SELECT 1 FROM quote_settings WHERE key=?').get(key)) return;
      if (!initialAccounts.length || initialAccounts.some(account => !isVerifiedAdmin(account.userId))) {
        throw new Error('管理员账号文件引用了未核验管理员或未配置账号');
      }
      const eligible = initialAccounts.filter(account => OWNER_BOOTSTRAP_PERMISSIONS.every(permission => account.permissions.includes(permission)));
      if (ownerId && !eligible.some(account => account.userId === ownerId)) throw new Error('管理员账号负责人须为已核验的全权限初始账号');
      const manager = ownerId || (eligible.length === 1 ? eligible[0].userId : null);
      for (const account of initialAccounts) add(account, account.userId === manager, true);
      db.prepare('INSERT INTO quote_settings(key,data) VALUES(?,?)').run(key, 'true');
    });
    function checkActor(expected) {
      const actual = persistedAdmin(adminById.get(expected.userId));
      if (!actual || actual.revision !== expected.revision || !isVerifiedAdmin(expected.userId)) {
        reject(401, 'ADMIN_UNAUTHORIZED', '后台会话已失效，请重新登录');
      }
      return actual;
    }
    function checkOwner(expected) {
      const current = checkActor(expected);
      if (!current.canManageAccounts) reject(403, 'ADMIN_PERMISSION_REQUIRED', '当前账号没有管理其他管理员的权限');
      return current;
    }
    return {
      sessions: {
        get: key => {
          const row = db.prepare('SELECT * FROM quote_admin_sessions WHERE token_hash=?').get(key);
          return row && { userId: row.user_id, revision: row.account_revision, until: row.expires_at };
        },
        delete: key => db.prepare('DELETE FROM quote_admin_sessions WHERE token_hash=?').run(key),
        extend: (key, until, at) => db.prepare(`UPDATE quote_admin_sessions SET expires_at=max(expires_at,?)
          WHERE token_hash=? AND expires_at>? RETURNING expires_at`).get(until, key, at)?.expires_at ?? null,
        issue: (key, session, previousKey, at) => tx(() => {
          db.prepare('DELETE FROM quote_admin_sessions WHERE expires_at<=?').run(at);
          if (previousKey) db.prepare('DELETE FROM quote_admin_sessions WHERE token_hash=?').run(previousKey);
          if (db.prepare('SELECT count(*) count FROM quote_admin_sessions').get().count >= 1000) return false;
          db.prepare('INSERT INTO quote_admin_sessions VALUES(?,?,?,?,?)')
            .run(key, session.userId, session.revision, session.until, at);
          return true;
        })
      },
      byId: id => persistedAdmin(adminById.get(id)),
      byUsername: username => persistedAdmin(adminByUsername.get(username)),
      update: (expected, username, passwordHash) => tx(() => {
        const current = checkActor(expected);
        if (username !== current.username && adminByUsername.get(username)) reject(409, 'ADMIN_USERNAME_EXISTS', '该登录名已被使用');
        db.prepare('UPDATE quote_admin_accounts SET username=?,password_hash=?,revision=revision+1 WHERE user_id=?')
          .run(username, passwordHash, current.userId);
        access.audit({ id: current.userId }, 'admin.account.update', current.userId, '', { username: current.username },
          { username, passwordChanged: passwordHash !== current.passwordHash });
        return persistedAdmin(adminById.get(current.userId));
      }),
      create: (expected, target) => tx(() => {
        const current = checkOwner(expected);
        if (!readBoundUser.get(target.userId, config.appId || '')) reject(404, 'ADMIN_TARGET_NOT_FOUND', '未找到该用户，请对方先使用本人微信登录本小程序，并核对内部用户 ID');
        if (adminById.get(target.userId)) reject(409, 'ADMIN_USER_EXISTS', '该用户已有网页管理员账号');
        if (adminByUsername.get(target.username)) reject(409, 'ADMIN_USERNAME_EXISTS', '该登录名已被使用');
        add(target, false, false);
        access.audit({ id: current.userId }, 'admin.account.create', target.userId, '', null,
          { username: target.username, displayName: target.displayName, permissions: target.permissions });
        return persistedAdmin(adminById.get(target.userId));
      }),
      list: expected => readTx(() => {
        checkOwner(expected);
        return db.prepare('SELECT * FROM quote_admin_accounts ORDER BY can_manage_accounts DESC,username').all().map(persistedAdmin);
      }),
      manage: (expected, targetId, { revision, permissions, enabled, permissionSchema }) => tx(() => {
        const current = checkOwner(expected);
        const target = persistedAdmin(adminById.get(targetId));
        if (!target) reject(404, 'ADMIN_TARGET_NOT_FOUND', '管理员账号不存在');
        if (target.canManageAccounts) reject(403, 'ADMIN_OWNER_PROTECTED', '主账号权限和状态不可修改');
        if (target.revision !== revision) reject(409, 'VERSION_CONFLICT', '管理员设置已变更，请刷新后重试');
        // Earlier native clients can only submit the original permission checkboxes.
        if (!permissionSchema && target.permissions.includes('content') && !permissions.includes('content')) {
          permissions = [...permissions, 'content'];
        }
        const samePermissions = permissions.length === target.permissions.length && permissions.every(permission => target.permissions.includes(permission));
        if (samePermissions && enabled === target.enabled) return target;
        db.prepare('UPDATE quote_admin_accounts SET permissions=?,enabled=?,revision=revision+1 WHERE user_id=?')
          .run(JSON.stringify(permissions), Number(enabled), targetId);
        access.audit({ id: current.userId }, 'admin.account.manage', targetId, '',
          { username: target.username, permissions: target.permissions, enabled: target.enabled },
          { username: target.username, permissions, enabled });
        return persistedAdmin(adminById.get(targetId));
      }),
      setDisplayName: (expected, targetId, { displayName, previousDisplayName }) => tx(() => {
        const current = checkOwner(expected);
        const target = persistedAdmin(adminById.get(targetId));
        if (!target) reject(404, 'ADMIN_TARGET_NOT_FOUND', '管理员账号不存在');
        if (target.displayName !== previousDisplayName) reject(409, 'VERSION_CONFLICT', '姓名已变更，请刷新后重试');
        if (target.displayName === displayName) return target;
        db.prepare('UPDATE quote_admin_accounts SET display_name=? WHERE user_id=?').run(displayName, targetId);
        access.audit({ id: current.userId }, 'admin.account.name', targetId, '', { displayName: target.displayName }, { displayName });
        return persistedAdmin(adminById.get(targetId));
      })
    };
  }
  function adminActor(admin, permission) {
    if (!admin) reject(401, 'ADMIN_LOGIN_REQUIRED', '请先登录网页管理后台');
    if (!isVerifiedAdmin(admin.userId) || !Array.isArray(admin.permissions) || !admin.permissions.includes(permission)) reject(403, 'ADMIN_PERMISSION_REQUIRED', '该账号没有所需的管理权限');
    return { id: admin.userId };
  }
  function auth(headers) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(headers.authorization || '')?.[1];
    if (!token) reject(401, 'UNAUTHORIZED', '请先微信登录');
    const tokenHash = sha(token);
    const row = db.prepare(`SELECT u.id,s.openid,s.expires_at FROM quote_sessions s JOIN users u ON u.id=s.user_id
      JOIN wechat_identities i ON i.app_id=s.app_id AND i.openid=s.openid AND i.user_id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>? AND s.app_id=?`).get(tokenHash, now(), config.appId || '');
    if (!row) reject(401, 'UNAUTHORIZED', '登录已过期，请重新微信登录');
    return { user: { id: row.id }, tokenHash, openid: row.openid, expiresAt: row.expires_at };
  }
  function approvedUser(headers) {
    const { user } = auth(headers);
    const { status } = access.application(user.id);
    if (status !== 'approved') reject(403, 'QUOTE_ACCESS_REQUIRED', '当前账号没有查看报价的权限', { status });
    return user;
  }
  function loginLimit(key, limit) {
    tx(() => { const at = now(); const old = db.prepare('SELECT * FROM quote_login_attempts WHERE key=?').get(key); const active = old && old.until_at > at;
      if (active && old.count >= limit) reject(429, 'RATE_LIMITED', '微信登录尝试过多，请稍后再试');
      db.prepare('INSERT INTO quote_login_attempts VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET count=excluded.count,until_at=excluded.until_at').run(key, active ? old.count + 1 : 1, active ? old.until_at : new Date(Date.parse(at) + 900000).toISOString());
    });
  }
  async function login(body, ip) {
    knownFields(body, ['code']);
    if (!text(body.code, 512)) reject(400, 'INVALID_INPUT', '请提供有效微信登录凭据');
    if (!text(config.appId, 80) || !text(config.appSecret, 512)) reject(503, 'WECHAT_NOT_CONFIGURED', '微信登录尚未配置');
    loginLimit('ip:' + sha(String(ip || 'local')), 60);
    let identity;
    try { identity = await provider.exchange({ appId: config.appId, appSecret: config.appSecret, code: body.code.trim() }); }
    catch (error) { if (error instanceof WechatProviderError) throw error; reject(503, 'WECHAT_UNAVAILABLE', '微信登录暂时不可用，请稍后重试'); }
    if (!identity || typeof identity.openid !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(identity.openid)) reject(503, 'WECHAT_UNAVAILABLE', '微信身份校验未完成，请重新登录');
    loginLimit('wx:' + sha(config.appId + '\n' + identity.openid), 30);
    return result(200, tx(() => {
      let row = db.prepare('SELECT u.* FROM users u JOIN wechat_identities w ON w.user_id=u.id WHERE w.app_id=? AND w.openid=?').get(config.appId, identity.openid);
      const at = now();
      if (!row) {
        const id = 'viewer_' + randomUUID();
        // No displayName/phone/company/invitation is requested or trusted. A random disabled password cannot be used through this service.
        db.prepare('INSERT INTO users(id,username,display_name,merchant_id,roles,password_hash,created_at) VALUES(?,?,?,?,?,?,?)').run(id, 'wx_' + randomUUID().replaceAll('-', ''), '微信用户', null, '["viewer"]', 'disabled:' + randomBytes(48).toString('hex'), at);
        db.prepare('INSERT INTO wechat_identities(app_id,openid,user_id,created_at) VALUES(?,?,?,?)').run(config.appId, identity.openid, id, at);
        row = db.prepare('SELECT * FROM users WHERE id=?').get(id);
      }
      const token = randomBytes(32).toString('base64url'), expiresAt = new Date(Date.parse(at) + 30 * 24 * 3600000).toISOString();
      db.prepare('INSERT INTO quote_sessions VALUES(?,?,?,?,?,?)').run(sha(token), row.id, config.appId, identity.openid, expiresAt, at);
      return { token, expiresAt, user: { id: row.id } };
    }));
  }
  function latestYesterday(id, at) {
    const day = dayOffset(beijingDay(at), -1);
    const start = day + 'T00:00:00+08:00';
    const end = dayOffset(day, 1) + 'T00:00:00+08:00';
    return db.prepare('SELECT price_cents FROM quote_price_events WHERE quote_id=? AND published_at>=? AND published_at<? ORDER BY published_at DESC,id DESC LIMIT 1').get(id, new Date(start).toISOString(), new Date(end).toISOString());
  }
  function publicQuote(row, at = now()) {
    const yesterday = row.status === 'receiving' ? latestYesterday(row.id, at) : null;
    return { id: row.id, brand: row.brand, model: row.model, specification: row.specification, conditions: JSON.parse(row.conditions),
      priceCents: row.price_cents, status: row.status, version: row.version, updatedAt: row.updated_at, priceChangedAt: row.price_changed_at,
      deltaCents: yesterday ? row.price_cents - yesterday.price_cents : null };
  }
  function quoteById(id) {
    const row = db.prepare(`SELECT c.* FROM quote_catalog AS c
      WHERE c.id=? AND NOT EXISTS (SELECT 1 FROM quote_archive AS a WHERE a.quote_id=c.id)`).get(id);
    if (!row) reject(404, 'QUOTE_NOT_FOUND', '该报价不存在');
    return row;
  }
  function homeContent() {
    const row = db.prepare("SELECT data FROM quote_settings WHERE key='homeContent'").get();
    return row ? JSON.parse(row.data) : structuredClone(homeDefaults);
  }
  function saveHomeContent(actor, body) {
    const next = homeContentInput(body);
    return tx(() => {
      const current = homeContent();
      if (current.version !== next.version) reject(409, 'VERSION_CONFLICT', '小程序内容已被更新，请刷新后重新编辑');
      const fields = ['shippingAddress', 'customerService', 'banners'].filter(key => canonical(current[key]) !== canonical(next[key]));
      if (!fields.length) return current;
      next.version++;
      db.prepare("INSERT INTO quote_settings(key,data) VALUES('homeContent',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(JSON.stringify(next));
      access.audit(actor, 'home-content.update', 'home-content', '', { version: current.version }, { version: next.version, fields });
      return next;
    });
  }
  function contacts() {
    const row = db.prepare("SELECT data FROM quote_settings WHERE key='contacts'").get();
    const rows = row ? JSON.parse(row.data) : [];
    if (!Array.isArray(rows) || rows.some(c => !object(c) || !text(c.id, 100) || !text(c.name, 100) || !text(c.wechat, 100) || !Array.isArray(c.brands) || c.brands.some(b => !text(b, 80)))) return [];
    return rows.map(c => ({ id: c.id, name: c.name, brands: c.brands, wechat: c.wechat }));
  }
  function adminContacts() {
    const stored = db.prepare("SELECT data FROM quote_settings WHERE key='contactsVersion'").get();
    return { contacts: contacts(), version: stored ? JSON.parse(stored.data) : 0 };
  }
  function saveContacts(actor, body) {
    knownFields(body, ['contacts', 'version']);
    if (!Number.isSafeInteger(body.version) || !Array.isArray(body.contacts) || body.contacts.length > 100) reject(400, 'INVALID_INPUT', '请检查采销资料和当前版本');
    const entries = body.contacts.map(contact => {
      knownFields(contact, ['id', 'name', 'brands', 'wechat']);
      if (!text(contact.id, 100) || !text(contact.name, 100) || !text(contact.wechat, 100) ||
        !Array.isArray(contact.brands) || contact.brands.length > 60 || contact.brands.some(brand => !text(brand, 80))) {
        reject(400, 'INVALID_INPUT', '请填写采销姓名、负责品牌和微信号');
      }
      return { id: contact.id.trim(), name: contact.name.trim(), brands: [...new Set(contact.brands.map(brand => brand.trim()))], wechat: contact.wechat.trim() };
    });
    if (new Set(entries.map(contact => contact.id)).size !== entries.length) reject(400, 'INVALID_INPUT', '采销资料标识不能重复');
    return tx(() => {
      const current = adminContacts();
      if (current.version !== body.version) reject(409, 'VERSION_CONFLICT', '采销资料已更新，请刷新页面');
      if (canonical(current.contacts) === canonical(entries)) return current;
      const next = { contacts: entries, version: current.version + 1 };
      const upsert = db.prepare('INSERT INTO quote_settings(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data');
      upsert.run('contacts', JSON.stringify(entries));
      upsert.run('contactsVersion', JSON.stringify(next.version));
      // The audit marks affected entries without duplicating their contact information in logs.
      access.audit(actor, 'contacts', 'contacts', '', { version: current.version, ids: current.contacts.map(contact => contact.id) }, { version: next.version, ids: entries.map(contact => contact.id) });
      return next;
    });
  }
  function me(id) {
    return { user: access.info(id), contacts: contacts(), heartbeatSeconds: access.activitySettings().settings.heartbeatSeconds };
  }
  function board(readUser, forCustomer = false) {
    return readTx(() => {
      const user = readUser();
      const at = now();
      const quotes = db.prepare(`SELECT c.* FROM quote_catalog AS c
        WHERE NOT EXISTS (SELECT 1 FROM quote_archive AS a WHERE a.quote_id=c.id)`).all().map(row => publicQuote(row, at));
      const groups = new Map();
      for (const quote of quotes) { const key = JSON.stringify([quote.brand, quote.model]); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(quote); }
      const groupRows = [...groups.values()].map(rows => ({ rows, active: rows.some(q => q.status === 'receiving'), changedAt: rows.reduce((a, q) => q.priceChangedAt > a ? q.priceChangedAt : a, '') }));
      groupRows.sort((a, b) => Number(b.active) - Number(a.active) || b.changedAt.localeCompare(a.changedAt) || a.rows[0].model.localeCompare(b.rows[0].model) || a.rows[0].id.localeCompare(b.rows[0].id));
      const ordered = groupRows.flatMap(group => group.rows.sort((a, b) => Number(b.status === 'receiving') - Number(a.status === 'receiving') || b.priceChangedAt.localeCompare(a.priceChangedAt) || a.id.localeCompare(b.id)));
      const entries = contacts();
      const catalogBrands = db.prepare('SELECT DISTINCT brand FROM quote_catalog').all().map(row => row.brand);
      const brands = [...new Set([...CATALOG_BRANDS, ...catalogBrands])].sort().map(brand => ({ id: brand, name: brand }));
      return { user, contacts: entries, contactsConfigured: entries.length > 0,
        brands: rankPublishedBrands(brands, groups.values()),
        quotes: forCustomer ? ordered.map(customerQuote) : ordered, serverTime: at };
    });
  }
  function history(id, authorize) {
    return readTx(() => {
      authorize();
      const at = now(), to = beijingDay(at), from = dayOffset(to, -29), quote = publicQuote(quoteById(id), at);
      const start = new Date(from + 'T00:00:00+08:00').toISOString();
      const rows = db.prepare('SELECT * FROM quote_price_events WHERE quote_id=? AND published_at>=? AND published_at<=? ORDER BY published_at,id').all(id, start, at);
      const daily = new Map();
      for (const event of rows) daily.set(beijingDay(event.published_at), event.price_cents);
      const points = []; let previous = null;
      for (const [date, priceCents] of daily) { const point = { date, priceCents, deltaCents: previous ? priceCents - previous.priceCents : null, previousDate: previous?.date || null }; points.push(point); previous = point; }
      return { quote: customerQuote(quote), points, from, to };
    });
  }
  function adminQuoteOffset(query) {
    const offset = query.get('offset') || '0';
    if (!/^(?:0|[1-9]\d{0,7})$/.test(offset)) reject(400, 'INVALID_INPUT', '列表页码无效');
    return Number(offset);
  }
  function adminQuoteHistory(id, query) {
    return readTx(() => {
      const row = db.prepare('SELECT * FROM quote_catalog WHERE id=?').get(id);
      if (!row) reject(404, 'QUOTE_NOT_FOUND', '该报价不存在');
      const count = db.prepare('SELECT count(*) AS n FROM quote_price_events WHERE quote_id=?').get(id).n;
      const events = db.prepare(`SELECT id, price_cents AS priceCents, published_at AS publishedAt, actor_id AS actorId, source
        FROM quote_price_events WHERE quote_id=? ORDER BY published_at DESC,id DESC LIMIT 300 OFFSET ?`).all(id, adminQuoteOffset(query));
      const archived = !!db.prepare('SELECT 1 FROM quote_archive WHERE quote_id=?').get(id);
      return { quote: publicQuote(row), archived, events, count };
    });
  }
  function activeCatalog() {
    return db.prepare(`SELECT c.id,c.brand,c.model,c.specification,c.conditions FROM quote_catalog c
      WHERE NOT EXISTS(SELECT 1 FROM quote_archive a WHERE a.quote_id=c.id) ORDER BY c.id`).all();
  }
  function checkProductIdentity(product, catalog, exceptId = '') {
    const others = catalog.filter(row => row.id !== exceptId);
    const sameBrand = others.find(row => identityPart(row.brand) === identityPart(product.brand));
    if (sameBrand) product.brand = sameBrand.brand;
    const sameModel = others.find(row => identityPart(row.brand) === identityPart(product.brand) && identityPart(row.model) === identityPart(product.model));
    if (sameModel) product.model = sameModel.model;
    const identity = quoteIdentity(product);
    const existing = others.find(row => quoteIdentity({ ...row, conditions: JSON.parse(row.conditions) }) === identity);
    if (existing) reject(409, 'QUOTE_EXISTS', '该型号、规格和收货条件的报价已存在，请编辑已有报价', { existingQuoteId: existing.id });
    return product;
  }
  function patchQuote(user, id, body, key) {
    const productFields = ['brand', 'model', 'specification', 'conditions'];
    knownFields(body, ['priceCents', 'status', 'version', ...productFields]);
    if (!validPrice(body.priceCents) || !['receiving', 'full'].includes(body.status) || !Number.isSafeInteger(body.version) || body.version < 1) reject(400, 'INVALID_INPUT', '请填写有效的正数价格、收货状态和报价版本');
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) reject(400, 'IDEMPOTENCY_KEY_REQUIRED', '保存凭据无效，请重新打开编辑页');
    const route = '/api/v1/quote-board/' + id, requestHash = sha(canonical(body));
    return tx(() => {
      const row = quoteById(id), at = now();
      const previous = db.prepare('SELECT * FROM quote_idempotency WHERE user_id=? AND route=? AND key=?').get(user.id, route, key);
      if (previous) { if (previous.request_hash !== requestHash) reject(409, 'IDEMPOTENCY_CONFLICT', '同一保存凭据不能提交不同内容'); return JSON.parse(previous.response); }
      if (row.version !== body.version) reject(409, 'VERSION_CONFLICT', '报价已被其他管理员更新，请重新载入后编辑', { latestQuote: publicQuote(row, at) });
      const before = publicQuote(row, at), changes = [];
      const hasMetadataChanges = productFields.some(field => Object.hasOwn(body, field) && canonical(body[field]) !== canonical(before[field]));
      const product = hasMetadataChanges ? checkProductIdentity(metadata({ ...before, ...body }), activeCatalog(), id) : before;
      if (row.price_cents !== body.priceCents) changes.push('priceCents');
      if (row.status !== body.status) changes.push('status');
      for (const field of productFields) {
        if (canonical(before[field]) !== canonical(product[field])) changes.push(field);
      }
      if (changes.length) {
        db.prepare(`UPDATE quote_catalog SET brand=?,model=?,specification=?,conditions=?,price_cents=?,status=?,
          version=version+1,updated_at=?,price_changed_at=? WHERE id=?`).run(product.brand, product.model, product.specification, JSON.stringify(product.conditions), body.priceCents, body.status, at, changes.includes('priceCents') ? at : row.price_changed_at, id);
        if (changes.includes('priceCents')) db.prepare('INSERT INTO quote_price_events(quote_id,price_cents,published_at,actor_id,source) VALUES(?,?,?,?,?)').run(id, body.priceCents, at, user.id, 'admin');
        const after = publicQuote(quoteById(id), at);
        db.prepare('INSERT INTO quote_audit(quote_id,actor_id,created_at,before_json,after_json,changed_fields) VALUES(?,?,?,?,?,?)').run(id, user.id, at, JSON.stringify(before), JSON.stringify(after), JSON.stringify(changes));
      }
      const response = { quote: publicQuote(quoteById(id), at), unchanged: changes.length === 0 };
      db.prepare('INSERT INTO quote_idempotency VALUES(?,?,?,?,?,?)').run(user.id, route, key, requestHash, JSON.stringify(response), at);
      return response;
    });
  }
  function createQuote(user, body, key) {
    knownFields(body, ['brand', 'model', 'specification', 'conditions', 'priceCents', 'status']);
    const product = metadata(body);
    if (!validPrice(body.priceCents) || !['receiving', 'full'].includes(body.status)) reject(400, 'INVALID_INPUT', '请填写有效的正数价格和收货状态');
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) reject(400, 'IDEMPOTENCY_KEY_REQUIRED', '保存凭据无效，请重新打开编辑页');
    const route = '/api/v1/quote-board', requestHash = sha(canonical(body));
    return tx(() => {
      const previous = db.prepare('SELECT * FROM quote_idempotency WHERE user_id=? AND route=? AND key=?').get(user.id, route, key);
      if (previous) {
        if (previous.request_hash !== requestHash) reject(409, 'IDEMPOTENCY_CONFLICT', '同一保存凭据不能提交不同内容');
        const response = JSON.parse(previous.response);
        quoteById(response.quote.id);
        return response;
      }
      checkProductIdentity(product, activeCatalog());
      const id = 'q_' + randomUUID(), at = now();
      db.prepare('INSERT INTO quote_catalog(id,brand,model,specification,conditions,price_cents,status,version,updated_at,price_changed_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, product.brand, product.model, product.specification, JSON.stringify(product.conditions), body.priceCents, body.status, 1, at, at);
      db.prepare('INSERT INTO quote_price_events(quote_id,price_cents,published_at,actor_id,source) VALUES(?,?,?,?,?)').run(id, body.priceCents, at, user.id, 'admin-create');
      const quote = publicQuote(quoteById(id), at), response = { quote };
      db.prepare('INSERT INTO quote_audit(quote_id,actor_id,created_at,before_json,after_json,changed_fields) VALUES(?,?,?,?,?,?)').run(id, user.id, at, 'null', JSON.stringify(quote), '["created"]');
      db.prepare('INSERT INTO quote_idempotency VALUES(?,?,?,?,?,?)').run(user.id, route, key, requestHash, JSON.stringify(response), at);
      return response;
    });
  }
  const draftRows = db.prepare(`SELECT quote.* FROM quote_archive archive JOIN quote_catalog quote ON quote.id=archive.quote_id
    WHERE archive.anchor_id=? ORDER BY quote.id`);
  function listDrafts(query) {
    const offset = adminQuoteOffset(query);
    return readTx(() => {
      const count = db.prepare('SELECT count(*) AS n FROM quote_model_drafts WHERE published_quote_ids IS NULL').get().n;
      const drafts = db.prepare(`SELECT draft.id,draft.anchor_id,draft.archived_at,anchor.brand,anchor.model
        FROM quote_model_drafts draft JOIN quote_catalog anchor ON anchor.id=draft.anchor_id
        WHERE draft.published_quote_ids IS NULL ORDER BY draft.archived_at DESC,draft.rowid DESC LIMIT 30 OFFSET ?`).all(offset);
      const at = now();
      return { count, drafts: drafts.map(draft => ({ id: draft.id, brand: draft.brand, model: draft.model,
        archivedAt: draft.archived_at || null, quotes: draftRows.all(draft.anchor_id).map(row => publicQuote(row, at)) })) };
    });
  }
  function archiveModel(user, id, body, key) {
    knownFields(body, []);
    if (key !== undefined && (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(key))) {
      reject(400, 'IDEMPOTENCY_KEY_REQUIRED', '移入草稿箱的操作凭据无效，请刷新后重试');
    }
    const route = '/api/v1/admin/quotes/' + id + '/model';
    return tx(() => {
      if (key) {
        const saved = db.prepare('SELECT response FROM quote_idempotency WHERE user_id=? AND route=? AND key=?').get(user.id, route, key);
        if (saved) return JSON.parse(saved.response);
      }
      const archived = db.prepare('SELECT anchor_id FROM quote_archive WHERE quote_id=?').get(id);
      const at = now();
      let rows;
      if (archived) rows = draftRows.all(archived.anchor_id);
      else {
        const anchor = quoteById(id);
        rows = db.prepare(`SELECT c.* FROM quote_catalog AS c WHERE c.brand=? AND c.model=?
          AND NOT EXISTS (SELECT 1 FROM quote_archive AS a WHERE a.quote_id=c.id) ORDER BY c.id`).all(anchor.brand, anchor.model);
        db.prepare('INSERT INTO quote_model_drafts(id,anchor_id,archived_at) VALUES(?,?,?)').run('draft_' + randomUUID(), id, at);
        const archive = db.prepare('INSERT INTO quote_archive(quote_id,anchor_id) VALUES(?,?)');
        const audit = db.prepare('INSERT INTO quote_audit(quote_id,actor_id,created_at,before_json,after_json,changed_fields) VALUES(?,?,?,?,?,?)');
        for (const row of rows) {
          const before = publicQuote(row, at);
          archive.run(row.id, id);
          audit.run(row.id, user.id, at, JSON.stringify(before), JSON.stringify({ ...before, archived: true }), '["archived"]');
        }
      }
      const result = { archived: true, quoteIds: rows.map(row => row.id) };
      if (key) db.prepare('INSERT INTO quote_idempotency VALUES(?,?,?,?,?,?)').run(user.id, route, key, sha('{}'), JSON.stringify(result), at);
      return result;
    });
  }
  function publishDraft(user, id, body) {
    knownFields(body, []);
    return tx(() => {
      const draft = db.prepare(`SELECT draft.*,anchor.brand,anchor.model FROM quote_model_drafts draft
        JOIN quote_catalog anchor ON anchor.id=draft.anchor_id WHERE draft.id=?`).get(id);
      if (!draft) reject(404, 'DRAFT_NOT_FOUND', '未找到该型号草稿，请刷新草稿箱');
      if (draft.published_quote_ids !== null) return { published: true, quoteIds: JSON.parse(draft.published_quote_ids) };
      const rows = draftRows.all(draft.anchor_id);
      if (!rows.length) reject(409, 'DRAFT_EMPTY', '该草稿没有可发布的报价，请刷新草稿箱');
      const active = activeCatalog().filter(row => identityPart(row.brand) === identityPart(draft.brand) && identityPart(row.model) === identityPart(draft.model));
      const activeSKUs = new Set(active.map(row => quoteIdentity({ ...row, conditions: JSON.parse(row.conditions) })));
      if (active.some(row => row.brand !== draft.brand || row.model !== draft.model) ||
          rows.some(row => activeSKUs.has(quoteIdentity({ ...row, conditions: JSON.parse(row.conditions) })))) {
        reject(409, 'DRAFT_MODEL_ALREADY_ACTIVE', '当前报价中已有同品牌型号的相同规格及收货条件，或该型号用了不同写法。请先处理当前报价再发布草稿');
      }
      const at = now();
      const audit = db.prepare('INSERT INTO quote_audit(quote_id,actor_id,created_at,before_json,after_json,changed_fields) VALUES(?,?,?,?,?,?)');
      for (const row of rows) {
        const before = { ...publicQuote(row, at), archived: true };
        const after = { ...before, version: before.version + 1, archived: false };
        audit.run(row.id, user.id, at, JSON.stringify(before), JSON.stringify(after), '["published"]');
      }
      // Invalidate pre-archive editors without rewriting either quote clock or price history.
      db.prepare(`UPDATE quote_catalog SET version=version+1 WHERE id IN
        (SELECT quote_id FROM quote_archive WHERE anchor_id=?)`).run(draft.anchor_id);
      db.prepare('DELETE FROM quote_archive WHERE anchor_id=?').run(draft.anchor_id);
      const quoteIds = rows.map(row => row.id);
      db.prepare('UPDATE quote_model_drafts SET published_quote_ids=? WHERE id=?').run(JSON.stringify(quoteIds), id);
      return { published: true, quoteIds };
    });
  }
  function adminDispatch(request, method, path, body, headers, query) {
    const identify = permission => adminActor(request.adminUser, permission);
    if (path === '/api/v1/admin/board' && method === 'GET') return result(200, board(() => identify('quotes')));
    if (path === '/api/v1/admin/quotes' && method === 'POST') return result(200, createQuote(identify('quotes'), body, headers['idempotency-key']));
    const quote = /^\/api\/v1\/admin\/quotes\/([A-Za-z0-9_-]{1,128})(\/(?:history|model))?$/.exec(path);
    if (quote) {
      const actor = identify('quotes');
      if (method === 'PATCH' && !quote[2]) return result(200, patchQuote(actor, quote[1], body, headers['idempotency-key']));
      if (method === 'DELETE' && quote[2] === '/model') return result(200, archiveModel(actor, quote[1], body, headers['idempotency-key']));
      if (method === 'GET' && quote[2] === '/history') return result(200, adminQuoteHistory(quote[1], query));
    }
    if (path === '/api/v1/admin/drafts' && method === 'GET') {
      identify('quotes');
      return result(200, listDrafts(query));
    }
    const draft = /^\/api\/v1\/admin\/drafts\/([A-Za-z0-9_-]{1,128})\/publish$/.exec(path);
    if (draft && method === 'POST') return result(200, publishDraft(identify('quotes'), draft[1], body));
    if (path === '/api/v1/admin/home-content') {
      const actor = identify('content');
      if (method === 'GET') return result(200, homeContent());
      if (method === 'PUT') return result(200, saveHomeContent(actor, body));
    }
    if (path === '/api/v1/admin/contacts') {
      const actor = identify('quotes');
      if (method === 'GET') return result(200, adminContacts());
      if (method === 'PUT') return result(200, saveContacts(actor, body));
    }
    if (path === '/api/v1/admin/users' && method === 'GET') {
      identify('users');
      return result(200, readTx(() => access.users(query)));
    }
    const user = /^\/api\/v1\/admin\/users\/([A-Za-z0-9_-]{1,128})$/.exec(path);
    if (user) {
      const actor = identify('users');
      if (method === 'PATCH') return result(200, access.adminDecision(actor, user[1], body));
      if (method === 'GET') return result(200, readTx(() => access.userDetails(user[1])));
    }
    if (path === '/api/v1/admin/presence' && method === 'GET') {
      identify('presence');
      return result(200, access.activeUsers(query));
    }
    if (path === '/api/v1/admin/audit' && method === 'GET') {
      identify('audit');
      return result(200, readTx(() => access.auditLog(query)));
    }
    if (path === '/api/v1/admin/settings') {
      const actor = identify('settings');
      if (method === 'GET') return result(200, access.activitySettings());
      if (method === 'PATCH') return result(200, access.updateSettings(actor, body));
    }
    return null;
  }
  async function dispatch(request) {
    try {
      const method = request.method || 'GET', url = new URL(request.path || '/', 'http://localhost');
      const path = url.pathname.replace(/\/$/, ''), body = request.body ?? {};
      const headers = Object.fromEntries(Object.entries(request.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
      if (method === 'GET' && ['/api/v1/health', '/health'].includes(path)) return result(200, { ok: true, mode: 'quotes', version: '0.9.7', externalBusinessSync: false });
      if (method === 'GET' && path === '/api/v1/home-content') {
        const content = homeContent();
        return result(200, { ...content, banners: content.banners.filter(banner => banner.enabled) });
      }
      if (path.startsWith('/api/v1/admin/')) {
        const reply = adminDispatch(request, method, path, body, headers, url.searchParams);
        if (reply) return reply;
      }
      if (method === 'POST' && path === '/api/v1/auth/wechat') return await login(body, request.ip);
      if (method === 'POST' && path === '/api/v1/auth/session') {
        knownFields(body, []);
        return result(200, tx(() => {
          const session = auth(headers);
          let expiresAt = session.expiresAt;
          if (Date.parse(expiresAt) - clock() <= 15 * 24 * 3600000) {
            expiresAt = new Date(clock() + 30 * 24 * 3600000).toISOString();
            db.prepare('UPDATE quote_sessions SET expires_at=max(expires_at,?) WHERE token_hash=?').run(expiresAt, session.tokenHash);
          }
          return { expiresAt, user: { id: session.user.id } };
        }));
      }
      if (method === 'POST' && path === '/api/v1/auth/logout') { const { tokenHash } = auth(headers); db.prepare('DELETE FROM quote_sessions WHERE token_hash=?').run(tokenHash); return result(200, { ok: true }); }
      if (path === '/api/v1/me' && method === 'GET') return result(200, readTx(() => me(auth(headers).user.id)));
      if (path === '/api/v1/me/profile' && method === 'POST') {
        const { user } = auth(headers);
        access.saveNickname(user.id, body);
        return result(200, me(user.id));
      }
      if (path === '/api/v1/me/avatar' && method === 'POST') {
        const { user } = auth(headers);
        access.saveAvatar(user.id, body);
        return result(200, me(user.id));
      }
      if (path === '/api/v1/me/phone' && method === 'POST') {
        const session = auth(headers);
        await access.savePhone(session, body, () => auth(headers));
        return result(200, me(session.user.id));
      }
      if (path === '/api/v1/me/apply' && method === 'POST') {
        const { user } = auth(headers);
        access.apply(user.id, body);
        return result(200, me(user.id));
      }
      if (path === '/api/v1/me/presence' && method === 'POST') return result(200, access.presence(auth(headers), body));
      if (method === 'GET' && path === '/api/v1/quote-board') return result(200, board(() => approvedUser(headers), true));
      const match = /^\/api\/v1\/quote-board\/([A-Za-z0-9_-]{1,128})(\/history)?$/.exec(path);
      if (match && method === 'GET') {
        if (match[2]) return result(200, history(match[1], () => approvedUser(headers)));
        return result(200, readTx(() => {
          approvedUser(headers);
          return { quote: customerQuote(publicQuote(quoteById(match[1]))) };
        }));
      }
      // Legacy transaction/profile/upload/synchronization routes are not registered in this service.
      return result(404, { error: { code: 'NOT_FOUND', message: '该功能不属于当前收货报价服务' } });
    } catch (error) {
      if (error instanceof QuoteError || error instanceof WechatProviderError) return result(error.status, { error: { code: error.code, message: error.message, ...(error.extra || {}) } });
      options.onError?.({ code: 'QUOTE_SERVICE_ERROR' });
      return result(500, { error: { code: 'INTERNAL_ERROR', message: '报价服务暂时无法完成操作，请稍后重试' } });
    }
  }
  return { dispatch, isVerifiedAdmin, openAdminAccounts, close: () => { clearInterval(cleanupTimer); db.close(); } };
}
