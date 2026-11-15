function orderBrands(brands) {
  const order = ['大疆', '影石', '佳能', '尼康', '索尼', '适马'];
  const labels = { dji: '大疆', insta360: '影石' };
  const rank = name => order.indexOf(name) < 0 ? order.length : order.indexOf(name);
  // Display names only: retain API IDs so quote filtering and stored histories stay intact.
  return (brands || []).filter(b => b && typeof b.id === 'string' && b.id && typeof b.name === 'string' && b.name)
    .map(b => Object.assign({}, b, { name: labels[b.id.toLowerCase()] || labels[b.name.toLowerCase()] || b.name }))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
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
const taxCondition = '含税（型号对应）';
const inactiveLabel = /(?:仅收|仅限|仅|尚|仍|从)?未(?:曾)?激活(?:未使用|未用)?/g;
function withoutInactiveLabel(value) {
  return value.replace(inactiveLabel, '').replace(/[（(]\s*[）)]/g, '').trim();
}
function activatedLabel(value) {
  const label = withoutInactiveLabel(value);
  const explicit = label.match(/已(?:经)?激活(?:后?未使用|后?未用|使用过|过)?|激活(?:后?未使用|后?未用|使用过|过)/);
  if (explicit) return explicit[0];
  return /(?:^|[\s（(，、/]|仅(?:收|限)?)激活(?:$|[\s）)，、/])/.test(label) ? '激活' : '';
}
function quoteConditions(quote) {
  const saved = (quote.conditions || [])
    .flatMap(value => value.split(/[|｜·]/))
    .map(value => value.trim())
    .filter(Boolean);
  const explicitActivation = saved.filter(value => activatedLabel(value));
  const titleActivation = activatedLabel(quote.specification || '') || activatedLabel(quote.model || '');
  const terms = explicitActivation.length || titleActivation ? saved.map(withoutInactiveLabel).filter(Boolean) : saved;
  const packaging = terms.filter(value => /原封|拆封|开封/.test(value) && value !== '原封');
  const activated = terms.filter(value => activatedLabel(value));
  const unactivated = terms.filter(value => value.match(inactiveLabel));
  const activation = activated.find(value => /未使用|未用/.test(value)) || activated[0] || titleActivation || unactivated[0] || '未激活';
  const standard = ['未绑未锁', '非定制机', '非租赁机', '非国补', '淘天未销售'];
  const extra = terms.filter(value =>
    !['原封', '现款', '含票', '含税', '含运', ...standard].includes(value) &&
    !activated.includes(value) && !unactivated.includes(value) &&
    !/^含税[（(]型号对应[）)]$/.test(value));
  return [...new Set([...(packaging.length ? packaging : ['原封']), activation, ...standard, ...extra, taxCondition])];
}
function decorate(q) {
  const delta = q.status === 'full' ? null : q.deltaCents;
  // Confirmed quotation policy applies to every row. Keep stored identity and history untouched.
  const details = quoteConditions(q);
  return Object.assign({}, q, { priceText: money(q.priceCents), updatedText: dateLabel(q.updatedAt), conditionText: ['现款', '含运', ...details].join(' | '),
    cashPayment: true, taxIncluded: true, freightIncluded: true,
    detailConditionText: details.join(' | '),
    statusText: q.status === 'full' ? '已收满' : '收货中', deltaText: delta === null || delta === undefined ? '' : delta > 0 ? '▲ ' + money(delta) : delta < 0 ? '▼ ' + money(-delta) : '— 持平', deltaClass: delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat' });
}
function groups(quotes, brand) {
  const indexed = new Map();
  (quotes || []).filter(q => !brand || q.brand === brand).forEach(q => {
    const key = JSON.stringify([q.brand, q.model]);
    if (!indexed.has(key)) indexed.set(key, { id: key, brand: q.brand, model: q.model, quotes: [], receiving: false, latest: '' });
    const group = indexed.get(key); group.quotes.push(decorate(q)); group.receiving = group.receiving || q.status === 'receiving';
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
