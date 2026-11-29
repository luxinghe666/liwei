const api = require('../../lib/quote-api');
const view = require('../../lib/quote-view');
const { createQuoteCardMotion } = require('../../lib/quote-card-motion');
const customerService = require('../../lib/wechat-customer-service');
const home = require('../../lib/quote-home');
const theme = require('../../lib/theme');
const config = require('../../config');
const quotePagePath = '/pages/index/index';
const shareImage = '/assets/quote-share-cover.png';
const shareSlogan = '出货，就出明价现款';
const tabs = [
  { id: 'home', label: '首页' },
  { id: 'quotes', label: '行情报价' },
  { id: 'mine', label: '我的' }
];
const approvalStates = ['unapplied', 'pending', 'approved', 'rejected', 'revoked'];
const presenceTabs = { home: 'home', quotes: 'quote', mine: 'profile' };
const brandUsageKey = 'longcheng.quotes.brand-usage.' + config.apiBaseUrl;
let brandUsage;

function localBrandUsage() {
  if (!brandUsage) {
    brandUsage = {};
    try {
      const saved = wx.getStorageSync(brandUsageKey);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) brandUsage = saved;
    } catch (_) { /* The brand shelf also works without device storage. */ }
  }
  return brandUsage;
}

function usageCount(counts, brand) {
  const count = counts[brand.presetId || brand.id];
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function recordBrandTap(brand) {
  const counts = localBrandUsage();
  const key = brand.presetId || brand.id;
  brandUsage = { ...counts, [key]: Math.min(Number.MAX_SAFE_INTEGER, usageCount(counts, brand) + 1) };
  try { wx.setStorageSync(brandUsageKey, brandUsage); } catch (_) { /* Keep this session's counts. */ }
}

function rankShelf(catalog, counts) {
  return catalog.slice().sort((a, b) => usageCount(counts, b) - usageCount(counts, a));
}

function nicknameIssue(nickname, rejected) {
  if (rejected) return '昵称未通过微信检测，请修改后重新填写';
  const value = typeof nickname === 'string' ? nickname.trim() : '';
  if (!value || Array.from(value).length > 32) return '请输入 1 至 32 字的个人昵称';
  return '';
}

function navigationMetrics() {
  let windowInfo = {}, capsule;
  try { windowInfo = wx.getWindowInfo?.() || wx.getSystemInfoSync?.() || {}; } catch (_) {}
  try { capsule = wx.getMenuButtonBoundingClientRect?.(); } catch (_) {}
  const status = windowInfo.statusBarHeight || windowInfo.safeArea?.top || 20;
  const measured = capsule && capsule.top >= status && capsule.height > 0;
  const navContentTop = measured ? capsule.top : status + 6;
  const navContentHeight = measured ? capsule.height : 32;
  const navReservedHeight = navContentTop + navContentHeight + (navContentTop - status);
  return { navContentTop, navContentHeight, navReservedHeight };
}

function requirePrivacyConsent() {
  if (typeof wx.requirePrivacyAuthorize !== 'function') return Promise.reject(new Error('请更新微信后再授权'));
  return new Promise((resolve, reject) => wx.requirePrivacyAuthorize({
    success: resolve,
    fail: error => {
      const unavailable = error?.errno === 112 || /not declared|privacy api banned/i.test(error?.errMsg || '');
      reject(new Error(unavailable ? '隐私保护指引尚未配置，请联系采销' : '未取得隐私授权，可以退出后再申请'));
    }
  }));
}

async function avatarBase64(path) {
  const files = wx.getFileSystemManager();
  const compressed = typeof wx.compressImage === 'function'
    ? await new Promise(resolve => wx.compressImage({
      src: path, quality: 80, compressedWidth: 256,
      success: result => resolve(result.tempFilePath || path),
      fail: () => resolve(path)
    }))
    : path;
  const base64 = await new Promise((resolve, reject) => files.readFile({
    filePath: compressed, encoding: 'base64',
    success: result => resolve(result.data),
    fail: () => reject(new Error('头像读取失败，请重新选择'))
  }));
  if (typeof base64 !== 'string' || !base64 || base64.length > 349528) {
    throw new Error('请选择 256 KiB 以内的 JPEG 或 PNG 头像');
  }
  return base64;
}

function prepareShareImage() {
  if (!wx.getFileSystemManager || !wx.env?.USER_DATA_PATH) return shareImage;
  try {
    const files = wx.getFileSystemManager();
    const target = wx.env.USER_DATA_PATH + '/longcheng-quote-share-cover.png';
    const bytes = files.readFileSync(shareImage.slice(1));
    files.writeFileSync(target, bytes);
    return target;
  } catch (_) {
    return shareImage;
  }
}

Page({
  data: {
    ...customerService.state(),
    navContentTop: 26, navContentHeight: 32, navReservedHeight: 64, homeScrolled: false,
    tabs, activeTab: 'home', banners: home.defaults.banners, bannerIndex: 0, bannerPaused: false, pageVisible: false,
    appearanceOptions: theme.options, themeIndex: 0, fabCollapsed: false,
    shippingAddress: home.defaults.shippingAddress, copiedShippingAddress: false, copiedContactId: '', contactSheenVisible: false,
    authenticated: false, loggingIn: false, loggingOut: false,
    loading: false, error: '', account: null, accessChecked: false, noticeAccepted: false, canViewQuotes: false,
    profileAction: '', profileError: '', draftNickname: null, nicknameRejected: false, applicationOpen: false,
    quoteCardsOnscreen: [],
    contacts: [], brands: [], emptyBrands: [], brandShelfOpen: false, selectedBrand: '', groups: [], sharedModel: false,
    modal: null, historyLoading: false, historyError: '', graph: null, selectedPoint: null,
    effectiveTheme: 'light', environmentLabel: config.environmentLabel || ''
  },
  onLoad(options = {}) {
    this._visible = false;
    this._alive = true;
    this._customerServiceRoute = home.defaults.customerService;
    const cachedContent = home.cached();
    if (cachedContent) this.applyHomeContent(cachedContent);
    this._historySequence = 0;
    this._accessEpoch = 0;
    this._presenceRequest = 0;
    this._heartbeatSeconds = 30;
    this._quotes = [];
    this._scrollTop = 0;
    this._sharedQuoteId = typeof options.quoteId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(options.quoteId) ? options.quoteId : '';
    this._shareImage = prepareShareImage();
    this.setData({ ...navigationMetrics(), sharedModel: Boolean(this._sharedQuoteId), activeTab: this._sharedQuoteId ? 'quotes' : 'home' });
    this._theme = theme.create(change => this.setData(change), () => this.data.activeTab === 'home' && !this.data.homeScrolled);
    this._networkListener = ({ isConnected }) => {
      if (!this._visible || (!this.data.authenticated && !api.canRestoreSession())) return;
      if (isConnected) this.refreshVisible();
      else this.accessUnavailable('网络连接已断开，恢复后重新核对看价权限');
    };
    wx.onNetworkStatusChange?.(this._networkListener);
  },
  onShow() {
    this._visible = true;
    this.refreshHomeContent();
    this.setData({ pageVisible: true }, () => this.syncContactSheen());
    this._theme?.syncSystem();
    if (api.session() || api.canRestoreSession()) {
      return this.resumeSession(true);
    } else {
      this.resetAuthentication(this.data.authenticated ? '登录已过期，请重新微信登录' : '');
    }
  },
  onHide() {
    this._visible = false;
    this.stopContactSheen();
    this.cancelCopyFeedback();
    this._resumingSession = null;
    this._resumeScroll = this.data.canViewQuotes && this.data.activeTab === 'quotes' ? this._scrollTop : 0;
    this.stopPolling();
    this.clearPrices({ pageVisible: false, accessChecked: false, loading: false });
    this.reportPresence(false);
  },
  onUnload() {
    if (this._visible) this.reportPresence(false);
    this._alive = false;
    this.stopContactSheen();
    this.cancelCopyFeedback();
    this.stopQuoteCardMotion();
    this._visible = false;
    this._resumingSession = null;
    this.stopPolling();
    this._historySequence++;
    this._accessEpoch++;
    wx.offNetworkStatusChange?.(this._networkListener);
    this._theme?.dispose();
  },
  onResize() {
    this.setData(navigationMetrics(), () => {
      this.measureApplicationContent();
      this.syncQuoteCardMotion();
    });
  },
  cancelCopyFeedback() {
    this._copyRequest = null;
    clearTimeout(this._copyFeedbackTimer);
    if (this._alive && (this.data.copiedContactId || this.data.copiedShippingAddress)) {
      this.setData({ copiedContactId: '', copiedShippingAddress: false });
    }
  },
  onPageScroll(event) {
    this._scrollTop = Math.max(0, event.scrollTop || 0);
    if (this.data.activeTab !== 'home') return;
    if (this.data.authenticated && this.data.accessChecked && this.data.account?.status === 'unapplied' && !this.data.applicationOpen) {
      const top = this._scrollTop;
      const anchor = this._fabAnchor || 0;
      if (this.data.fabCollapsed) {
        this._fabAnchor = Math.max(anchor, top);
        if (top <= 12 || this._fabAnchor - top >= 24) {
          this._fabAnchor = top;
          this.setData({ fabCollapsed: false });
        }
      } else {
        this._fabAnchor = Math.min(anchor, top);
        if (top - this._fabAnchor >= 28) {
          this._fabAnchor = top;
          this.setData({ fabCollapsed: true });
        }
      }
    }
    const homeScrolled = this._scrollTop > this.data.navReservedHeight;
    if (homeScrolled !== this.data.homeScrolled) {
      this.setData({ homeScrolled });
      this._theme?.syncNavigation();
    }
  },
  selectTab(event) {
    const id = event.currentTarget.dataset.tab;
    if (id === 'quotes') this.goToQuotes();
    else this.switchTab(id);
  },
  switchTab(id) {
    if (id === this.data.activeTab || !tabs.some(tab => tab.id === id)) return;
    if (this.data.modal) this.closeHistory();
    this._scrollTop = 0;
    this._resumeScroll = 0;
    this._fabAnchor = 0;
    this.setData({ activeTab: id, brandShelfOpen: false, fabCollapsed: false, homeScrolled: false }, () => {
      this._theme?.syncNavigation();
      this.syncQuoteCardMotion();
      this.syncContactSheen();
      wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      this.reportPresence(true);
    });
  },
  goToQuotes() {
    if (this.data.sharedModel) this.showAllQuotes();
    this.switchTab('quotes');
  },
  bannerChanged(event) { this.setBannerIndex(event.detail.current); },
  selectBanner(event) { this.setBannerIndex(Number(event.currentTarget.dataset.index)); },
  setBannerIndex(index) {
    if (Number.isInteger(index) && index >= 0 && index < this.data.banners.length && index !== this.data.bannerIndex) {
      this.setData({ bannerIndex: index });
    }
  },
  toggleBannerPlayback() { this.setData({ bannerPaused: !this.data.bannerPaused }); },
  openBanner(event) {
    const id = event.currentTarget.dataset.id;
    const banner = this.data.banners.find(item => item.id === id);
    if (!banner) return;
    if (banner.action === 'quotes') return this.goToQuotes();
    const selector = banner.action === 'contacts' ? '#home-contacts' : '#cooperation-rules';
    wx.pageScrollTo({ selector, offsetTop: -this.data.navReservedHeight, duration: 250 });
  },
  selectTheme(event) {
    const option = theme.options[event.detail.value];
    if (option) this._theme?.select(option.id);
  },
  applyHomeContent(content) {
    const previousId = this.data.banners[this.data.bannerIndex]?.id;
    const index = content.banners.findIndex(item => item.id === previousId);
    this._customerServiceRoute = content.customerService;
    this._homeVersion = content.version;
    this.setData({ shippingAddress: content.shippingAddress, banners: content.banners, bannerIndex: Math.max(0, index) });
  },
  async refreshHomeContent() {
    const request = {};
    this._homeRequest = request;
    try {
      const content = await api.homeContent();
      if (!this._alive || request !== this._homeRequest || !home.valid(content)) return;
      if (content.version === this._homeVersion) return;
      this.applyHomeContent(content);
      home.save(content);
    } catch (_) {
      // The last successful public configuration remains usable offline and with an older server.
    }
  },
  onPullDownRefresh() {
    return Promise.all([this.refreshHomeContent(), this.refreshVisible()]).finally(() => wx.stopPullDownRefresh());
  },
  startPolling() {
    this.stopPolling();
    if (!this._visible || !this.data.authenticated) return;
    this._timer = setTimeout(async () => {
      this._timer = null;
      if (!this._visible) return;
      await this.refreshVisible();
      this.startPolling();
    }, this._heartbeatSeconds * 1000);
  },
  stopPolling() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  },
  async login() {
    if (this.data.loggingIn || this.data.loggingOut) return;
    this.setData({ loggingIn: true, error: '' });
    let consentGranted = false;
    try {
      await requirePrivacyConsent();
      consentGranted = true;
      if (!this._alive) return;
      await api.login();
      if (!this._alive) return;
      this.setData({ authenticated: true, noticeAccepted: true });
      this.switchTab('quotes');
      if (this._visible) {
        await this.refreshVisible();
        this.startPolling();
      }
    } catch (error) {
      if (!consentGranted) api.clearSession();
      if (this._alive) this.setData({ error: error.message });
    } finally {
      if (this._alive) this.setData({ loggingIn: false });
    }
  },
  async logout() {
    if (this.data.loggingOut || this.data.loggingIn) return;
    this.setData({ loggingOut: true });
    const endingSession = api.session() ? api.logout() : Promise.resolve();
    this.resetAuthentication('');
    try {
      await endingSession;
    } catch (error) {
      if (this._alive && error.status !== 401) {
        this.setData({ error: '本机已退出，网络异常导致服务端暂未确认退出' });
      }
    } finally {
      if (this._alive) this.setData({ loggingOut: false });
    }
  },
  resetAuthentication(message) {
    api.clearSession();
    this.stopPolling();
    this.cancelCopyFeedback();
    this.stopContactSheen();
    this._fabAnchor = 0;
    this._resumeScroll = 0;
    this.clearPrices({
      authenticated: false, accessChecked: false, account: null, noticeAccepted: false, contacts: [],
      fabCollapsed: false, applicationStep: 'profile', applicationErrors: {}, applicationPulse: 0,
      selectedBrand: '', applicationOpen: false, profileAction: '', profileError: '', draftNickname: null, nicknameRejected: false, loading: false, error: message || ''
    });
  },
  clearPrices(changes = {}) {
    this.stopQuoteCardMotion();
    this._accessEpoch++;
    this._historySequence++;
    this._history = null;
    this._quotes = [];
    this._shelfCatalog = [];
    this._refreshing = null;
    this.setData({
      canViewQuotes: false, groups: [], brands: [], emptyBrands: [], brandShelfOpen: false, modal: null, graph: null, selectedPoint: null,
      historyError: '', historyLoading: false, ...changes
    }, () => this.syncContactSheen());
    if (changes.activeTab) this._theme?.syncNavigation();
  },
  accessUnavailable(message) {
    this.clearPrices({ accessChecked: false, loading: false, error: message });
  },
  lookupFailure(error) {
    if (error.status === 401 || !api.session()) {
      return this.recoverAuthentication();
    } else {
      this.accessUnavailable(error.message || '无法核对看价权限，请重试');
    }
  },
  recoverAuthentication() {
    if (api.canRestoreSession()) return this.resumeSession();
    this.resetAuthentication('登录已过期，请重新微信登录');
  },
  resumeSession(verify = false) {
    if (this._resumingSession) return this._resumingSession;
    const revision = api.sessionRevision();
    this.stopPolling();
    this.clearPrices({ loading: true, accessChecked: false, error: '' });
    const epoch = this._accessEpoch;
    const current = () => this._alive && this._visible && api.sessionRevision() === revision && this._accessEpoch === epoch;
    const pending = (async () => {
      try {
        const saved = await api.restoreSession({ verify });
        if (!current()) return;
        if (!saved) return this.resetAuthentication('登录已过期，请重新微信登录');
        this.setData({ authenticated: true, noticeAccepted: api.hasCurrentNotice(), loading: false });
        await this.refresh(false);
        if (this._alive && this._visible && api.sessionRevision() === revision) {
          this.reportPresence(true);
          this.startPolling();
        }
      } catch (error) {
        if (this._alive && this._visible && this._accessEpoch === epoch && this._resumingSession === pending
            && api.sessionRevision() !== revision && !api.session() && api.canRestoreSession()) {
          // A late background 401 may expire this same session while foreground renewal is in flight.
          this._resumingSession = null;
          return this.resumeSession();
        }
        if (current()) this.clearPrices({ authenticated: false, accessChecked: false, loading: false, error: error.message });
      }
    })();
    this._resumingSession = pending;
    pending.then(() => { if (this._resumingSession === pending) this._resumingSession = null; }, () => { if (this._resumingSession === pending) this._resumingSession = null; });
    return pending;
  },
  refreshVisible() {
    const refresh = this.refresh();
    this.reportPresence(true);
    return refresh;
  },
  standsForSession(requested, revision) {
    return this._alive && revision === api.sessionRevision() && api.session()?.token === requested?.token;
  },
  async reportPresence(foreground, quote) {
    if (!api.session() || (foreground && !this._visible)) return;
    const requested = api.session(), revision = api.sessionRevision(), presenceRequest = ++this._presenceRequest;
    const pricesOpen = this.data.canViewQuotes;
    const tab = this.data.activeTab === 'quotes' && !pricesOpen ? 'approval' : presenceTabs[this.data.activeTab];
    const brand = pricesOpen && tab === 'quote' ? (quote?.brand || this.data.selectedBrand) : '';
    const model = pricesOpen && tab === 'quote' ? quote?.id || this.data.modal?.id : '';
    try {
      const status = await api.presence({ foreground, tab, ...(brand ? { brand } : {}), ...(model ? { model } : {}) });
      if (!status || !foreground || !this._visible || presenceRequest !== this._presenceRequest || !this.standsForSession(requested, revision)) return;
      if (status.status !== 'approved' && (this.data.canViewQuotes || this.data.account?.status === 'approved')) {
        this.clearPrices({ activeTab: 'quotes', accessChecked: false, loading: false });
        this.refresh();
      }
    } catch (error) {
      if (foreground && error.status === 401 && this._visible && this._alive && !api.session()) this.lookupFailure(error);
      // A missing presence update expires on the server. Quote access is checked separately on each read.
    }
  },
  applyAccount(account) {
    if (!account || typeof account.id !== 'string' || !approvalStates.includes(account.status) || !Number.isSafeInteger(account.version)) {
      throw new Error('看价权限响应不完整，请重试');
    }
    const current = this.data.account;
    if (current?.id === account.id && Number.isInteger(current.version) && current.version > account.version) return false;
    const change = { account, accessChecked: true, authenticated: true, noticeAccepted: api.hasCurrentNotice() };
    if (current && current.id !== account.id) {
      this._profileOperationId = (this._profileOperationId || 0) + 1;
      this._applicationVisit = (this._applicationVisit || 0) + 1;
      Object.assign(change, { applicationOpen: false, applicationStep: 'profile', applicationErrors: {},
        draftNickname: null, nicknameRejected: false, profileAction: '', profileError: '' });
    } else if (account.status !== 'unapplied' && this.data.applicationOpen) {
      this._applicationVisit = (this._applicationVisit || 0) + 1;
      Object.assign(change, { applicationOpen: false, profileError: '' });
    }
    this.setData(change, () => this.measureApplicationContent());
    return true;
  },
  async refresh(allowRecovery = true) {
    const requested = api.session();
    if (!requested) {
      if (allowRecovery && api.canRestoreSession()) return this.resumeSession();
      if (this._alive && this.data.authenticated) this.resetAuthentication('登录已过期，请重新微信登录');
      return;
    }
    if (this._refreshing) return this._refreshing;
    const revision = api.sessionRevision(), epoch = this._accessEpoch;
    const current = () => this._visible && this._accessEpoch === epoch && this.standsForSession(requested, revision);
    const pendingSessionCheck = () => this._alive && this._accessEpoch === epoch && !api.session();
    this.setData({ loading: true });
    const promise = (async () => {
      try {
        const profile = await api.me();
        if (pendingSessionCheck()) return allowRecovery ? this.recoverAuthentication() : this.resetAuthentication('登录已过期，请重新微信登录');
        if (!current() || !this.applyAccount(profile?.user)) return;
        this._heartbeatSeconds = Number.isInteger(profile.heartbeatSeconds) && profile.heartbeatSeconds >= 10 && profile.heartbeatSeconds <= 60
          ? profile.heartbeatSeconds : 30;
        this.setData({ contacts: Array.isArray(profile.contacts) ? profile.contacts : [], error: '' }, () => this.syncContactSheen());
        if (profile.user.status !== 'approved') {
          const mustReturnToStatus = this.data.canViewQuotes || profile.user.status === 'revoked';
          this.clearPrices({
            loading: false, accessChecked: true, ...(mustReturnToStatus ? { activeTab: 'quotes' } : {})
          });
          this._resumeScroll = 0;
          return;
        }

        const board = await api.board();
        if (!current()) return;
        if (!Array.isArray(board?.quotes) || !Array.isArray(board?.brands)) {
          throw new Error('报价服务响应不完整，请重试');
        }
        const anchor = await this.scrollAnchor();
        if (pendingSessionCheck()) return allowRecovery ? this.recoverAuthentication() : this.resetAuthentication('登录已过期，请重新微信登录');
        if (!current()) return;
        const cachedQuotes = new Map(this._quotes.map(quote => [quote.id, quote]));
        this._quotes = board.quotes.map(quote => {
          const cached = cachedQuotes.get(quote.id);
          return cached && cached.version > quote.version ? cached : quote;
        });
        const rankedBrands = view.orderBrands(board.brands, this._quotes);
        const brands = rankedBrands.filter(brand => brand.modelCount > 0);
        this._shelfCatalog = rankedBrands.filter(brand => brand.modelCount === 0);
        const counts = this.data.brandShelfOpen ? this._openShelfUsage : localBrandUsage();
        const emptyBrands = rankShelf(this._shelfCatalog, counts);
        const sharedQuote = this.sharedQuote();
        const preferredBrand = sharedQuote ? sharedQuote.brand : this.data.selectedBrand;
        const previous = this.data.brands.find(brand => brand.id === this.data.selectedBrand);
        const selected = brands.find(brand => brand.brandIds.includes(preferredBrand))
          || (!sharedQuote && previous?.presetId && brands.find(brand => brand.presetId === previous.presetId))
          || brands[0];
        this.setData({
          canViewQuotes: true, accessChecked: true, brands, emptyBrands,
          brandShelfOpen: this.data.brandShelfOpen && emptyBrands.length > 0,
          selectedBrand: selected?.id || '', groups: this.visibleGroups(selected || null)
        }, () => {
          if (!current()) return;
          this.syncQuoteCardMotion();
          this.syncContactSheen();
          if (anchor) this.restoreAnchor(anchor);
          else if (this._resumeScroll && this.data.activeTab === 'quotes') {
            wx.pageScrollTo({ scrollTop: this._resumeScroll, duration: 0 });
            this._resumeScroll = 0;
          }
        });
        if (this.data.modal && !this.data.historyLoading) {
          const currentQuote = cachedQuotes.has(this.data.modal.id) && this._quotes.some(quote => quote.id === this.data.modal.id);
          if (currentQuote) this.loadHistory(this.data.modal.id);
          else this.closeHistory();
        }
      } catch (error) {
        if (pendingSessionCheck()) return allowRecovery ? this.recoverAuthentication() : this.resetAuthentication('登录已过期，请重新微信登录');
        if (!current()) return;
        if (error.status === 403) {
          this.accessUnavailable('看价权限已变更，正在重新核对');
          this.setData({ activeTab: 'quotes' }, () => this._theme?.syncNavigation());
          // This reread never requests prices. A later normal refresh may follow an approval.
          this.refreshApplicationStatus();
        } else {
          this.lookupFailure(error);
        }
      }
    })();
    this._refreshing = promise;
    try {
      await promise;
    } finally {
      if (this._refreshing === promise) {
        this._refreshing = null;
        if (this._alive) this.setData({ loading: false });
      }
    }
  },
  async refreshApplicationStatus() {
    const requested = api.session(), revision = api.sessionRevision(), epoch = this._accessEpoch;
    const current = () => this._visible && this._accessEpoch === epoch && this.standsForSession(requested, revision);
    try {
      const profile = await api.me();
      if (!current() || !this.applyAccount(profile?.user)) return;
      this.setData({ contacts: Array.isArray(profile.contacts) ? profile.contacts : [], error: '' }, () => this.syncContactSheen());
    } catch (error) {
      if (current() || (this._alive && this._accessEpoch === epoch && !api.session())) this.lookupFailure(error);
    }
  },
  setApplicationData(changes) {
    this.setData(changes, () => this.measureApplicationContent());
  },
  measureApplicationContent() {
    if (!this._alive || !this.data.applicationOpen || typeof wx.createSelectorQuery !== 'function') return;
    const step = this.data.applicationStep === 'review' ? 'review' : 'profile';
    const visit = this._applicationVisit;
    const request = (this._applicationSizeRequest || 0) + 1;
    this._applicationSizeRequest = request;
    const query = wx.createSelectorQuery()?.in?.(this);
    const content = query?.select?.('#application-' + step + '-content');
    if (!content?.boundingClientRect || !query.exec) return;
    content.boundingClientRect(rect => {
      if (!this._alive || !this.data.applicationOpen || this._applicationVisit !== visit ||
          step !== this.data.applicationStep || request !== this._applicationSizeRequest) return;
      const height = Math.ceil(rect?.height || 0);
      if (height > 0 && height !== this.data.applicationContentHeight) this.setData({ applicationContentHeight: height });
    });
    query.exec();
  },
  openApplication() {
    if (!this.data.authenticated || !this.data.accessChecked || this.data.account?.status !== 'unapplied' || !api.hasCurrentNotice()) {
      this.goToQuotes();
      return;
    }
    if (this.data.profileAction || this.data.applicationOpen) return;
    const { account, draftNickname, nicknameRejected } = this.data;
    const ready = account.phoneMasked && !nicknameIssue(account.nickname, nicknameRejected)
      && (draftNickname == null || draftNickname.trim() === account.nickname);
    this.setApplicationData({ applicationOpen: true, applicationStep: ready ? 'review' : 'profile', applicationContentHeight: 0, applicationErrors: {}, applicationPulse: 0, profileError: '' });
  },
  editApplication() {
    if (this.data.applicationOpen && !this.data.profileAction) this.setApplicationData({ applicationStep: 'profile', profileError: '' });
  },
  flagApplicationFields(errors) {
    this.setApplicationData({
      applicationErrors: { ...this.data.applicationErrors, ...errors },
      applicationPulse: this.data.applicationPulse === 1 ? 2 : 1,
      profileError: this.data.applicationOpen ? '' : Object.values(errors)[0]
    });
  },
  clearApplicationField(field) {
    if (!this.data.applicationErrors?.[field]) return;
    const errors = { ...this.data.applicationErrors };
    delete errors[field];
    this.setApplicationData({ applicationErrors: errors });
  },
  async runProfileAction(name, operation, field) {
    if (this.data.profileAction || !this._visible || !this.data.authenticated || !this.data.accessChecked || this.data.account?.status !== 'unapplied') return false;
    const requested = api.session(), revision = api.sessionRevision(), visit = this._applicationVisit;
    if (!requested) return false;
    const accountId = this.data.account.id;
    const operationId = (this._profileOperationId || 0) + 1;
    this._profileOperationId = operationId;
    this.setApplicationData({ profileAction: name, profileError: '' });
    try {
      return await operation(() => this.data.account?.id === accountId && this.standsForSession(requested, revision));
    } catch (error) {
      if (this.standsForSession(requested, revision) && visit === this._applicationVisit) {
        const message = error.message || '操作失败，请重试';
        if (field) this.flagApplicationFields({ [field]: message });
        else this.setApplicationData({ profileError: message });
      } else if (this._alive && !api.session() && error.status === 401) this.recoverAuthentication();
      return false;
    } finally {
      if (this._alive && this._profileOperationId === operationId) this.setData({ profileAction: '' });
    }
  },
  authorizeProfile() {
    return this.runProfileAction('privacy', async current => {
      await requirePrivacyConsent();
      if (!current()) return;
      api.acceptCurrentNotice();
      this.setData({ noticeAccepted: true });
      this.reportPresence(true);
      return true;
    }).then(granted => { if (granted && this._visible && this.data.activeTab === 'quotes') this.openApplication(); });
  },
  updateOwnProfile(result, current) {
    if (!current()) return false;
    if (!result?.user) throw new Error('服务尚未确认资料结果，请重新读取后重试');
    // Discard any profile read that started before the write returned.
    this.clearPrices({ loading: false });
    return this.applyAccount(result.user);
  },
  chooseAvatar(event) {
    const path = event.detail?.avatarUrl;
    if (!path) {
      if (event.detail?.errMsg && !/cancel|取消/i.test(event.detail.errMsg)) this.flagApplicationFields({ avatar: '头像选择未完成，可跳过头像并继续申请' });
      return;
    }
    return this.runProfileAction('avatar', async current => {
      if (!api.hasCurrentNotice()) throw new Error('请先阅读并同意隐私说明');
      const encoded = await avatarBase64(path);
      if (!current()) return;
      const result = await api.saveAvatar(encoded);
      if (this.updateOwnProfile(result, current)) this.clearApplicationField('avatar');
    }, 'avatar');
  },
  authorizePhone(event) {
    const code = event.detail?.code;
    if (!code) {
      const message = event.detail?.errMsg || '';
      const quotaExhausted = event.detail?.errno === 1400001 || /no.?quota|次数|额度|资源包/i.test(message);
      const denied = /deny|cancel|disagree|拒绝|取消/i.test(message);
      this.flagApplicationFields({
        phone: quotaExhausted ? '微信手机号验证额度不足，请联系采销'
          : denied ? '未完成微信手机号授权，可以退出或稍后重试'
          : '手机号授权暂不可用，请联系采销核对小程序认证、接口权限和隐私指引'
      });
      return;
    }
    return this.runProfileAction('phone', async current => {
      if (!api.hasCurrentNotice()) throw new Error('请先阅读并同意隐私说明');
      const result = await api.verifyPhone(code);
      if (this.updateOwnProfile(result, current)) this.clearApplicationField('phone');
    }, 'phone');
  },
  changeNickname(event) {
    const value = event.detail.value;
    if (value === this.data.draftNickname) return;
    this.setData({ draftNickname: value, nicknameRejected: false, profileError: '' });
    if (!nicknameIssue(value, false)) this.clearApplicationField('nickname');
  },
  reviewNickname(event) {
    if (event.detail?.pass === false) {
      this.setData({ nicknameRejected: true, applicationStep: 'profile' });
      this.flagApplicationFields({ nickname: nicknameIssue('', true) });
    }
  },
  prepareApplication(event) {
    const nickname = String(event.detail?.value?.nickname ?? this.data.draftNickname ?? this.data.account?.nickname ?? '').trim();
    const visit = this._applicationVisit;
    return this.runProfileAction('nickname', async current => {
      if (!api.hasCurrentNotice()) throw new Error('请先阅读并同意隐私说明');
      const errors = {};
      const issue = nicknameIssue(nickname, this.data.nicknameRejected);
      if (issue) errors.nickname = issue;
      if (!this.data.account.phoneMasked) errors.phone = '请先通过微信授权手机号';
      this.setData({ draftNickname: nickname });
      if (Object.keys(errors).length) { this.flagApplicationFields(errors); return; }
      if (nickname !== this.data.account.nickname) {
        const result = await api.saveNickname(nickname);
        if (!this.updateOwnProfile(result, current)) return;
      }
      if (current() && visit === this._applicationVisit && !this.data.nicknameRejected && this.data.account.status === 'unapplied') {
        this.setApplicationData({ applicationOpen: true, applicationStep: 'review', applicationErrors: {}, profileError: '' });
      }
    }, 'nickname');
  },
  closeApplication() {
    if (this.data.profileAction === 'apply') return;
    this._applicationVisit = (this._applicationVisit || 0) + 1;
    this.setData({ applicationOpen: false, profileError: '' });
  },
  submitApplication() {
    if (!this.data.applicationOpen || this.data.applicationStep !== 'review' || this.data.nicknameRejected) return;
    return this.runProfileAction('apply', async current => {
      if (!api.hasCurrentNotice()) throw new Error('请先阅读并同意隐私说明');
      if (!this.data.account.phoneMasked || nicknameIssue(this.data.account.nickname, false)) {
        this.setApplicationData({ applicationStep: 'profile' });
        return;
      }
      const result = await api.apply();
      if (this.updateOwnProfile(result, current)) {
        this.setData({ applicationOpen: false, draftNickname: null });
        this.reportPresence(true);
      }
    });
  },
  scrollAnchor() {
    return new Promise(resolve=>{
      if(!this._quotes.length || !wx.createSelectorQuery) return resolve(null);
      try { wx.createSelectorQuery().in(this).selectAll('.quote-row').boundingClientRect(rows=>{ const row=(rows||[]).find(r=>r.bottom>5); resolve(row?{id:row.id,top:row.top,scrollTop:this._scrollTop}:null); }).exec(); }
      catch(_) { resolve(null); }
    });
  },
  restoreAnchor(anchor) {
    if(!anchor || !this._visible || Math.abs(this._scrollTop-anchor.scrollTop)>24 || !wx.createSelectorQuery) return;
    wx.createSelectorQuery().in(this).select('#'+anchor.id).boundingClientRect(rect=>{ if(rect && Math.abs(rect.top-anchor.top)>2) wx.pageScrollTo({scrollTop:Math.max(0,this._scrollTop+rect.top-anchor.top),duration:0}); }).exec();
  },
  sharedQuote() {
    return this._sharedQuoteId ? this._quotes.find(quote => quote.id === this._sharedQuoteId) : undefined;
  },
  syncQuoteCardMotion() {
    if (!this._quoteCardMotion) this._quoteCardMotion = createQuoteCardMotion(this, wx);
    this._quoteCardMotion.sync();
  },
  stopQuoteCardMotion() {
    this._quoteCardMotion?.stop();
  },
  visibleGroups(tab = this.data.brands.find(brand => brand.id === this.data.selectedBrand)) {
    if (!tab) return [];
    if (!this._sharedQuoteId) return view.groups(this._quotes, tab.id, tab.brandIds);
    const target = this.sharedQuote();
    if (!target || !tab.brandIds.includes(target.brand)) return [];
    return view.groups(this._quotes.filter(quote => quote.model === target.model), tab.id, tab.brandIds);
  },
  showAllQuotes() {
    this._sharedQuoteId = '';
    this.setData({ sharedModel: false, brandShelfOpen: false, groups: this.visibleGroups() }, () => this.syncQuoteCardMotion());
  },
  onShareAppMessage(event) {
    const imageUrl = this._shareImage;
    const group = event.from === 'button'
      ? this.data.groups.find(group => group.id === event.target?.dataset?.groupId)
      : this.data.activeTab === 'quotes' && this.data.sharedModel ? this.data.groups[0] : undefined;
    if (this.data.canViewQuotes && group?.quotes.length) {
      // Use the same quote ID even if price or status changes the display order.
      const quoteId = group.quotes.reduce((id, quote) => quote.id < id ? quote.id : id, group.quotes[0].id);
      return { title: group.model + '｜' + shareSlogan, path: quotePagePath + '?quoteId=' + encodeURIComponent(quoteId), imageUrl };
    }
    return { title: shareSlogan + '｜龍成明仓', path: quotePagePath, imageUrl };
  },
  toggleBrandShelf() {
    if (!this.data.canViewQuotes || this.data.activeTab !== 'quotes' || this.data.sharedModel || !this.data.emptyBrands.length) return;
    if (this.data.brandShelfOpen) return this.closeBrandShelf();
    // Keep the current grid steady under the user's finger, including during board refreshes.
    this._openShelfUsage = localBrandUsage();
    this.setData({ brandShelfOpen: true, emptyBrands: rankShelf(this._shelfCatalog, this._openShelfUsage) });
  },
  closeBrandShelf() {
    if (this.data.brandShelfOpen) this.setData({ brandShelfOpen: false });
  },
  inspectShelfBrand(event) {
    if (!this.data.canViewQuotes || !this.data.brandShelfOpen) return;
    const brand = this.data.emptyBrands.find(item => item.id === event.currentTarget.dataset.id);
    if (!brand) return;
    recordBrandTap(brand);
    wx.showToast({ title: brand.name + '暂无报价', icon: 'none' });
  },
  selectBrand(event) {
    const id = event.currentTarget.dataset.id;
    const tab = this.data.brands.find(brand => brand.id === id);
    if (!this.data.canViewQuotes || !tab) return;
    recordBrandTap(tab);
    this.setData({ selectedBrand: id, brandShelfOpen: false, groups: this.visibleGroups(tab) }, () => {
      this.syncQuoteCardMotion();
      this.reportPresence(true);
    });
  },
  openQuote(event) {
    if (!this.data.canViewQuotes) return;
    const quote = this._quotes.find(value => value.id === event.currentTarget.dataset.id);
    if (!quote) return;
    this.setData({ modal: view.decorate(quote), graph: null, selectedPoint: null, historyError: '', brandShelfOpen: false });
    this.reportPresence(true, quote);
    return this.loadHistory(quote.id);
  },
  async loadHistory(id) {
    if (!this.data.canViewQuotes || !this._visible) return;
    const requested = api.session(), revision = api.sessionRevision(), sequence = ++this._historySequence;
    const current = () => this._visible && this.data.canViewQuotes && sequence === this._historySequence
      && this.data.modal?.id === id && this.standsForSession(requested, revision);
    this.setData({ historyLoading: true, historyError: '' });
    try {
      const result = await api.history(id);
      if (!current()) return;
      if (result?.quote?.id !== id || !Array.isArray(result.points)) throw new Error('历史报价响应不完整，请重试');
      const latest = this._quotes.find(quote => quote.id === id);
      if (latest && latest.version > result.quote.version) {
        this.setData({ modal: view.decorate(latest) });
        throw new Error('历史报价已更新，请重试读取最新记录');
      }
      this._history = result;
      // A history request may be newer than the board snapshot.
      this._quotes = this._quotes.map(quote => quote.id === id ? result.quote : quote);
      this.setData({ modal: view.decorate(result.quote), groups: this.visibleGroups(), historyLoading: false }, () => {
        this.syncQuoteCardMotion();
        this.drawChart();
      });
    } catch (error) {
      if (this._alive && sequence === this._historySequence && error.status === 401 && !api.session()) {
        return this.lookupFailure(error);
      }
      if (!current()) return;
      if (error.status === 403) {
        this.accessUnavailable('看价权限已变更，正在重新核对');
        this.setData({ activeTab: 'quotes' }, () => this._theme?.syncNavigation());
        this.refreshApplicationStatus();
      } else {
        this._history = null;
        this.setData({ historyLoading: false, historyError: error.message, graph: null, selectedPoint: null });
      }
    }
  },
  drawChart() {
    if(!this.data.modal || !this._history) return;
    const sequence=this._historySequence;
    const apply=(width,height)=>{ if(sequence!==this._historySequence || !this.data.modal) return; const graph=view.chart(this._history,width,height); this.setData({graph,selectedPoint:graph.nodes[graph.nodes.length-1] || null}); };
    if(wx.createSelectorQuery) wx.createSelectorQuery().in(this).select('.chart-stage').boundingClientRect(rect=>{ if(rect) apply(rect.width,rect.height); }).exec();
  },
  choosePoint(event) { const index=Number(event.currentTarget.dataset.index); if(this.data.graph && this.data.graph.nodes[index]) this.setData({selectedPoint:this.data.graph.nodes[index]}); },
  retryHistory() { if(this.data.modal) this.loadHistory(this.data.modal.id); },
  closeHistory() {
    this._historySequence++;
    this._history = null;
    this.setData({ modal: null, graph: null, selectedPoint: null, historyError: '', historyLoading: false }, () => this.reportPresence(true));
  },
  stopEvent() {},
  syncContactSheen() {
    const tab = this.data.activeTab;
    const showsContacts = tab === 'home' || (tab === 'quotes' && !this.data.canViewQuotes);
    if (!this._alive || !this._visible || !showsContacts || !this.data.contacts.length) {
      this.stopContactSheen();
      return;
    }
    if (this._contactSheenSeen || this._contactSheenTab === tab || typeof wx.createIntersectionObserver !== 'function') return;
    this.stopContactSheen();
    try {
      const observer = wx.createIntersectionObserver(this, { thresholds: [0, 0.001] });
      this._contactSheenObserver = observer;
      this._contactSheenTab = tab;
      observer.relativeToViewport({ top: -this.data.navReservedHeight, bottom: -55 }).observe('.contacts', entry => {
        if (entry.intersectionRatio <= 0 || this._contactSheenObserver !== observer ||
            !this._visible || this.data.activeTab !== tab) return;
        this._contactSheenSeen = true;
        this.stopContactSheen();
        this.setData({ contactSheenVisible: true });
        this._contactSheenTimer = setTimeout(() => {
          if (this._alive) this.setData({ contactSheenVisible: false });
        }, 700);
      });
    } catch (_) {
      this.stopContactSheen();
    }
  },
  stopContactSheen() {
    const observer = this._contactSheenObserver;
    this._contactSheenObserver = null;
    this._contactSheenTab = '';
    observer?.disconnect?.();
    clearTimeout(this._contactSheenTimer);
    if (this._alive && this.data.contactSheenVisible) this.setData({ contactSheenVisible: false });
  },
  copyCardValue(event) {
    const { copyKind } = event.currentTarget.dataset;
    if (copyKind === 'shipping') return this.copyShippingAddress();
    if (copyKind === 'contact') return this.copyContact(event);
  },
  copyShippingAddress() {
    const { address, name, phone } = this.data.shippingAddress;
    return this.copyWithFeedback(address + '\n' + name + ' ' + phone, { copiedShippingAddress: true },
      () => this.data.activeTab === 'home' && this.data.shippingAddress.address === address &&
        this.data.shippingAddress.name === name && this.data.shippingAddress.phone === phone);
  },
  copyContact(event) {
    const contact = this.data.contacts.find(value => value.id === event.currentTarget.dataset.id);
    if (!contact?.wechat) return;
    return this.copyWithFeedback(contact.wechat, { copiedContactId: contact.id },
      () => this.data.contacts.some(value => value.id === contact.id && value.wechat === contact.wechat));
  },
  async copyWithFeedback(text, successState, stillAvailable) {
    this.cancelCopyFeedback();
    const request = {};
    this._copyRequest = request;
    const current = () => this._alive && this._visible && this._copyRequest === request && stillAvailable();
    try {
      await requirePrivacyConsent();
      if (this._pendingClipboardWrite) await this._pendingClipboardWrite;
      if (!current()) return;
      // Finish the previous native write before dispatching a newer tap.
      const write = new Promise(resolve => wx.setClipboardData({
        data: text,
        success: () => resolve(true),
        fail: () => resolve(false)
      })).catch(() => false);
      this._pendingClipboardWrite = write;
      const copied = await write;
      if (this._pendingClipboardWrite === write) this._pendingClipboardWrite = null;
      if (!current()) return;
      if (!copied) throw new Error('复制失败，请重试');
      this.setData(successState);
      wx.showToast({ title: '已复制', icon: 'success', duration: 1000 });
      this._copyFeedbackTimer = setTimeout(() => {
        if (this._copyRequest === request) this.cancelCopyFeedback();
      }, 1000);
    } catch (error) {
      if (current()) wx.showToast({ title: error.message, icon: 'none' });
    }
  },
  openCustomerService() { customerService.openCustomerService.call(this, this._customerServiceRoute); },
  openPrivacy() { if(typeof wx.openPrivacyContract==='function') wx.openPrivacyContract({fail:()=>wx.showToast({title:'隐私指引暂时无法打开',icon:'none'})}); }
});
