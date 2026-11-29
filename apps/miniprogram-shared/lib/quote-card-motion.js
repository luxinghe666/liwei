// Cards are always visible. The observer only starts a short decorative entrance.
function createQuoteCardMotion(page, wxApi) {
  let observer = null;
  let observedIds = [];
  let topInset = 0;

  function canObserve() {
    return page._alive && page._visible && page.data.activeTab === 'quotes' && page.data.canViewQuotes;
  }

  function stop() {
    const previous = observer;
    observer = null;
    observedIds = [];
    previous?.disconnect?.();
    if (page._alive && page.data.quoteCardsOnscreen.length) {
      page.setData({ quoteCardsOnscreen: [] });
    }
  }

  function sync() {
    const groups = page.data.groups;
    if (!canObserve() || !groups.length || typeof wxApi.createIntersectionObserver !== 'function') {
      stop();
      return;
    }
    const inset = page.data.navReservedHeight || 0;
    if (observer && inset === topInset && groups.length === observedIds.length &&
        groups.every((group, index) => group.id === observedIds[index])) return;
    stop();
    try {
      const current = wxApi.createIntersectionObserver(page, { observeAll: true, thresholds: [0, 0.001] });
      observer = current;
      observedIds = groups.map(group => group.id);
      topInset = inset;
      current.relativeToViewport({ top: -inset, bottom: -48 }).observe('.model-group', entry => {
        if (observer !== current || !canObserve()) return;
        const index = Number(entry.dataset?.cardIndex);
        const id = entry.dataset?.cardId;
        if (!Number.isInteger(index) || !id || page.data.groups[index]?.id !== id) return;
        const next = entry.intersectionRatio > 0 ? id : null;
        if ((page.data.quoteCardsOnscreen[index] || null) !== next) {
          page.setData({ ['quoteCardsOnscreen[' + index + ']']: next });
        }
      });
    } catch (_) {
      stop();
    }
  }

  return { sync, stop };
}

module.exports = { createQuoteCardMotion };
