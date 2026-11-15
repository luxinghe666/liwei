const api = require('../../lib/quote-api');
const view = require('../../lib/quote-view');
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
const banners = [
  { id: 'brand', tone: 'brand', eyebrow: '龍成明仓 · 同行协作', title: '每一台，都有去向。', subtitle: '明价现款 · 先款后货', cta: '了解合作规则' },
  { id: 'focus', tone: 'demand', eyebrow: '收货动态', title: '好货，等你来。', subtitle: '现款 · 含税 · 含运', cta: '查看行情报价' },
  { id: 'guide', tone: 'guide', eyebrow: '收货须知 · 合作更有序', title: '款到再发，逐台可查。', subtitle: '确认到账后发货 · 主机 SN 与实物一致', cta: '查看收货须知' }
];

const approvalStates = ['unapplied', 'pending', 'approved', 'rejected', 'revoked'];
const presenceTabs = { home: 'home', quotes: 'quote', mine: 'profile' };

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
    tabs, activeTab: 'home', banners, bannerIndex: 0, bannerPaused: false, pageVisible: false,
    settingsOpen: false, themePreference: 'system', authenticated: false, loggingIn: false, loggingOut: false,
    loading: false, error: '', account: null, accessChecked: false, noticeAccepted: false, canViewQuotes: false,
    profileAction: '', profileError: '', draftNickname: null, nicknameRejected: false, applicationOpen: false,
    contacts: [], brands: [], selectedBrand: '', groups: [], sharedModel: false,
    modal: null, historyLoading: false, historyError: '', graph: null, selectedPoint: null,
    effectiveTheme: 'light', environmentLabel: config.environmentLabel || ''
  },
  onLoad(options = {}) {
    this._visible = false;
    this._alive = true;
    this._historySequence = 0;
    this._accessEpoch = 0;
    this._presenceRequest = 0;
    this._heartbeatSeconds = 30;
    this._quotes = [];
    this._scrollTop = 0;
    this._sharedQuoteId = typeof options.quoteId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(options.quoteId) ? options.quoteId : '';
    this._shareImage = prepareShareImage();
    this.setData({ sharedModel: Boolean(this._sharedQuoteId), activeTab: this._sharedQuoteId ? 'quotes' : 'home' });
    this._theme = theme.create(change => this.setData(change));
    this._networkListener = ({ isConnected }) => {
      if (!this._visible || !this.data.authenticated) return;
      if (isConnected) this.refreshVisible();
      else this.accessUnavailable('网络连接已断开，恢复后重新核对看价权限');
    };
    wx.onNetworkStatusChange?.(this._networkListener);
  },
  onShow() {
    this._visible = true;
    this.setData({ pageVisible: true });
    this._theme?.syncSystem();
    if (api.session()) {
      this.setData({ authenticated: true, noticeAccepted: api.hasCurrentNotice() });
      this.refreshVisible();
      this.startPolling();
    } else {
      this.resetAuthentication(this.data.authenticated ? '登录已过期，请重新微信登录' : '');
    }
  },
  onHide() {
    this._visible = false;
    this._resumeScroll = this.data.canViewQuotes && this.data.activeTab === 'quotes' ? this._scrollTop : 0;
    this.stopPolling();
    this.clearPrices({ pageVisible: false, accessChecked: false, loading: false });
    this.reportPresence(false);
  },
  onUnload() {
    if (this._visible) this.reportPresence(false);
    this._alive = false;
    this._visible = false;
    this.stopPolling();
    this._historySequence++;
    this._accessEpoch++;
    wx.offNetworkStatusChange?.(this._networkListener);
    this._theme?.dispose();
  },
  onPageScroll(event) { this._scrollTop=event.scrollTop || 0; },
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
    this.setData({ activeTab: id, settingsOpen: false }, () => {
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
    if (Number.isInteger(index) && index >= 0 && index < banners.length && index !== this.data.bannerIndex) {
      this.setData({ bannerIndex: index });
    }
  },
  toggleBannerPlayback() { this.setData({ bannerPaused: !this.data.bannerPaused }); },
  openBanner(event) {
    const id = event.currentTarget.dataset.id;
    if (id === 'focus') this.goToQuotes();
    else if (id === 'brand' || id === 'guide') wx.pageScrollTo({ selector: '#cooperation-rules', duration: 250 });
  },
  openSettings() { this.setData({ settingsOpen: !this.data.settingsOpen }); },
  selectTheme(event) { this._theme?.select(event.currentTarget.dataset.theme); },
  onPullDownRefresh() {
    return this.refreshVisible().finally(() => wx.stopPullDownRefresh());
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
    try {
      await requirePrivacyConsent();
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
    this._resumeScroll = 0;
    this.clearPrices({
      authenticated: false, accessChecked: false, account: null, noticeAccepted: false, contacts: [],
      selectedBrand: '', applicationOpen: false, profileAction: '', profileError: '', draftNickname: null, nicknameRejected: false, loading: false, error: message || ''
    });
  },
  clearPrices(changes = {}) {
    this._accessEpoch++;
    this._historySequence++;
    this._history = null;
    this._quotes = [];
    this._refreshing = null;
    this.setData({
      canViewQuotes: false, groups: [], brands: [], modal: null, graph: null, selectedPoint: null,
      historyError: '', historyLoading: false, ...changes
    });
  },
  accessUnavailable(message) {
    this.clearPrices({ accessChecked: false, loading: false, error: message });
  },
  lookupFailure(error) {
    if (error.status === 401 || !api.session()) {
      this.resetAuthentication('登录已过期，请重新微信登录');
    } else {
      this.accessUnavailable(error.message || '无法核对看价权限，请重试');
    }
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
    this.setData({ account, accessChecked: true, authenticated: true, noticeAccepted: api.hasCurrentNotice() });
    if (account.status !== 'unapplied' && this.data.applicationOpen && this.data.profileAction !== 'apply') {
      this.setData({ applicationOpen: false, profileError: '' });
    }
    return true;
  },
  async refresh() {
    const requested = api.session();
    if (!requested) {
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
        if (pendingSessionCheck()) return this.resetAuthentication('登录已过期，请重新微信登录');
        if (!current() || !this.applyAccount(profile?.user)) return;
        this._heartbeatSeconds = Number.isInteger(profile.heartbeatSeconds) && profile.heartbeatSeconds >= 10 && profile.heartbeatSeconds <= 60
          ? profile.heartbeatSeconds : 30;
        this.setData({ contacts: Array.isArray(profile.contacts) ? profile.contacts : [], error: '' });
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
        if (pendingSessionCheck()) return this.resetAuthentication('登录已过期，请重新微信登录');
        if (!current()) return;
        const cachedQuotes = new Map(this._quotes.map(quote => [quote.id, quote]));
        this._quotes = board.quotes.map(quote => {
          const cached = cachedQuotes.get(quote.id);
          return cached && cached.version > quote.version ? cached : quote;
        });
        const brands = view.orderBrands(board.brands);
        const sharedQuote = this.sharedQuote();
        const preferredBrand = sharedQuote ? sharedQuote.brand : this.data.selectedBrand;
        const selected = brands.some(brand => brand.id === preferredBrand) ? preferredBrand : (brands[0]?.id || '');
        this.setData({ canViewQuotes: true, accessChecked: true, brands, selectedBrand: selected, groups: this.visibleGroups(selected) }, () => {
          if (!current()) return;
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
        if (pendingSessionCheck()) return this.resetAuthentication('登录已过期，请重新微信登录');
        if (!current()) return;
        if (error.status === 403) {
          this.accessUnavailable('看价权限已变更，正在重新核对');
          this.setData({ activeTab: 'quotes' });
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
      this.setData({ contacts: Array.isArray(profile.contacts) ? profile.contacts : [], error: '' });
    } catch (error) {
      if (current() || (this._alive && this._accessEpoch === epoch && !api.session())) this.lookupFailure(error);
    }
  },
  async runProfileAction(name, operation) {
    if (this.data.profileAction || !this.data.authenticated || this.data.account?.status !== 'unapplied') return false;
    const requested = api.session(), revision = api.sessionRevision();
    if (!requested) return false;
    this.setData({ profileAction: name, profileError: '' });
    try {
      return await operation(() => this.standsForSession(requested, revision));
    } catch (error) {
      if (this.standsForSession(requested, revision)) this.setData({ profileError: error.message || '操作失败，请重试' });
      else if (this._alive && !api.session() && error.status === 401) this.resetAuthentication('登录已过期，请重新微信登录');
      return false;
    } finally {
      if (this.standsForSession(requested, revision)) this.setData({ profileAction: '' });
    }
  },
  authorizeProfile() {
    return this.runProfileAction('privacy', async current => {
      await requirePrivacyConsent();
      if (!current()) return;
      api.acceptCurrentNotice();
      this.setData({ noticeAccepted: true });
      this.reportPresence(true);
    });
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
      if (event.detail?.errMsg && !/cancel|取消/i.test(event.detail.errMsg)) this.setData({ profileError: '头像选择未完成，可跳过头像并继续申请' });
      return;
    }
    return this.runProfileAction('avatar', async current => {
      if (!api.hasCurrentNotice()) throw new Error('请先阅读并同意隐私说明');
      const encoded = await avatarBase64(path);
      if (!current()) return;
      const result = await api.saveAvatar(encoded);
      this.updateOwnProfile(result, current);
    });
  },
  authorizePhone(event) {
    const code = event.detail?.code;
    if (!code) {
      const message = event.detail?.errMsg || '';
      const quotaExhausted = event.detail?.errno === 1400001 || /no.?quota|次数|额度|资源包/i.test(message);
      const denied = /deny|cancel|disagree|拒绝|取消/i.test(message);
      this.setData({
        profileError: quotaExhausted ? '微信手机号验证额度不足，请联系采销'
          : denied ? '未完成微信手机号授权，可以退出或稍后重试'
          : '手机号授权暂不可用，请联系采销核对小程序认证、接口权限和隐私指引'
      });
      return;
    }
    return this.runProfileAction('phone', async current => {
      if (!api.hasCurrentNotice()) throw new Error('请先阅读并同意隐私说明');
      const result = await api.verifyPhone(code);
      this.updateOwnProfile(result, current);
    });
  },
  changeNickname(event) { this.setData({ draftNickname: event.detail.value, nicknameRejected: false, profileError: '' }); },
  reviewNickname(event) {
    if (event.detail?.pass === false) {
      this.setData({ nicknameRejected: true, profileError: '昵称未通过微信检测，请修改后重新填写' });
    }
  },
  prepareApplication(event) {
    const nickname = String(event.detail?.value?.nickname || '').trim();
    return this.runProfileAction('nickname', async current => {
      if (!api.hasCurrentNotice()) throw new Error('请先阅读并同意隐私说明');
      if (this.data.nicknameRejected) throw new Error('昵称未通过微信检测，请修改后重新填写');
      if (!nickname || Array.from(nickname).length > 32) throw new Error('请输入 1 至 32 字的个人昵称');
      if (!this.data.account.phoneMasked) throw new Error('请先通过微信授权手机号');
      if (nickname !== this.data.account.nickname) {
        const result = await api.saveNickname(nickname);
        if (!this.updateOwnProfile(result, current)) return;
      }
      if (current() && this.data.account.status === 'unapplied') this.setData({ applicationOpen: true });
    });
  },
  closeApplication() {
    if (this.data.profileAction !== 'apply') this.setData({ applicationOpen: false, profileError: '' });
  },
  submitApplication() {
    if (!this.data.applicationOpen) return;
    return this.runProfileAction('apply', async current => {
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
  visibleGroups(brand) {
    if (!this._sharedQuoteId) return view.groups(this._quotes, brand);
    const target = this.sharedQuote();
    if (!target) return [];
    return view.groups(this._quotes.filter(quote => quote.brand === target.brand && quote.model === target.model), target.brand);
  },
  showAllQuotes() {
    this._sharedQuoteId = '';
    this.setData({ sharedModel: false, groups: this.visibleGroups(this.data.selectedBrand) });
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
  selectBrand(event) {
    const id = event.currentTarget.dataset.id;
    if (!this.data.canViewQuotes || !this.data.brands.some(brand => brand.id === id)) return;
    this.setData({ selectedBrand: id, groups: this.visibleGroups(id) }, () => this.reportPresence(true));
  },
  openQuote(event) {
    if (!this.data.canViewQuotes) return;
    const quote = this._quotes.find(value => value.id === event.currentTarget.dataset.id);
    if (!quote) return;
    this.setData({ modal: view.decorate(quote), graph: null, selectedPoint: null, historyError: '' });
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
      this.setData({ modal: view.decorate(result.quote), groups: this.visibleGroups(this.data.selectedBrand), historyLoading: false }, () => this.drawChart());
    } catch (error) {
      if (this._alive && sequence === this._historySequence && error.status === 401 && !api.session()) {
        return this.lookupFailure(error);
      }
      if (!current()) return;
      if (error.status === 403) {
        this.accessUnavailable('看价权限已变更，正在重新核对');
        this.setData({ activeTab: 'quotes' });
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
  async copyContact(event) {
    const contact = this.data.contacts.find(value => value.id === event.currentTarget.dataset.id);
    if (!contact?.wechat) return;
    try {
      await requirePrivacyConsent();
      if (!this._alive || !this.data.contacts.some(value => value.id === contact.id && value.wechat === contact.wechat)) return;
      wx.setClipboardData({
        data: contact.wechat,
        success: () => wx.showToast({ title: '已复制', icon: 'success' }),
        fail: () => wx.showToast({ title: '复制失败，请重试', icon: 'none' })
      });
    } catch (error) {
      if (this._alive) wx.showToast({ title: error.message, icon: 'none' });
    }
  },
  openPrivacy() { if(typeof wx.openPrivacyContract==='function') wx.openPrivacyContract({fail:()=>wx.showToast({title:'隐私指引暂时无法打开',icon:'none'})}); }
});
