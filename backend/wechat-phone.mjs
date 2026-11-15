import { createHash } from 'node:crypto';

// All errors are local, safe messages: never propagate token URLs or upstream data.
export function createWechatPhoneProvider({ fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const tokens = new Map();
  const failure = (code = 'WECHAT_PHONE_UNAVAILABLE', message = '手机号授权暂不可用，请稍后重新授权', status = 503) => Object.assign(new Error(message), { code, status });
  async function post(url, body) {
    const controller = new AbortController(); let timer;
    try {
      return await Promise.race([
        (async () => {
          const response = await fetchImpl(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, signal: controller.signal, redirect: 'error' });
          if (!response.ok) throw failure();
          const raw = await response.text();
          if (raw.length > 65536) throw failure();
          const data = JSON.parse(raw);
          if (!data || typeof data !== 'object' || Array.isArray(data)) throw failure();
          return data;
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(failure()); }, timeoutMs); })
      ]);
    } catch { throw failure(); }
    finally { clearTimeout(timer); }
  }
  return async function phoneNumber({ appId, appSecret, code, openid }) {
    if (typeof openid !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(openid)) throw failure();
    const key = createHash('sha256').update(appId + '\n' + appSecret).digest('hex');
    let token = tokens.get(key);
    if (!token || token.expires <= Date.now()) {
      const data = await post('https://api.weixin.qq.com/cgi-bin/stable_token', { grant_type: 'client_credential', appid: appId, secret: appSecret });
      if (data.errcode || typeof data.access_token !== 'string' || !data.access_token || !Number.isFinite(data.expires_in) || data.expires_in < 60) throw failure('WECHAT_PHONE_CONFIG', '微信手机号能力配置不可用，请联系管理员检查认证和接口权限');
      token = { value: data.access_token, expires: Date.now() + (data.expires_in - 60) * 1000 }; tokens.set(key, token);
    }
    const data = await post('https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=' + encodeURIComponent(token.value), { code, openid });
    if ([40001, 40014, 42001].includes(data.errcode)) { tokens.delete(key); throw failure(); }
    if ([40029, 40163].includes(data.errcode)) throw failure('WECHAT_PHONE_CODE_INVALID', '手机号授权已过期或使用，请重新点击授权', 400);
    if ([48001, 48002, 40013, 40125].includes(data.errcode)) throw failure('WECHAT_PHONE_CONFIG', '当前小程序未开通手机号能力，请检查微信认证和接口权限');
    if ([45009, 45011].includes(data.errcode)) throw failure('WECHAT_PHONE_QUOTA', '手机号接口额度不足或请求频繁，请稍后重试或联系管理员');
    const p = data.phone_info;
    if (data.errcode !== 0 || !p || p.watermark?.appid !== appId || typeof p.purePhoneNumber !== 'string' || !/^\d{7,15}$/.test(p.purePhoneNumber) || typeof p.countryCode !== 'string' || !/^\d{1,4}$/.test(p.countryCode)) throw failure();
    return { purePhoneNumber: p.purePhoneNumber, countryCode: p.countryCode };
  };
}
