const config = require('../config');
const BASE = String(config.apiBaseUrl || '').replace(/\/+$/, '');
const KEY = `longcheng.quotes.v1.session.${BASE}`;
let generation = 0;
let lastPresenceSequence = 0;
let signingIn = null;
let restoring = null;
let renewedToken = '';
let renewedAt = 0;
const CONSENT_VERSION = 'quote-access-v1';
const DAY = 24 * 3600000;
function validCredentials(value, allowExpired = false) {
  return value && typeof value.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.token) && typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt)) && (allowExpired || Date.parse(value.expiresAt) > Date.now());
}
function storedSession() {
  const value = wx.getStorageSync(KEY);
  return validCredentials(value, true) && value.base === BASE ? value : null;
}
function session() {
  const value = storedSession();
  return validCredentials(value) ? value : null;
}
function clearSession() {
  generation++;
  wx.removeStorageSync(KEY);
  signingIn = restoring = null;
  renewedToken = '';
  renewedAt = 0;
}
function invalidateSession(saved) {
  if (!saved || storedSession()?.token !== saved.token) return;
  generation++;
  // Keep the prior consent solely for a fresh official WeChat identity check.
  wx.setStorageSync(KEY, { ...saved, expiresAt: '1970-01-01T00:00:00.000Z' });
}
function request(path, method, body, { finishingLogout = false, preserveSession = false, anonymous = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!/^https?:\/\//.test(BASE) || (config.production && !/^https:\/\//.test(BASE))) return reject(new Error('报价服务地址未配置，请联系管理员'));
    const saved = anonymous ? null : session(), started = generation;
    const header = { 'content-type': 'application/json' };
    if (saved) header.Authorization = `Bearer ${saved.token}`;
    wx.request({ url: BASE + path, method: method || 'GET', data: body, header, timeout: 15000,
      success(res) {
        if (!anonymous && !finishingLogout && started !== generation) return reject(new Error('登录状态已变更，请重试'));
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(res.data);
        const source = res.data && res.data.error || {}, error = new Error(source.message || `服务请求失败（${res.statusCode}）`);
        error.code = source.code; error.status = res.statusCode;
        if (!finishingLogout && !preserveSession && res.statusCode === 401) invalidateSession(saved);
        reject(error);
      }, fail() { reject(new Error('网络连接失败，请检查网络后重试')); }
    });
  });
}
function login() {
  if (signingIn) return signingIn;
  const started = generation;
  const pending = new Promise((resolve, reject) => wx.login({ timeout: 15000, success(result) {
    if (!result.code) return reject(new Error('微信登录未完成，请重试'));
    if (started !== generation) return reject(new Error('登录已取消'));
    request('/auth/wechat', 'POST', { code: result.code }, { preserveSession: true }).then(value => {
      if (started !== generation) throw new Error('登录已取消');
      if (!validCredentials(value) || typeof value?.user?.id !== 'string' || !value.user.id) throw new Error('登录服务响应不完整，请重试');
      wx.setStorageSync(KEY, { token: value.token, expiresAt: value.expiresAt, base: BASE, noticeVersion: CONSENT_VERSION });
      renewedToken = value.token;
      renewedAt = Date.now();
      resolve(value);
    }).catch(reject);
  }, fail() { reject(new Error('微信登录失败，请重试')); } }));
  signingIn = pending;
  pending.then(() => { if (signingIn === pending) signingIn = null; }, () => { if (signingIn === pending) signingIn = null; });
  return pending;
}
function canRestoreSession() {
  return storedSession()?.noticeVersion === CONSENT_VERSION;
}
function restoreSession({ verify = false } = {}) {
  if (restoring) return restoring;
  const saved = storedSession();
  if (!saved) return Promise.resolve(null);
  // A legacy session may still show the privacy screen, but cannot silently authorize again.
  if (saved.noticeVersion !== CONSENT_VERSION) return Promise.resolve(session());
  const current = session();
  const recentlyRenewed = renewedToken === saved.token && Date.now() - renewedAt < DAY;
  if (current && recentlyRenewed && Date.parse(current.expiresAt) > Date.now() + DAY) return Promise.resolve(current);
  if (current && !verify && Date.parse(current.expiresAt) > Date.now() + 7 * DAY) return Promise.resolve(current);
  const started = generation;
  const pending = (async () => {
    if (!current) {
      await login();
      return session();
    }
    try {
      const value = await request('/auth/session', 'POST', {}, { preserveSession: true });
      if (started !== generation || storedSession()?.token !== saved.token) throw new Error('登录状态已变更，请重试');
      if (!validCredentials({ ...saved, expiresAt: value?.expiresAt }) || typeof value?.user?.id !== 'string') {
        throw new Error('登录续期响应不完整，请重试');
      }
      const renewed = { ...saved, expiresAt: value.expiresAt };
      wx.setStorageSync(KEY, renewed);
      renewedToken = saved.token;
      renewedAt = Date.now();
      return renewed;
    } catch (error) {
      if (error.status !== 401 || started !== generation || storedSession()?.token !== saved.token) throw error;
      await login();
      return session();
    }
  })();
  restoring = pending;
  pending.then(() => { if (restoring === pending) restoring = null; }, () => { if (restoring === pending) restoring = null; });
  return pending;
}
function hasCurrentNotice() {
  return session()?.noticeVersion === CONSENT_VERSION;
}
function acceptCurrentNotice() {
  const saved = session();
  if (!saved) throw new Error('请先微信登录');
  wx.setStorageSync(KEY, { ...saved, noticeVersion: CONSENT_VERSION });
}
function presence(value) {
  if (!hasCurrentNotice()) return Promise.resolve(null);
  // Persist a sequence across process restarts so a delayed background event cannot supersede the next foreground event.
  const sequenceKey = KEY + '.presence-sequence';
  const previous = wx.getStorageSync(sequenceKey);
  const sequence = Math.max(Date.now() * 1000, lastPresenceSequence + 1, Number.isSafeInteger(previous) ? previous + 1 : 0);
  lastPresenceSequence = sequence;
  wx.setStorageSync(sequenceKey, sequence);
  return request('/me/presence', 'POST', { ...value, sequence, consentVersion: CONSENT_VERSION });
}
const withConsent = value => ({ ...value, consentVersion: CONSENT_VERSION });
module.exports = {
  session, sessionRevision: () => generation, clearSession, login, canRestoreSession, restoreSession, baseUrl: () => BASE,
  hasCurrentNotice, acceptCurrentNotice, presence,
  homeContent: () => request('/home-content', 'GET', undefined, { anonymous: true }),
  me: () => request('/me'),
  board: () => request('/quote-board'),
  history: id => request('/quote-board/' + encodeURIComponent(id) + '/history'),
  saveNickname: nickname => request('/me/profile', 'POST', withConsent({ nickname })),
  saveAvatar: imageBase64 => request('/me/avatar', 'POST', withConsent({ imageBase64 })),
  verifyPhone: code => request('/me/phone', 'POST', withConsent({ code })),
  apply: () => request('/me/apply', 'POST', withConsent({})),
  logout: () => request('/auth/logout', 'POST', {}, { finishingLogout: true })
};
