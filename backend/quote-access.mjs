import { createHash } from 'node:crypto';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { createWechatPhoneProvider } from './wechat-phone.mjs';

const ACCESS_CONSENT = 'quote-access-v1';
const ACCESS_STATES = ['unapplied', 'pending', 'approved', 'rejected', 'revoked'];
const MAX_AVATAR = 256 * 1024;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
const JPEG_MARKERS = new Set([0xc0, 0xc2, 0xc4, 0xdb, 0xdd, 0xda]);
const PAGE_TABS = new Set(['home', 'quote', 'profile', 'approval']);
const PHONE_ERRORS = new Map([
  ['WECHAT_PHONE_CODE_INVALID', [400, '手机号授权凭证已过期或已使用，请重新授权']],
  ['WECHAT_PHONE_CONFIG', [503, '微信手机号能力尚未开通，请联系管理员核对认证和接口权限']],
  ['WECHAT_PHONE_QUOTA', [503, '微信手机号接口额度不足或请求频繁，请稍后再试或联系管理员']]
]);
const DEFAULT_ACTIVITY = { heartbeatSeconds: 30, presenceSeconds: 90 };

export function initializeQuoteAccessSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS quote_profiles (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      nickname TEXT, avatar BLOB, avatar_type TEXT, phone TEXT, country_code TEXT, phone_verified_at TEXT,
      consent_version TEXT NOT NULL, consent_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS quote_applications (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected','revoked')),
      reason TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0), updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS quote_applications_state ON quote_applications(state, updated_at DESC);
    CREATE TABLE IF NOT EXISTS quote_phone_claims (
      code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      claimed_at TEXT NOT NULL, pending INTEGER NOT NULL CHECK(pending IN (0,1))
    );
    CREATE INDEX IF NOT EXISTS quote_phone_claims_user ON quote_phone_claims(user_id, pending, claimed_at);
    CREATE TABLE IF NOT EXISTS quote_activity (
      token_hash TEXT PRIMARY KEY REFERENCES quote_sessions(token_hash) ON DELETE CASCADE,
      sequence INTEGER NOT NULL, tab TEXT, brand TEXT, model TEXT, reported_at TEXT
    );
    CREATE INDEX IF NOT EXISTS quote_activity_reported_at ON quote_activity(reported_at);
    CREATE TABLE IF NOT EXISTS quote_admin_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL REFERENCES users(id),
      action TEXT NOT NULL, target_id TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL,
      before_json TEXT NOT NULL CHECK(json_valid(before_json)), after_json TEXT NOT NULL CHECK(json_valid(after_json))
    );
    CREATE INDEX IF NOT EXISTS quote_admin_audit_target ON quote_admin_audit(target_id,id);
  `);
}

function dimensionsAllowed(width, height) {
  return width > 0 && height > 0 && width <= 1024 && height <= 1024;
}

function pngChunk(type, payload) {
  const part = Buffer.alloc(payload.length + 12);
  part.writeUInt32BE(payload.length);
  part.write(type, 4, 'ascii');
  payload.copy(part, 8);
  part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
  return part;
}

// Preserve only the raster data and the header, palette and transparency needed for decoding.
function sanitizePng(bytes) {
  const retained = [PNG_MAGIC], data = [];
  let offset = 8, width, height, rowBytes, color, paletteSize = 0, haveTransparency = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > bytes.length) return null;
    const part = bytes.subarray(offset, end), type = part.toString('ascii', 4, 8);
    const payload = part.subarray(8, -4);
    if (crc32(part.subarray(4, -4)) !== part.readUInt32BE(part.length - 4)) return null;
    if (!width && type !== 'IHDR') return null;
    if (type === 'IHDR') {
      if (width || length !== 13) return null;
      width = payload.readUInt32BE(0);
      height = payload.readUInt32BE(4);
      const depth = payload[8];
      color = payload[9];
      const [channels, depths] = {
        0: [1, [1, 2, 4, 8, 16]], 2: [3, [8, 16]], 3: [1, [1, 2, 4, 8]], 4: [2, [8, 16]], 6: [4, [8, 16]]
      }[color] || [];
      if (!dimensionsAllowed(width, height) || !depths?.includes(depth) || payload[10] || payload[11] || payload[12]) return null;
      rowBytes = Math.ceil(width * channels * depth / 8);
    } else if (type === 'PLTE') {
      if (paletteSize || data.length || length % 3 || length < 3 || length > 768 || [0, 4].includes(color)) return null;
      paletteSize = length / 3;
    } else if (type === 'tRNS') {
      if (haveTransparency || data.length || !length ||
          !((color === 0 && length === 2) || (color === 2 && length === 6) || (color === 3 && length <= paletteSize))) return null;
      haveTransparency = true;
    } else if (type === 'IDAT') {
      data.push(payload);
    } else if (type === 'IEND') {
      if (length || !data.length || end !== bytes.length || (color === 3 && !paletteSize)) return null;
      try {
        const scanLineLength = rowBytes + 1;
        const expected = scanLineLength * height;
        const raster = inflateSync(Buffer.concat(data), { maxOutputLength: expected });
        if (raster.length !== expected) return null;
        for (let row = 0; row < height; row++) if (raster[row * scanLineLength] > 4) return null;
        const image = Buffer.concat([...retained, pngChunk('IDAT', deflateSync(raster)), part]);
        return image.length <= MAX_AVATAR ? image : null;
      } catch { return null; }
    } else if (!/^[a-z][A-Za-z]{3}$/.test(type)) {
      return null; // Unknown critical chunk or invalid chunk name.
    }
    if (PNG_CHUNKS.has(type) && type !== 'IDAT') retained.push(part);
    offset = end;
  }
  return null;
}

function sanitizeJpeg(bytes) {
  const retained = [bytes.subarray(0, 2)];
  let offset = 2, dimensions = false, scans = 0;
  while (offset + 2 <= bytes.length) {
    const start = offset;
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      if (!dimensions || !scans || offset !== bytes.length) return null;
      return Buffer.concat([...retained, bytes.subarray(start, offset)]);
    }
    const strip = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    if ((!JPEG_MARKERS.has(marker) && !strip) || offset + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(offset), end = offset + length;
    if (length < 2 || end > bytes.length) return null;
    if (marker === 0xc0 || marker === 0xc2) {
      if (dimensions || length < 11 || bytes[offset + 2] !== 8 || !dimensionsAllowed(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))) return null;
      const channels = bytes[offset + 7];
      if (![1, 3].includes(channels) || length !== 8 + 3 * channels) return null;
      dimensions = true;
    }
    if (!strip) retained.push(bytes.subarray(start, end));
    offset = end;
    if (marker !== 0xda) continue;
    if (!dimensions || ++scans > 64 || length < 8) return null;
    while (offset < bytes.length) {
      if (bytes[offset] === 0xff) {
        const next = bytes[offset + 1];
        if (next === 0 || (next >= 0xd0 && next <= 0xd7)) { offset += 2; continue; }
        break;
      }
      offset++;
    }
    retained.push(bytes.subarray(end, offset));
  }
  return null;
}

function safeImage(bytes) {
  if (!bytes || bytes.length < 20 || bytes.length > MAX_AVATAR) return null;
  const input = Buffer.from(bytes);
  if (input.subarray(0, 8).equals(PNG_MAGIC)) {
    const image = sanitizePng(input);
    return image ? { image, type: 'image/png' } : null;
  }
  if (input[0] !== 0xff || input[1] !== 0xd8) return null;
  const image = sanitizeJpeg(input);
  return image ? { image, type: 'image/jpeg' } : null;
}

export function createQuoteAccess({ db, reject, knownFields, text, clock, now, tx, config, phoneProvider, initialActivity = DEFAULT_ACTIVITY }) {
  const fetchPhone = phoneProvider || createWechatPhoneProvider();
  const legacyColumns = new Set(db.prepare('PRAGMA table_info(user_profiles)').all().map(row => row.name));
  const oldProfile = ['user_id', 'nickname', 'avatar', 'phone', 'country_code', 'phone_verified_at'].every(column => legacyColumns.has(column))
    ? db.prepare('SELECT nickname,avatar,phone,country_code,phone_verified_at FROM user_profiles WHERE user_id=?')
    : null;
  const profileById = db.prepare('SELECT * FROM quote_profiles WHERE user_id=?');
  const applicationById = db.prepare('SELECT state, reason, version, updated_at FROM quote_applications WHERE user_id=?');
  const settingByKey = db.prepare('SELECT data FROM quote_settings WHERE key=?');
  const setSetting = db.prepare('INSERT INTO quote_settings(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data');
  const addAudit = db.prepare('INSERT INTO quote_admin_audit(actor_id,action,target_id,reason,created_at,before_json,after_json) VALUES(?,?,?,?,?,?,?)');
  const mobile = row => row?.phone_verified_at && /^\d{7,15}$/.test(row.phone) && /^\d{1,4}$/.test(row.country_code) ? { number: row.phone, country: row.country_code } : null;
  const maskPhone = phone => phone ? `${phone.number.slice(0, 3)}****${phone.number.slice(-Math.min(4, phone.number.length - 4))}` : '';

  function audit(actor, action, targetId, reason, before, after) {
    addAudit.run(actor.id, action, targetId, reason, now(), JSON.stringify(before), JSON.stringify(after));
  }
  function application(id) {
    const row = applicationById.get(id);
    return row ? { status: row.state, reason: row.reason, version: row.version, updatedAt: row.updated_at }
      : { status: 'unapplied', reason: '', version: 0, updatedAt: '' };
  }
  function info(id, { full = false, avatar = true } = {}) {
    const profile = profileById.get(id), legacy = oldProfile?.get(id);
    const phone = mobile(profile) || mobile(legacy);
    const image = avatar && (profile?.avatar
      ? { image: Buffer.from(profile.avatar), type: profile.avatar_type }
      : safeImage(legacy?.avatar));
    const nickname = profile?.nickname || (text(legacy?.nickname, 32) ? legacy.nickname : '');
    return {
      id, nickname, avatarDataUrl: image ? `data:${image.type};base64,${image.image.toString('base64')}` : '', phoneMasked: maskPhone(phone),
      ...application(id), ...(full ? { phone: phone ? `+${phone.country} ${phone.number}` : '' } : {})
    };
  }
  function requireConsent(body, fields) {
    knownFields(body, [...fields, 'consentVersion']);
    if (body.consentVersion !== ACCESS_CONSENT) reject(400, 'PROFILE_CONSENT_REQUIRED', '请先阅读并同意资料使用说明');
  }
  function saveConsent(id) {
    const at = now();
    db.prepare(`INSERT INTO quote_profiles(user_id,consent_version,consent_at) VALUES(?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET consent_version=excluded.consent_version,consent_at=excluded.consent_at
      WHERE quote_profiles.consent_version <> excluded.consent_version`).run(id, ACCESS_CONSENT, at);
  }
  function saveNickname(id, body) {
    requireConsent(body, ['nickname']);
    if (!text(body.nickname, 32)) reject(400, 'INVALID_NICKNAME', '请填写 1 至 32 个字符的昵称');
    return tx(() => {
      saveConsent(id);
      db.prepare('UPDATE quote_profiles SET nickname=? WHERE user_id=?').run(body.nickname.trim(), id);
    });
  }
  function saveAvatar(id, body) {
    requireConsent(body, ['imageBase64']);
    const value = body.imageBase64;
    if (typeof value !== 'string' || value.length > Math.ceil(MAX_AVATAR / 3) * 4) reject(400, 'INVALID_AVATAR', '请选择小于 256 KiB 的 JPEG 或 PNG 头像');
    const decoded = Buffer.from(value, 'base64');
    const safe = decoded.toString('base64') === value && safeImage(decoded);
    if (!safe) reject(400, 'INVALID_AVATAR', '头像必须为尺寸不超过 1024 像素的有效 JPEG 或 PNG 图片');
    return tx(() => {
      saveConsent(id);
      db.prepare('UPDATE quote_profiles SET avatar=?, avatar_type=? WHERE user_id=?').run(safe.image, safe.type, id);
    });
  }
  async function savePhone(authenticated, body, recheck) {
    requireConsent(body, ['code']);
    if (!text(body.code, 512)) reject(400, 'WECHAT_PHONE_CODE_INVALID', '请点击微信手机号授权');
    const { user: { id }, openid } = authenticated;
    const code = body.code.trim(), hash = createHash('sha256').update(config.appId + '\n' + code).digest('hex');
    const claimed = tx(() => {
      if (info(id, { avatar: false }).phoneMasked) return false;
      const at = now();
      if (db.prepare('SELECT 1 FROM quote_phone_claims WHERE code_hash=?').get(hash)) reject(409, 'WECHAT_PHONE_CODE_USED', '授权凭证已提交，请重新授权');
      if (db.prepare('SELECT 1 FROM quote_phone_claims WHERE user_id=? AND pending=1 AND claimed_at>?').get(id, new Date(clockAsTime() - 90000).toISOString())) reject(409, 'WECHAT_PHONE_PENDING', '正在核验手机号，请稍后查看');
      db.prepare('INSERT INTO quote_phone_claims VALUES(?,?,?,1)').run(hash, id, at);
      saveConsent(id);
      return true;
    });
    if (!claimed) return;
    try {
      let phone;
      try {
        phone = await fetchPhone({ appId: config.appId, appSecret: config.appSecret, code, openid });
      } catch (error) {
        const [status, message] = PHONE_ERRORS.get(error?.code) || [503, '手机号授权暂不可用，请稍后重新授权'];
        reject(status, PHONE_ERRORS.has(error?.code) ? error.code : 'WECHAT_PHONE_UNAVAILABLE', message);
      }
      if (!phone || typeof phone.purePhoneNumber !== 'string' || typeof phone.countryCode !== 'string' || !/^\d{7,15}$/.test(phone.purePhoneNumber) || !/^\d{1,4}$/.test(phone.countryCode)) reject(503, 'WECHAT_PHONE_UNAVAILABLE', '微信未返回有效手机号，请稍后重新授权');
      recheck();
      tx(() => {
        db.prepare('UPDATE quote_profiles SET phone=?,country_code=?,phone_verified_at=? WHERE user_id=? AND phone_verified_at IS NULL').run(phone.purePhoneNumber, phone.countryCode, now(), id);
      });
    } finally {
      db.prepare('UPDATE quote_phone_claims SET pending=0 WHERE code_hash=?').run(hash);
    }
  }
  function apply(id, body) {
    requireConsent(body, []);
    return tx(() => {
      const current = application(id);
      if (['approved', 'pending'].includes(current.status)) return;
      if (current.status !== 'unapplied') reject(409, 'ACCESS_DECISION_FINAL', '已有审核结果，请联系采销');
      const profile = info(id, { avatar: false });
      if (!profile.nickname || !profile.phoneMasked) reject(400, 'PROFILE_INCOMPLETE', '请先填写昵称并授权核验手机号');
      saveConsent(id);
      db.prepare("INSERT INTO quote_applications VALUES(?,'pending','',1,?)").run(id, now());
      audit({ id }, 'apply', id, '', current, application(id));
    });
  }
  function adminDecision(actor, id, body) {
    knownFields(body, ['action', 'version', 'reason']);
    const transitions = {
      approve: { from: ['pending'], to: 'approved' }, reject: { from: ['pending'], to: 'rejected' },
      revoke: { from: ['approved'], to: 'revoked' }, restore: { from: ['revoked', 'rejected'], to: 'approved' }
    };
    const transition = Object.hasOwn(transitions, body.action) ? transitions[body.action] : null;
    const rawReason = body.reason ?? '';
    if (!transition || !Number.isSafeInteger(body.version) || typeof rawReason !== 'string' || rawReason.length > 200 || /[\x00-\x1f\x7f]/.test(rawReason)
      || (['reject', 'revoke'].includes(body.action) && !rawReason.trim())) reject(400, 'INVALID_INPUT', '请提供有效操作、用户版本和处理原因');
    const reason = rawReason.trim();
    return tx(() => {
      if (!db.prepare('SELECT 1 FROM wechat_identities WHERE user_id=? AND app_id=?').get(id, config.appId || '')) reject(404, 'USER_NOT_FOUND', '用户不存在');
      const current = application(id);
      if (current.version !== body.version) reject(409, 'VERSION_CONFLICT', '该申请已被处理，请刷新页面');
      if (!transition.from.includes(current.status)) reject(409, 'INVALID_TRANSITION', '此审核状态不支持该操作');
      db.prepare('UPDATE quote_applications SET state=?, reason=?, version=version+1, updated_at=? WHERE user_id=?').run(transition.to, reason, now(), id);
      const next = application(id);
      audit(actor, body.action, id, reason, current, next);
      return { user: info(id) };
    });
  }
  function checkedOffset(query) {
    const value = query.get('offset') || '0';
    if (!/^(?:0|[1-9]\d{0,7})$/.test(value)) reject(400, 'INVALID_INPUT', '列表页码无效');
    return Number(value);
  }
  function users(query) {
    const status = query.get('status') || '';
    if (status && !ACCESS_STATES.includes(status)) reject(400, 'INVALID_INPUT', '审核状态无效');
    const from = `FROM users u LEFT JOIN quote_applications a ON a.user_id=u.id
      WHERE EXISTS(SELECT 1 FROM wechat_identities i WHERE i.user_id=u.id AND i.app_id=?)
      AND (?='' OR COALESCE(a.state,'unapplied')=?)`;
    const params = [config.appId || '', status, status];
    const count = db.prepare('SELECT count(*) AS n ' + from).get(...params).n;
    const rows = db.prepare('SELECT u.id ' + from + ' ORDER BY COALESCE(a.updated_at,u.created_at) DESC,u.id LIMIT 30 OFFSET ?').all(...params, checkedOffset(query));
    return { users: rows.map(row => info(row.id)), count };
  }
  function userDetails(id) {
    if (!db.prepare('SELECT 1 FROM wechat_identities WHERE user_id=? AND app_id=?').get(id, config.appId || '')) reject(404, 'USER_NOT_FOUND', '用户不存在');
    const rows = db.prepare(`SELECT action, created_at, actor_id, reason, before_json, after_json
      FROM quote_admin_audit WHERE target_id=? AND action IN ('apply','approve','reject','revoke','restore')
      ORDER BY id DESC LIMIT 100`).all(id);
    const history = rows.map(row => ({
      action: row.action, createdAt: row.created_at, actorId: row.actor_id, reason: row.reason,
      before: JSON.parse(row.before_json), after: JSON.parse(row.after_json)
    }));
    return { user: info(id, { full: true }), history };
  }
  function activitySettings() {
    const data = settingByKey.get('activity');
    return data ? JSON.parse(data.data) : { settings: { ...initialActivity }, version: 0 };
  }
  function updateSettings(actor, body) {
    knownFields(body, ['settings', 'version']);
    knownFields(body.settings, ['heartbeatSeconds', 'presenceSeconds']);
    const { heartbeatSeconds, presenceSeconds } = body.settings;
    if (!Number.isSafeInteger(body.version) || !Number.isSafeInteger(heartbeatSeconds) || heartbeatSeconds < 15 || heartbeatSeconds > 60 ||
      !Number.isSafeInteger(presenceSeconds) || presenceSeconds < heartbeatSeconds * 2 || presenceSeconds > 300) reject(400, 'INVALID_INPUT', '心跳设为 15 至 60 秒，活跃超时至少为心跳间隔的两倍且不超过 300 秒');
    return tx(() => {
      const current = activitySettings();
      if (body.version !== current.version) reject(409, 'VERSION_CONFLICT', '设置已更新，请刷新页面');
      if (heartbeatSeconds === current.settings.heartbeatSeconds && presenceSeconds === current.settings.presenceSeconds) return current;
      const next = { settings: { heartbeatSeconds, presenceSeconds }, version: current.version + 1 };
      setSetting.run('activity', JSON.stringify(next));
      audit(actor, 'settings', 'activity', '', current, next);
      return next;
    });
  }
  function clockAsTime() { return new Date(clock()).getTime(); }
  function cutoff(seconds) { return new Date(clockAsTime() - seconds * 1000).toISOString(); }
  function cleanup() {
    const { settings } = activitySettings();
    db.prepare('UPDATE quote_activity SET tab=NULL,brand=NULL,model=NULL,reported_at=NULL WHERE reported_at<=?').run(cutoff(settings.presenceSeconds));
    db.prepare('DELETE FROM quote_sessions WHERE expires_at<=?').run(now());
    db.prepare('DELETE FROM quote_phone_claims WHERE claimed_at<=?').run(cutoff(86400));
  }
  function presence(session, body) {
    knownFields(body, ['foreground', 'tab', 'brand', 'model', 'sequence', 'consentVersion']);
    if (typeof body.foreground !== 'boolean' || (body.sequence !== undefined && (!Number.isSafeInteger(body.sequence) || body.sequence < 0)) ||
      (body.foreground && !PAGE_TABS.has(body.tab)) ||
      (body.brand !== undefined && body.brand !== '' && !text(body.brand, 80)) ||
      (body.model !== undefined && body.model !== '' && !text(body.model, 128))) reject(400, 'INVALID_INPUT', '活动信号格式无效');
    return tx(() => {
      const { settings } = activitySettings();
      const { status } = application(session.user.id);
      if (body.foreground && profileById.get(session.user.id)?.consent_version !== ACCESS_CONSENT) {
        if (body.consentVersion !== ACCESS_CONSENT) reject(400, 'PROFILE_CONSENT_REQUIRED', '请先阅读并同意资料使用说明');
        saveConsent(session.user.id);
      }
      const current = db.prepare('SELECT sequence FROM quote_activity WHERE token_hash=?').get(session.tokenHash);
      const seq = body.sequence ?? (current?.sequence ?? 0) + 1;
      if (!current || seq > current.sequence) {
        let tab = body.foreground ? body.tab : null, brand = null, model = null;
        if (tab === 'quote' && status !== 'approved') tab = 'approval';
        if (tab === 'quote' && body.brand) {
          const candidate = db.prepare(`SELECT q.brand,q.model FROM quote_catalog q LEFT JOIN quote_archive a ON a.quote_id=q.id
            WHERE a.quote_id IS NULL AND q.brand=? AND (q.id=? OR q.model=?) ORDER BY q.id LIMIT 1`).get(body.brand, body.model || '', body.model || '');
          const actualBrand = db.prepare(`SELECT 1 FROM quote_catalog q LEFT JOIN quote_archive a ON a.quote_id=q.id
            WHERE a.quote_id IS NULL AND q.brand=? LIMIT 1`).get(body.brand);
          brand = actualBrand ? body.brand : null;
          model = candidate?.model ?? null;
        }
        db.prepare(`INSERT INTO quote_activity VALUES(?,?,?,?,?,?) ON CONFLICT(token_hash) DO UPDATE
          SET sequence=excluded.sequence,tab=excluded.tab,brand=excluded.brand,model=excluded.model,reported_at=excluded.reported_at`)
          .run(session.tokenHash, seq, tab, brand, model, tab ? now() : null);
      }
      return { status, heartbeatSeconds: settings.heartbeatSeconds };
    });
  }
  function activeUsers(query) {
    cleanup();
    const { settings } = activitySettings();
    const from = `FROM quote_activity a JOIN quote_sessions s ON a.token_hash=s.token_hash
      JOIN wechat_identities i ON i.app_id=s.app_id AND i.openid=s.openid AND i.user_id=s.user_id
      WHERE a.reported_at>? AND s.expires_at>? AND s.app_id=?`;
    const args = [cutoff(settings.presenceSeconds), now(), config.appId || ''];
    const count = db.prepare('SELECT count(DISTINCT s.user_id) n ' + from).get(...args).n;
    const rows = db.prepare(`WITH ranked AS (
      SELECT s.user_id AS id,a.tab,a.brand,a.model,a.reported_at,
        row_number() OVER (PARTITION BY s.user_id ORDER BY a.reported_at DESC,a.token_hash) AS rank ${from}
    ) SELECT id,tab,brand,model,reported_at FROM ranked WHERE rank=1 ORDER BY reported_at DESC,id LIMIT 30 OFFSET ?`)
      .all(...args, checkedOffset(query));
    return {
      count, users: rows.map(row => {
        const { id, nickname, avatarDataUrl, status } = info(row.id);
        const hasQuote = row.tab === 'quote' && status === 'approved';
        return { id, nickname, avatarDataUrl, status, tab: row.tab === 'quote' && !hasQuote ? 'approval' : row.tab,
          brand: hasQuote ? row.brand || '' : '', model: hasQuote ? row.model || '' : '', lastSeenAt: row.reported_at };
      })
    };
  }
  function auditLog(query) {
    const count = db.prepare('SELECT (SELECT count(*) FROM quote_admin_audit)+(SELECT count(*) FROM quote_audit) n').get().n;
    const rows = db.prepare(`WITH recent_events AS (
      SELECT 'access-'||id AS event_id, created_at, actor_id, action, target_id, reason, before_json, after_json, id AS serial
      FROM quote_admin_audit
      UNION ALL
      SELECT 'quote-'||id,created_at,actor_id,'quote',quote_id,changed_fields,before_json,after_json,id FROM quote_audit
      ORDER BY created_at DESC, serial DESC, event_id DESC LIMIT 100 OFFSET ?
    )
    SELECT events.*,COALESCE(account.display_name,'') AS actor_name FROM recent_events events
    LEFT JOIN quote_admin_accounts account ON account.user_id=events.actor_id AND events.action<>'apply'
    ORDER BY events.created_at DESC,events.serial DESC,events.event_id DESC`).all(checkedOffset(query));
    return { count, events: rows.map(row => ({
      id: row.event_id, createdAt: row.created_at, actorId: row.actor_id, actorName: row.actor_name, action: row.action, targetId: row.target_id,
      reason: row.action === 'quote' ? JSON.parse(row.reason).join(', ') : row.reason, before: JSON.parse(row.before_json), after: JSON.parse(row.after_json)
    })) };
  }

  return { application, info, saveNickname, saveAvatar, savePhone, apply, adminDecision, users, userDetails, activitySettings, updateSettings, presence, activeUsers, audit, auditLog, cleanup };
}
