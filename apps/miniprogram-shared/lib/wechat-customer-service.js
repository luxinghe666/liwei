const settings = require('./customer-service-config');

function configuration(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['corpId', 'url'].includes(key))) return null;
  const corpId = typeof value.corpId === 'string' ? value.corpId.trim() : '';
  const url = typeof value.url === 'string' ? value.url.trim() : '';
  // Use the complete generated link verbatim: signed scene parameters cannot be rebuilt.
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(corpId) || url.length > 2048 ||
      !/^https:\/\/work\.weixin\.qq\.com\/kf(?:id)?\/[A-Za-z0-9_-]+(?:\?[^\s#\\]+)?$/.test(url) ||
      /access_token|secret|[\u0000-\u0020\u007f]/i.test(url)) return null;
  return { corpId, url };
}

function notice(content, title) {
  wx.showModal({ title: title || '联系客服', content, showCancel: false, confirmText: '知道了' });
}

function openCustomerService(publicRoute = settings) {
  if (this.data.customerServiceBusy) return;
  const route = configuration(publicRoute);
  if (!route) { notice('客服入口正在配置中，请先联系邀请你的业务人员。', '客服暂未开通'); return; }
  if (typeof wx.getDeviceInfo === 'function' && wx.getDeviceInfo().platform === 'devtools') {
    notice('请在手机微信中打开小程序，再点击“联系客服”开始咨询。'); return;
  }
  if (typeof wx.openCustomerServiceChat !== 'function' ||
      (typeof wx.canIUse === 'function' && !wx.canIUse('openCustomerServiceChat'))) {
    notice('当前微信版本不支持此客服入口，请更新微信后重试。'); return;
  }
  this.setData({ customerServiceBusy: true });
  const active = () => !this._disposed && this._alive !== false;
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    if (active()) this.setData({ customerServiceBusy: false });
  };
  const fail = error => {
    finish();
    if (!active() || /cancel/i.test(error && error.errMsg || '')) return;
    notice('暂时无法打开微信客服，请稍后重试；若持续失败，请联系业务人员检查客服账号与小程序的关联。');
  };
  try {
    // Call synchronously inside the user's tap. Do not fetch a token or send personal/order data.
    wx.openCustomerServiceChat({
      corpId: route.corpId, extInfo: { url: route.url }, showMessageCard: false,
      success: finish, fail, complete: finish
    });
  } catch (error) { fail(error); }
}

function state() {
  return { customerServiceReady: !!configuration(settings), customerServiceBusy: false };
}

module.exports = { configuration, state, openCustomerService };
