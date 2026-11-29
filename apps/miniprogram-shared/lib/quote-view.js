const { orderBrands } = require('./quote-brands');

function money(cents) {
  if (!Number.isSafeInteger(cents)) return '—';
  const sign = cents < 0 ? '-' : '', abs = Math.abs(cents), whole = Math.floor(abs / 100), fraction = String(abs % 100).padStart(2, '0');
  return sign + String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction === '00' ? '' : '.' + fraction);
}
function parsePrice(value) {
  const raw = String(value || '').trim();
  if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/.test(raw)) throw new Error('请输入有效价格，最多两位小数');
  const parts = raw.split('.'), cents = Number(parts[0]) * 100 + Number((parts[1] || '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > 100000000) throw new Error('价格须大于 0 且不超过 1,000,000 元');
  return cents;
}
function dateLabel(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return '更新时间待核实';
  const d = new Date(Date.parse(value) + 8 * 3600000);
  return `更新于${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}
function decorate(q) {
  const delta = q.status === 'full' ? null : q.deltaCents;
  const details = Array.isArray(q.displayConditions)
    ? q.displayConditions.filter(term => typeof term === 'string' && term.trim())
    : [];
  return Object.assign({}, q, { priceText: money(q.priceCents), updatedText: dateLabel(q.updatedAt), conditionText: ['现款', '含运', ...details].join(' | '),
    cashPayment: true, taxIncluded: true, freightIncluded: true,
    detailConditionText: details.join(' | '),
    statusText: q.status === 'full' ? '已收满' : '收货中', deltaText: delta === null || delta === undefined ? '' : delta > 0 ? '▲ ' + money(delta) : delta < 0 ? '▼ ' + money(-delta) : '— 持平', deltaClass: delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat' });
}
function groups(quotes, brand, brandIds = [brand]) {
  const indexed = new Map();
  (quotes || []).filter(q => !brand || brandIds.includes(q.brand)).forEach(q => {
    const key = JSON.stringify([brand || q.brand, q.model]);
    if (!indexed.has(key)) indexed.set(key, { id: key, brand: q.brand, model: q.model, quotes: [], receiving: false, mainReceiving: false, latest: '' });
    const group = indexed.get(key); group.quotes.push(decorate(q)); group.receiving = group.receiving || q.status === 'receiving';
    if (q.status === 'receiving' && Array.isArray(q.conditions) && q.conditions.includes('主收型号')) group.mainReceiving = true;
    if (q.priceChangedAt > group.latest) group.latest = q.priceChangedAt;
  });
  return Array.from(indexed.values()).map(g => { g.quotes.sort((a,b) => Number(b.status === 'receiving') - Number(a.status === 'receiving') || String(b.priceChangedAt).localeCompare(String(a.priceChangedAt)) || a.id.localeCompare(b.id)); return g; })
    .sort((a,b) => Number(b.receiving) - Number(a.receiving) || b.latest.localeCompare(a.latest) || a.id.localeCompare(b.id));
}
function chart(history, width, height) {
  const points = history.points || [], left = 24, right = width - 24, top = 18, bottom = height - 22;
  const prices = points.map(p => p.priceCents), min = prices.length ? Math.min.apply(null, prices) : 0, max = prices.length ? Math.max.apply(null, prices) : 0;
  const start = Date.parse(history.from + 'T00:00:00+08:00'), end = Date.parse(history.to + 'T00:00:00+08:00');
  const nodes = points.map((p,index) => {
    const x = end > start ? left + (Date.parse(p.date + 'T00:00:00+08:00') - start) / (end - start) * (right - left) : (left + right) / 2;
    const y = max === min ? (top + bottom) / 2 : bottom - (p.priceCents - min) / (max - min) * (bottom - top);
    const delta = p.deltaCents;
    return Object.assign({}, p, { index, x, y, priceText: money(p.priceCents), shortDate: p.date.slice(5).replace('-', '/'),
      deltaText: p.previousDate && delta !== null ? `较上一有效记录（${p.previousDate}）${delta > 0 ? '上涨 ¥' + money(delta) : delta < 0 ? '下跌 ¥' + money(-delta) : '持平'}` : '无上一有效记录可比',
      style: `left:${x}px;top:${y}px;` });
  });
  const lines = nodes.slice(1).map((p,i) => { const previous = nodes[i], dx = p.x - previous.x, dy = p.y - previous.y; return { id: p.date, style: `left:${previous.x}px;top:${previous.y}px;width:${Math.sqrt(dx*dx+dy*dy)}px;transform:rotate(${Math.atan2(dy,dx)*180/Math.PI}deg);` }; });
  return { nodes, lines, minText: points.length ? money(min) : '—', maxText: points.length ? money(max) : '—', startLabel: history.from, endLabel: history.to };
}
module.exports = { orderBrands, money, parsePrice, dateLabel, decorate, groups, chart };
