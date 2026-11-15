const config = require('../config');
const BASE = String(config.apiBaseUrl || '').replace(/\/+$/, '');
const KEY = `longcheng.quotes.v1.session.${BASE}`;
let generation = 0;
let lastPresenceSequence = 0;
const CONSENT_VERSION = 'quote-access-v1';
function validCredentials(value) {
  return value && typeof value.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.token) && typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt)) && Date.parse(value.expiresAt) > Date.now();
}
function session() {
  const value = wx.getStorageSync(KEY);
  if (!validCredentials(value) || value.base !== BASE) return null;
  return value;
}
function clearSession() { generation++; wx.removeStorageSync(KEY); }
function request(path, method, body, { finishingLogout = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!/^https?:\/\//.test(BASE) || (config.production && !/^https:\/\//.test(BASE))) return reject(new Error('报价服务地址未配置，请联系管理员'));
    const saved = session(), started = generation;
    const header = { 'content-type': 'application/json' };
    if (saved) header.Authorization = `Bearer ${saved.token}`;
    wx.request({ url: BASE + path, method: method || 'GET', data: body, header, timeout: 15000,
      success(res) {
        if (!finishingLogout && started !== generation) return reject(new Error('登录状态已变更，请重试'));
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(res.data);
        const source = res.data && res.data.error || {}, error = new Error(source.message || `服务请求失败（${res.statusCode}）`);
        error.code = source.code; error.status = res.statusCode;
        if (!finishingLogout && res.statusCode === 401) clearSession();
        reject(error);
      }, fail() { reject(new Error('网络连接失败，请检查网络后重试')); }
    });
  });
}
function login() {
  const started = generation;
  return new Promise((resolve, reject) => wx.login({ timeout: 15000, success(result) {
    if (!result.code) return reject(new Error('微信登录未完成，请重试'));
    request('/auth/wechat', 'POST', { code: result.code }).then(value => {
      if (started !== generation) throw new Error('登录已取消');
      if (!validCredentials(value) || !value.user) throw new Error('登录服务响应不完整，请重试');
      wx.setStorageSync(KEY, { token: value.token, expiresAt: value.expiresAt, base: BASE, noticeVersion: CONSENT_VERSION });
      resolve(value);
    }).catch(reject);
  }, fail() { reject(new Error('微信登录失败，请重试')); } }));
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
  session, sessionRevision: () => generation, clearSession, login, baseUrl: () => BASE,
  hasCurrentNotice, acceptCurrentNotice, presence,
  me: () => request('/me'),
  board: () => request('/quote-board'),
  history: id => request('/quote-board/' + encodeURIComponent(id) + '/history'),
  saveNickname: nickname => request('/me/profile', 'POST', withConsent({ nickname })),
  saveAvatar: imageBase64 => request('/me/avatar', 'POST', withConsent({ imageBase64 })),
  verifyPhone: code => request('/me/phone', 'POST', withConsent({ code })),
  apply: () => request('/me/apply', 'POST', withConsent({})),
  logout: () => request('/auth/logout', 'POST', {}, { finishingLogout: true })
};
