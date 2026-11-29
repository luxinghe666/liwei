import http from 'node:http';
import { isIP } from 'node:net';
import { resolve, isAbsolute } from 'node:path';
import { existsSync, lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { wechatConfigFromEnv } from './wechat.mjs';
import { createQuoteService, QuoteError } from './quote-service.mjs';
import { createQuoteAdminAuth, QuoteAdminAuthError, readAdminAccounts } from './quote-admin-auth.mjs';

import { adminWebAssets } from './quote-web-assets.mjs';

const staticSecurity = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY'
};
const jsonError = (code, message) => ({ error: { code, message } });

const normalizedIP = ip => ip?.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip || '';
export function validateQuoteEnvironment(env = process.env) {
  const external = Object.entries(env).some(([key, value]) => /^(?:LC_ERP_|ERP_|WPS_|LC_WPS_|ASIGN_|AIQIAN_|AISIGN_|AI_SIGN_|LC_AISIGN_|LC_SIGNING_|WEWORK_|WECOM_|LC_WECOM_)/.test(key) && String(value || '').trim());
  if (external) throw new Error('纯报价模式须移除 ERP、企业微信、WPS 与爱签的运行配置；禁止启动遗留同步');
  if (env.LC_BUSINESS_MODE && env.LC_BUSINESS_MODE !== 'quotes') throw new Error('纯报价服务 LC_BUSINESS_MODE 须为 quotes');
  if (env.LC_REVIEW_MODE || env.ALLOW_DEMO_LAN === '1') throw new Error('纯报价正式入口不支持审核角色切换或演示登录');
  if (Boolean(env.LC_ADMIN_ORIGIN) !== Boolean(env.LC_ADMIN_ACCOUNTS_FILE)) {
    throw new Error('管理员来源及私有账号文件须同时配置');
  }
  if (env.NODE_ENV === 'production') {
    if (!env.LC_ADMIN_ORIGIN?.startsWith('https://') || !isAbsolute(env.LC_ADMIN_ACCOUNTS_FILE || '')) {
      throw new Error('正式网页后台须配置 HTTPS 来源及私有管理员账号文件绝对路径');
    }
    if (!isAbsolute(env.LC_DATA_DIR || '') || env.DB_PATH || env.FILES_DIR || env.LC_DATA_DIR.split('/').includes('.local-data') || existsSync(resolve(env.LC_DATA_DIR, 'LOCAL-TEST-ONLY.json')))
      throw new Error('正式报价服务须使用明确的持久化业务目录，不得把隔离测试库作为正式库');
    const db = lstatSync(resolve(env.LC_DATA_DIR, 'longcheng.sqlite'), { throwIfNoEntry: false });
    if (!db?.isFile() || db.size === 0) throw new Error('未找到原业务库，须先备份并完成报价迁移，不创建空库替代');
    if (existsSync(resolve(env.LC_DATA_DIR, 'longcheng.sqlite.preview.json')))
      throw new Error('迁移预演库不得直接用作正式库，请在备份后的正式库执行经确认的迁移');
    if (!/^wx[0-9a-f]{16}$/.test(env.WX_APP_ID || '') || !env.WX_APP_SECRET?.trim()) throw new Error('请在服务端配置正式微信 AppID 和 AppSecret');
    const existing = new DatabaseSync(resolve(env.LC_DATA_DIR, 'longcheng.sqlite'), { readOnly: true });
    try {
      const names = new Set(existing.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
      if (!names.has('quote_catalog') || !names.has('quote_price_events')) throw new Error('正式库尚未完成报价迁移；请先备份并核对迁移，不以空报价库启动');
    } finally { existing.close(); }
  }
}
export function createQuoteHttpServer(service, { allowedOrigins = [], trustedProxyIPs = [], adminAuth } = {}) {
  if (trustedProxyIPs.some(ip => !isIP(ip))) throw new Error('TRUSTED_PROXY_IPS 必须是明确 IP 地址');
  const origins = new Set(allowedOrigins), proxies = new Set(trustedProxyIPs.map(normalizedIP));
  const server = http.createServer(async (req, res) => {
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    const send = (status, body, extra = {}) => { res.writeHead(status, { ...headers, ...extra }); res.end(body === undefined ? undefined : JSON.stringify(body)); };
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) return send(400, jsonError('INVALID_PATH', '路径无效'));
      const { pathname } = new URL(req.url, 'http://localhost');
      if (pathname === '/admin' || pathname.startsWith('/admin/')) {
        if (!adminAuth || !['GET', 'HEAD'].includes(req.method)) return send(404, jsonError('NOT_FOUND', '页面不存在'));
        if (pathname === '/admin') return send(308, undefined, { location: '/admin/' });
        const asset = adminWebAssets.get(pathname);
        if (!asset) return send(404, jsonError('NOT_FOUND', '页面不存在'));
        const [file, type] = asset;
        const content = await readFile(new URL('../' + file, import.meta.url));
        res.writeHead(200, { ...headers, ...staticSecurity, 'content-type': type, 'content-length': content.byteLength });
        return res.end(req.method === 'HEAD' ? undefined : content);
      }
      const origin = req.headers.origin;
      const adminRoute = pathname === '/api/v1/admin' || pathname.startsWith('/api/v1/admin/');
      const mutation = !['GET', 'HEAD'].includes(req.method);
      const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].toLowerCase().trim();
      const adminLogin = req.method === 'POST' && pathname === '/api/v1/admin/login';
      const adminLogout = req.method === 'POST' && pathname === '/api/v1/admin/logout';
      let adminUser;
      if (adminRoute) {
        if (!adminAuth) return send(404, jsonError('NOT_FOUND', '管理后台尚未启用'));
        if ((origin && origin !== adminAuth.origin) || (mutation && origin !== adminAuth.origin)) {
          return send(403, jsonError('ADMIN_ORIGIN_FORBIDDEN', '请从管理后台页面发起操作'));
        }
        if (mutation && contentType !== 'application/json') return send(415, jsonError('UNSUPPORTED_MEDIA_TYPE', '请使用 JSON 请求'));
        if (!adminLogin && !adminLogout) {
          adminUser = adminAuth.identity(req.headers);
          if (!adminUser) return send(401, jsonError('ADMIN_UNAUTHORIZED', '请先登录网页管理后台'));
          const renewedCookie = adminAuth.renew(req.headers);
          if (!renewedCookie) return send(401, jsonError('ADMIN_UNAUTHORIZED', '后台会话已失效，请重新登录'));
          headers['set-cookie'] = renewedCookie;
        }
      } else {
        if (origin && origins.has(origin)) Object.assign(headers, { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-headers': 'Authorization,Content-Type,Idempotency-Key', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS' });
        if (req.method === 'OPTIONS') return send(origin && !origins.has(origin) ? 403 : 204);
      }
      let limit = 16384;
      if (pathname.replace(/\/$/, '') === '/api/v1/me/avatar' && req.method === 'POST') limit = 384 * 1024;
      if (pathname.replace(/\/$/, '') === '/api/v1/admin/contacts' && req.method === 'PUT' && adminUser.permissions.includes('quotes')) limit = 2 * 1024 * 1024;
      if (pathname.replace(/\/$/, '') === '/api/v1/admin/home-content' && req.method === 'PUT' && adminUser.permissions.includes('content')) limit = 64 * 1024;
      if (Number(req.headers['content-length']) > limit) return send(413, jsonError('BODY_TOO_LARGE', '请求体过大'), { connection: 'close' });
      let length = 0;
      const chunks = [];
      for await (const chunk of req) {
        length += chunk.length;
        if (length > limit) return send(413, jsonError('BODY_TOO_LARGE', '请求体过大'), { connection: 'close' });
        chunks.push(chunk);
      }
      let body = {};
      if (length) {
        if (contentType !== 'application/json') return send(415, jsonError('UNSUPPORTED_MEDIA_TYPE', '请使用 JSON 请求'));
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return send(400, jsonError('INVALID_JSON', '请求格式无效')); }
      }
      const peer = normalizedIP(req.socket.remoteAddress), forwarded = req.headers['x-forwarded-for'];
      const ip = proxies.has(peer) && typeof forwarded === 'string' && isIP(forwarded.trim()) ? normalizedIP(forwarded.trim()) : peer;
      if (adminRoute) {
        if (mutation && adminUser) {
          adminUser = adminAuth.identity(req.headers);
          if (!adminUser) return send(401, jsonError('ADMIN_UNAUTHORIZED', '请先登录网页管理后台'));
        }
        if (adminLogin) {
          const auth = await adminAuth.login(body, ip, req.headers);
          if (auth.status === 200) return send(200, { admin: auth.admin }, { 'set-cookie': auth.cookie });
          if (auth.status === 429) return send(429, jsonError('ADMIN_RATE_LIMITED', '登录尝试过多，请稍后重试'));
          return send(401, jsonError('ADMIN_LOGIN_FAILED', '登录未通过，请核对账号、密码及后台授权'));
        }
        if (adminLogout) return send(200, { ok: true }, { 'set-cookie': adminAuth.logout(req.headers) });
        if (req.method === 'GET' && pathname === '/api/v1/admin/session') return send(200, { admin: adminUser });
        if (pathname === '/api/v1/admin/account') {
          if (req.method === 'GET') return send(200, adminAuth.accountDetails(req.headers));
          if (req.method === 'PATCH') {
            const reply = await adminAuth.updateAccount(req.headers, body, ip);
            return send(200, { account: reply.account }, { 'set-cookie': reply.cookie });
          }
        }
        if (pathname === '/api/v1/admin/accounts') {
          if (req.method === 'GET') return send(200, adminAuth.listAccounts(req.headers));
          if (req.method === 'POST') return send(201, await adminAuth.createAccount(req.headers, body, ip));
        }
        const managedAccount = /^\/api\/v1\/admin\/accounts\/([A-Za-z0-9_-]{1,128})(\/name)?$/.exec(pathname);
        if (req.method === 'PATCH' && managedAccount) {
          if (managedAccount[2]) return send(200, await adminAuth.updateAccountName(req.headers, managedAccount[1], body, ip));
          return send(200, await adminAuth.manageAccount(req.headers, managedAccount[1], body, ip));
        }
      }
      const reply = await service.dispatch({ method: req.method, path: req.url, body, headers: req.headers, ip, adminUser });
      send(reply.status, reply.body);
    } catch (error) {
      if (!res.headersSent && (error instanceof QuoteAdminAuthError || error instanceof QuoteError)) {
        return send(error.status, jsonError(error.code, error.message));
      }
      if (!res.headersSent) send(500, jsonError('INTERNAL_ERROR', '报价服务暂时无法完成操作'));
      else res.end();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  return server;
}
export function startQuoteServer(env = process.env) {
  validateQuoteEnvironment(env);
  const host = env.HOST || '127.0.0.1', port = Number(env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 无效');
  const dbPath = env.DB_PATH || resolve(env.LC_DATA_DIR || 'backend/data', 'longcheng.sqlite');
  const accounts = env.LC_ADMIN_ACCOUNTS_FILE && readAdminAccounts(env.LC_ADMIN_ACCOUNTS_FILE);
  const service = createQuoteService({ dbPath, production: env.NODE_ENV === 'production', wechatConfig: wechatConfigFromEnv(env) });
  let adminAuth;
  try {
    if (accounts) {
      const accountStore = service.openAdminAccounts(accounts, env.LC_ADMIN_ACCOUNT_OWNER_ID);
      adminAuth = createQuoteAdminAuth({ origin: env.LC_ADMIN_ORIGIN, accountStore, isVerifiedAdmin: service.isVerifiedAdmin });
    }
  } catch (error) { service.close(); throw error; }
  const server = createQuoteHttpServer(service, { adminAuth, allowedOrigins: (env.CORS_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean), trustedProxyIPs: (env.TRUSTED_PROXY_IPS || '').split(',').map(v => v.trim()).filter(Boolean) });
  server.on('error', () => { console.error('报价服务监听失败'); service.close(); process.exitCode = 1; });
  server.listen(port, host, () => console.log(`龍成明仓报价服务已启动，端口 ${port}；外部业务同步关闭。`));
  let stopping = false;
  const stop = () => { if (stopping) return; stopping = true; server.close(() => { service.close(); process.exit(0); }); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  return { server, service };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startQuoteServer();
