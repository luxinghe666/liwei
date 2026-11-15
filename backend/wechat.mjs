import { createWechatPhoneProvider } from './wechat-phone.mjs';
// AppSecret and the upstream session_key stay on the server. Do not log request URLs.
const ERRORS = Object.freeze({
  WECHAT_CODE_INVALID: [401, '微信登录凭据已失效，请重新发起微信登录'],
  WECHAT_CONFIG_INVALID: [503, '微信登录配置无效，请联系管理员检查小程序配置'],
  WECHAT_UNAVAILABLE: [503, '微信登录服务暂时不可用，请稍后重试']
});

export class WechatProviderError extends Error {
  constructor(code = 'WECHAT_UNAVAILABLE') {
    const safeCode = Object.hasOwn(ERRORS, code) ? code : 'WECHAT_UNAVAILABLE';
    super(ERRORS[safeCode][1]);
    this.code = safeCode;
    this.status = ERRORS[safeCode][0];
  }
}

export function wechatConfigFromEnv(env = process.env) {
  // One app, two entry points. A partial unified configuration must fail closed;
  // never silently fall back to a different application's identity namespace.
  if (env.WX_APP_ID || env.WX_APP_SECRET) {
    const identity = { appId: env.WX_APP_ID, appSecret: env.WX_APP_SECRET };
    return { merchant: { ...identity }, internal: { ...identity } };
  }
  return {
    merchant: { appId: env.WX_MERCHANT_APP_ID, appSecret: env.WX_MERCHANT_APP_SECRET },
    internal: { appId: env.WX_INTERNAL_APP_ID, appSecret: env.WX_INTERNAL_APP_SECRET }
  };
}

export function createWechatProvider({ fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('微信请求超时须为 1 至 30000 毫秒');
  return {
    phoneNumber: createWechatPhoneProvider({ fetchImpl, timeoutMs }),
    async exchange({ appId, appSecret, code }) {
      const controller = new AbortController();
      let timer;
      try {
        const request = async () => {
          const url = new URL('https://api.weixin.qq.com/sns/jscode2session');
          url.search = new URLSearchParams({ appid: appId, secret: appSecret, js_code: code, grant_type: 'authorization_code' }).toString();
          const response = await fetchImpl(url, { signal: controller.signal, redirect: 'error', headers: { accept: 'application/json' } });
          if (!response.ok) throw new WechatProviderError();
          const raw = await response.text();
          if (raw.length > 65536) throw new WechatProviderError();
          const data = JSON.parse(raw);
          if (!data || typeof data !== 'object' || Array.isArray(data)) throw new WechatProviderError();
          if (data.errcode !== undefined && data.errcode !== 0) {
            if ([40029, 40163, 40226].includes(data.errcode)) throw new WechatProviderError('WECHAT_CODE_INVALID');
            if ([40001, 40013, 40125].includes(data.errcode)) throw new WechatProviderError('WECHAT_CONFIG_INVALID');
            throw new WechatProviderError();
          }
          if (typeof data.openid !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(data.openid)) throw new WechatProviderError();
          // Deliberately discard session_key, unionid and upstream diagnostic fields.
          return { openid: data.openid };
        };
        return await Promise.race([
          request(),
          new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new WechatProviderError()); }, timeoutMs); })
        ]);
      } catch (error) {
        if (error instanceof WechatProviderError) throw error;
        // fetch/JSON errors may contain the secret-bearing URL or upstream response.
        throw new WechatProviderError();
      } finally { clearTimeout(timer); }
    }
  };
}
