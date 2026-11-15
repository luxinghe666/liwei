#!/usr/bin/env node
// Provisions web login only for an existing, WeChat-verified quote administrator.
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { ADMIN_PERMISSIONS, hashAdminPassword, readAdminAccounts } from '../backend/quote-admin-auth.mjs';

function verifyLegacyAdmin(db, appId, userId) {
  const row = db.prepare('SELECT u.roles FROM users u JOIN wechat_identities w ON w.user_id=u.id WHERE u.id=? AND w.app_id=?').get(userId, appId);
  if (!row || !JSON.parse(row.roles).includes('admin')) throw new Error('只能为该 AppID 下已有微信核验身份且拥有管理员角色的账号配置登录');
}

function provisionMigratedAccount(database, appId, record, writeHandoff, handoffPath) {
  const db = new DatabaseSync(database);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;');
    let wroteHandoff = false;
    try {
      verifyLegacyAdmin(db, appId, record.userId);
      const prior = db.prepare('SELECT username FROM quote_admin_accounts WHERE user_id=?').get(record.userId);
      const used = db.prepare('SELECT user_id FROM quote_admin_accounts WHERE username=?').get(record.username);
      if ((prior && prior.username !== record.username) || (used && used.user_id !== record.userId)) throw new Error('登录名与现存管理员绑定冲突');
      db.prepare(`INSERT INTO quote_admin_accounts(user_id,username,password_hash,permissions,revision,can_manage_accounts,legacy_role_required)
        VALUES(?,?,?,?,1,0,1) ON CONFLICT(user_id) DO UPDATE SET password_hash=excluded.password_hash,
        permissions=excluded.permissions,revision=quote_admin_accounts.revision+1`)
        .run(record.userId, record.username, record.passwordHash, JSON.stringify(record.permissions));
      writeHandoff();
      wroteHandoff = true;
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      if (wroteHandoff) unlinkSync(handoffPath);
      throw error;
    }
  } finally { db.close(); }
}

function main() {
  const [database, appId, userId, username, configPath, handoffPath, scopes] = process.argv.slice(2);
  const targets = [configPath, handoffPath];
  if (process.argv.length !== 9 || ![database, ...targets].every(v => v && isAbsolute(v)) ||
      new Set([database, ...targets].map(v => resolve(v))).size !== 3 ||
      !/^wx[0-9a-f]{16}$/.test(appId) || !/^[a-z0-9][a-z0-9_.-]{2,63}$/.test(username) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(userId)) {
    throw new Error('Usage: node scripts/provision-quote-admin.mjs ABS_DB APP_ID VERIFIED_USER_ID LOGIN_NAME ABS_CONFIG ABS_NEW_HANDOFF quotes,users,presence,settings,audit');
  }
  for (const path of targets) {
    const directory = lstatSync(dirname(path));
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) throw new Error('账号配置和交接文件请放在代码仓库外的私有目录（0700）');
  }
  if (existsSync(handoffPath)) throw new Error('交接文件已存在，请指定一个新文件路径');
  const permissions = scopes.split(',');
  if (new Set(permissions).size !== permissions.length || permissions.some(value => !ADMIN_PERMISSIONS.includes(value))) throw new Error('管理员权限列表无效');
  const db = new DatabaseSync(database, { readOnly: true });
  let migrated;
  try {
    verifyLegacyAdmin(db, appId, userId);
    migrated = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='quote_settings'").get() &&
      db.prepare("SELECT 1 FROM quote_settings WHERE key='admin-accounts-initialized'").get();
  } finally { db.close(); }

  const password = randomBytes(27).toString('base64url');
  const record = { username, userId, permissions, passwordHash: hashAdminPassword(password) };
  const writeHandoff = () => writeFileSync(handoffPath, JSON.stringify({ username, password }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  if (migrated) {
    provisionMigratedAccount(database, appId, record, writeHandoff, handoffPath);
    console.log('已更新报价库中的网页登录账号和一次性交接文件。安全交接后删除明文文件。');
    return;
  }
  const accounts = existsSync(configPath) ? readAdminAccounts(configPath) : [];
  if (accounts.some(account => account.userId === userId && account.username !== username || account.username === username && account.userId !== userId)) {
    throw new Error('登录名与现存管理员绑定冲突');
  }
  const pending = configPath + '.' + randomBytes(8).toString('hex') + '.tmp';
  writeFileSync(pending, JSON.stringify([...accounts.filter(account => account.userId !== userId), record], null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  let wroteHandoff = false;
  try {
    writeHandoff();
    wroteHandoff = true;
    renameSync(pending, configPath);
  } catch (error) {
    unlinkSync(pending);
    if (wroteHandoff) unlinkSync(handoffPath);
    throw error;
  }
  console.log('已写入私有配置和一次性交接文件。安全交接后删除明文文件，完成配置后重启独立报价服务。');
}
try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
