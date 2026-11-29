import { createHash, randomBytes, scryptSync, timingSafeEqual, scrypt } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';

export const OWNER_BOOTSTRAP_PERMISSIONS = Object.freeze(['quotes', 'users', 'presence', 'settings', 'audit']);
export const ADMIN_PERMISSIONS = Object.freeze([...OWNER_BOOTSTRAP_PERMISSIONS, 'content']);
const COOKIE = 'lc_quote_admin';
const HASH_PATTERN = /^scrypt:([a-f0-9]{32}):([a-f0-9]{128})$/;
const HASH_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const hashAsync = promisify(scrypt);
const digest = token => createHash('sha256').update(token).digest('hex');
const accountName = /^[a-z0-9][a-z0-9_.-]{2,63}$/;
const validId = /^[A-Za-z0-9_-]{1,128}$/;
const publicAccount = ({ username, userId, permissions }) => ({ username, userId, permissions });
const namedAccount = account => ({ ...publicAccount(account), displayName: account.displayName });
const rosterAccount = ({ revision, enabled, canManageAccounts, ...account }) => ({ ...namedAccount(account), revision, enabled, canManageAccounts });
const validPassword = password => typeof password === 'string' && password.length >= 18 && password.length <= 128;
const passwordHash = (salt, key) => 'scrypt:' + salt.toString('hex') + ':' + key.toString('hex');

export class QuoteAdminAuthError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
function reject(status, code, message) { throw new QuoteAdminAuthError(status, code, message); }
function unauthorized() { reject(401, 'ADMIN_UNAUTHORIZED', '后台会话已失效，请重新登录'); }
function validateFields(body, fields) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) {
    reject(400, 'INVALID_INPUT', '请求包含不支持的字段');
  }
}
function requireAdminPermissions(permissions) {
  if (!Array.isArray(permissions) || !permissions.length || permissions.length > ADMIN_PERMISSIONS.length ||
      new Set(permissions).size !== permissions.length || permissions.some(scope => !ADMIN_PERMISSIONS.includes(scope))) {
    reject(400, 'INVALID_INPUT', '请选择至少一项有效的管理员权限');
  }
}
function requireAdminDisplayName(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(value)) {
    reject(400, 'INVALID_INPUT', '请填写有效的姓名');
  }
  const name = value.trim();
  if (!name || [...name].length > 32) reject(400, 'INVALID_INPUT', '姓名须为 1 至 32 个字符');
  return name;
}

export function hashAdminPassword(password) {
  if (!validPassword(password)) throw new Error('管理员密码应为 18 至 128 个字符');
  const salt = randomBytes(16);
  return passwordHash(salt, scryptSync(password, salt, 64, HASH_OPTIONS));
}

export function readAdminAccounts(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 65536) throw new Error('管理员配置须为私有普通文件（0600 或 0400）');
  const accounts = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(accounts) || !accounts.length || accounts.length > 100) throw new Error('管理员配置账号列表无效');
  const names = new Set(), ids = new Set();
  for (const account of accounts) {
    if (!account || Object.keys(account).some(key => !['username', 'userId', 'passwordHash', 'permissions'].includes(key)) ||
        typeof account.username !== 'string' || !accountName.test(account.username) || typeof account.userId !== 'string' || !validId.test(account.userId) || typeof account.passwordHash !== 'string' || !HASH_PATTERN.test(account.passwordHash) ||
        !Array.isArray(account.permissions) || !account.permissions.length ||
        account.permissions.some(p => !ADMIN_PERMISSIONS.includes(p)) || new Set(account.permissions).size !== account.permissions.length || names.has(account.username) || ids.has(account.userId)) {
      throw new Error('管理员账号、权限或密码摘要配置无效');
    }
    names.add(account.username); ids.add(account.userId);
  }
  return accounts;
}

