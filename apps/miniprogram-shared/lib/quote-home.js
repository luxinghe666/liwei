const config = require('../config');
const customerService = require('./wechat-customer-service');

const defaults = config.homeContent;
const cacheKey = 'longcheng.quotes.home-content.' + config.apiBaseUrl;
const images = new Set(defaults.banners.map(banner => banner.image));
const actions = new Set(['quotes', 'contacts', 'rules']);
const nonempty = value => typeof value === 'string' && !!value.trim();

function valid(content) {
  if (!content || !Number.isSafeInteger(content.version) || content.version < 0 ||
      !content.shippingAddress || !['address', 'name', 'phone'].every(field => nonempty(content.shippingAddress[field])) ||
      !customerService.configuration(content.customerService) || !Array.isArray(content.banners) ||
      content.banners.length < 1 || content.banners.length > 12) return false;
  const ids = new Set();
  return content.banners.every(banner => {
    if (!banner || !nonempty(banner.id) || ids.has(banner.id) || banner.enabled !== true ||
        !images.has(banner.image) || !actions.has(banner.action) || !nonempty(banner.title) ||
        !Array.isArray(banner.lines) || !banner.lines.length || !banner.lines.every(nonempty) ||
        typeof banner.subtitle !== 'string' || !nonempty(banner.cta)) return false;
    ids.add(banner.id);
    return true;
  });
}

function cached() {
  try {
    const value = wx.getStorageSync(cacheKey);
    if (valid(value)) return value;
  } catch (_) {
    // A device with unavailable storage still uses the bundled home screen.
  }
  return null;
}

function save(value) {
  try { wx.setStorageSync(cacheKey, value); } catch (_) { /* The current view still receives the update. */ }
}

module.exports = { defaults, valid, cached, save };