export function createQuoteAdminAuth({ origin, accounts = [], accountStore, isVerifiedAdmin, clock = Date.now }) {
  const url = new URL(origin);
  const secure = url.protocol === 'https:';
  if (url.origin !== origin || (!secure && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('后台来源须为确定的 HTTPS origin，本地仅允许回环地址');
  }
  const staticAccounts = accounts.map(account => ({ ...account, revision: 1, enabled: true, canManageAccounts: false }));
  const store = accountStore || {
    byUsername: username => staticAccounts.find(account => account.username === username),
    byId: userId => staticAccounts.find(account => account.userId === userId)
  };
  const dummyHash = passwordHash(randomBytes(16), randomBytes(64));
  const memorySessions = new Map();
  const sessions = store.sessions || {
    get: key => memorySessions.get(key),
    delete: key => memorySessions.delete(key),
    extend(key, until, now) {
      const session = memorySessions.get(key);
      if (!session || session.until <= now) return null;
      const renewed = Math.max(session.until, until);
      memorySessions.set(key, { ...session, until: renewed });
      return renewed;
    },
    issue(key, session, previousKey, now) {
      prune(memorySessions, now);
      if (previousKey) memorySessions.delete(previousKey);
      if (memorySessions.size >= 1000) return false;
      memorySessions.set(key, session);
      return true;
    }
  };
  const attempts = new Map();
  const lifetime = 7 * 24 * 3600;
  let activeVerifications = 0;
  const issueCookie = (token, maxAge) =>
    COOKIE + '=' + token + '; Max-Age=' + maxAge + '; Path=/api/v1/admin; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : '');
  const cookieToken = headers => {
    const tokens = String(headers.cookie || '').split(';').map(piece => piece.trim()).filter(piece => piece.startsWith(COOKIE + '='));
    const token = tokens.length === 1 ? tokens[0].slice(COOKIE.length + 1) : '';
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  };
  const cookieKey = headers => { const token = cookieToken(headers); return token && digest(token); };
  const prune = (entries, now) => {
    for (const [key, entry] of entries) if (entry.until <= now) entries.delete(key);
  };
  function sessionAccount(headers) {
    const key = cookieKey(headers);
    const session = key && sessions.get(key);
    if (!session) return null;
    const account = store.byId(session.userId);
    if (session.until <= clock() || !account?.enabled || account.revision !== session.revision || !isVerifiedAdmin(session.userId)) {
      sessions.delete(key);
      return null;
    }
    return account;
  }
  function limitAttempts(keys, now) {
    prune(attempts, now);
    if (attempts.size >= 4096 || activeVerifications >= 4 || keys.some((key, index) => (attempts.get(key)?.count || 0) >= (index ? 12 : 20))) return false;
    for (const key of keys) {
      const entry = attempts.get(key) || { until: now + 10 * 60 * 1000, count: 0 };
      attempts.set(key, { count: entry.count + 1, until: entry.until });
    }
    return true;
  }
  async function deriveKey(password, salt) {
    activeVerifications++;
    try { return await hashAsync(password, salt, 64, HASH_OPTIONS); }
    finally { activeVerifications--; }
  }
  async function verify(password, encodedHash) {
    const [, salt, hash] = HASH_PATTERN.exec(encodedHash);
    return timingSafeEqual(await deriveKey(password, Buffer.from(salt, 'hex')), Buffer.from(hash, 'hex'));
  }
  function stillCurrent(headers, expected) {
    const latest = sessionAccount(headers);
    if (!latest || latest.userId !== expected.userId || latest.revision !== expected.revision) unauthorized();
  }
  async function confirmPassword(headers, current, password, ip) {
    if (typeof password !== 'string' || !password || password.length > 128) reject(400, 'INVALID_INPUT', '请输入当前密码');
    const keys = ['change-ip:' + ip, 'change-account:' + current.userId];
    if (!limitAttempts(keys, clock())) reject(429, 'ADMIN_RATE_LIMITED', '验证尝试过多，请稍后重试');
    if (!await verify(password, current.passwordHash)) reject(403, 'ADMIN_CURRENT_PASSWORD_INVALID', '当前密码不正确');
    stillCurrent(headers, current);
    for (const key of keys) attempts.delete(key);
  }
  async function encodePassword(password) {
    const salt = randomBytes(16);
    return passwordHash(salt, await deriveKey(password, salt));
  }
  function requireAccountOwner(headers) {
    const current = sessionAccount(headers);
    if (!current) unauthorized();
    if (!current.canManageAccounts) reject(403, 'ADMIN_PERMISSION_REQUIRED', '当前账号没有管理其他管理员的权限');
    return current;
  }
  return {
    origin,
    identity(headers) {
      const current = sessionAccount(headers);
      return current && publicAccount(current);
    },
    accountDetails(headers) {
      const current = sessionAccount(headers);
      if (!current) unauthorized();
      return { account: publicAccount(current), canManageAccounts: current.canManageAccounts };
    },
    renew(headers) {
      if (!sessionAccount(headers)) return null;
      const token = cookieToken(headers);
      const at = clock();
      const key = digest(token);
      const session = sessions.get(key);
      if (!session || session.until <= at) return null;
      // Extend at most once per half-lifetime. Polling must not write every 15 seconds.
      const until = session.until - at <= lifetime * 500
        ? sessions.extend(key, at + lifetime * 1000, at) : session.until;
      return until ? issueCookie(token, Math.max(1, Math.floor((until - at) / 1000))) : null;
    },
    async updateAccount(headers, body, ip) {
      const current = sessionAccount(headers);
      if (!current) unauthorized();
      if (!accountStore) reject(503, 'ADMIN_ACCOUNTS_UNAVAILABLE', '网页账号管理尚未启用');
      validateFields(body, ['currentPassword', 'username', 'newPassword']);
      const username = Object.hasOwn(body, 'username') ? body.username : current.username;
      if (typeof username !== 'string' || !accountName.test(username)) reject(400, 'INVALID_INPUT', '登录名须为 3 至 64 位小写字母、数字、点、下划线或短横线，并以字母或数字开头');
      const changesPassword = Object.hasOwn(body, 'newPassword');
      if (changesPassword && !validPassword(body.newPassword)) reject(400, 'INVALID_INPUT', '新密码须为 18 至 128 个字符');
      if (changesPassword && body.newPassword === body.currentPassword) reject(400, 'INVALID_INPUT', '新密码须与当前密码不同');
      if (username === current.username && !changesPassword) reject(400, 'INVALID_INPUT', '请修改登录名或密码');
      await confirmPassword(headers, current, body.currentPassword, ip);
      const encoded = changesPassword ? await encodePassword(body.newPassword) : current.passwordHash;
      stillCurrent(headers, current);
      const account = store.update(current, username, encoded);
      return { account: publicAccount(account), cookie: issueCookie('', 0) };
    },
    async createAccount(headers, body, ip) {
      const current = requireAccountOwner(headers);
      validateFields(body, ['currentPassword', 'userId', 'username', 'displayName', 'password', 'permissions']);
      const { userId, username, password, permissions } = body;
      const displayName = requireAdminDisplayName(body.displayName);
      if (typeof userId !== 'string' || !validId.test(userId)) reject(400, 'INVALID_INPUT', '请填写有效的内部用户 ID');
      if (typeof username !== 'string' || !accountName.test(username)) reject(400, 'INVALID_INPUT', '登录名须为 3 至 64 位小写字母、数字、点、下划线或短横线，并以字母或数字开头');
      if (!validPassword(password)) reject(400, 'INVALID_INPUT', '初始密码须为 18 至 128 个字符');
      requireAdminPermissions(permissions);
      if (password === body.currentPassword) reject(400, 'INVALID_INPUT', '初始密码须与当前账号密码不同');
      await confirmPassword(headers, current, body.currentPassword, ip);
      const encoded = await encodePassword(password);
      stillCurrent(headers, current);
      return { account: namedAccount(store.create(current, { userId, username, displayName, passwordHash: encoded, permissions })) };
    },
    listAccounts(headers) {
      const current = requireAccountOwner(headers);
      return { accounts: store.list(current).map(rosterAccount) };
    },
    async manageAccount(headers, userId, body, ip) {
      const current = requireAccountOwner(headers);
      validateFields(body, ['currentPassword', 'revision', 'permissions', 'enabled', 'permissionSchema']);
      if (body.permissionSchema !== undefined && body.permissionSchema !== 2) reject(400, 'INVALID_INPUT', '权限表版本无效');
      const { revision, permissions, enabled } = body;
      if (!Number.isSafeInteger(revision) || revision < 1 || typeof enabled !== 'boolean') {
        reject(400, 'INVALID_INPUT', '待修改账号的版本或状态无效，请重新加载后再试');
      }
      requireAdminPermissions(permissions);
      await confirmPassword(headers, current, body.currentPassword, ip);
      return { account: rosterAccount(store.manage(current, userId, { revision, permissions, enabled, permissionSchema: body.permissionSchema })) };
    },
    async updateAccountName(headers, userId, body, ip) {
      const current = requireAccountOwner(headers);
      validateFields(body, ['currentPassword', 'displayName', 'previousDisplayName']);
      const displayName = requireAdminDisplayName(body.displayName);
      const { previousDisplayName } = body;
      if (typeof previousDisplayName !== 'string' || [...previousDisplayName].length > 32) {
        reject(400, 'INVALID_INPUT', '旧姓名无效，请刷新后重试');
      }
      await confirmPassword(headers, current, body.currentPassword, ip);
      return { account: rosterAccount(store.setDisplayName(current, userId, { displayName, previousDisplayName })) };
    },
    async login(body, ip, headers) {
      const now = clock();
      const valid = body && typeof body === 'object' && !Array.isArray(body) &&
        Object.keys(body).every(key => ['username', 'password'].includes(key)) &&
        typeof body.username === 'string' && accountName.test(body.username) &&
        typeof body.password === 'string' && body.password.length <= 128 && body.password.length > 0;
      const account = valid ? store.byUsername(body.username) : null;
      const keys = ['ip:' + ip, ...(account ? ['account:' + account.userId] : [])];
      if (!limitAttempts(keys, now)) return { status: 429 };
      if (!valid || !await verify(body.password, account?.passwordHash || dummyHash) || !account?.enabled ||
          store.byId(account.userId)?.revision !== account.revision || !isVerifiedAdmin(account.userId)) return { status: 401 };
      attempts.delete(keys[1]);
      const previousKey = cookieKey(headers);
      const token = randomBytes(32).toString('base64url');
      if (!sessions.issue(digest(token), { userId: account.userId, revision: account.revision, until: now + lifetime * 1000 }, previousKey, now)) return { status: 429 };
      return { status: 200, admin: publicAccount(account), cookie: issueCookie(token, lifetime) };
    },
    logout(headers) {
      const key = cookieKey(headers);
      if (key) sessions.delete(key);
      return issueCookie('', 0);
    }
  };
}
