// The web admin loads this same catalog as a classic script; the mini program uses require().
const quoteBrands = (() => {
  const brandPresets = [
    ['dji', '大疆'], ['insta360', '影石'], ['canon', '佳能'], ['nikon', '尼康'],
    ['sony', '索尼'], ['sigma', '适马'], ['huawei', '华为'], ['apple', '苹果'],
    ['oppo', 'OPPO'], ['vivo', 'vivo'], ['xiaomi', '小米', 'mi'], ['oneplus', '一加', '1+'],
    ['honor', '荣耀'], ['dyson', '戴森'],
    ['redmi', '红米'],
    ['logitech', '罗技'],
    ['gigabyte', '技嘉'],
    ['msi', '微星'],
    ['colorful', '七彩虹'],
    ['intel', '英特尔'],
    ['amd', 'AMD', '超威'],
    ['zhitai', '致钛'],
    ['acer', '宏碁', '宏基'],
    ['samsung', '三星'],
    ['wd', '西数', '西部数据', 'Western Digital'],
    ['galax', '影驰', 'Galaxy Microsystems'],
    ['nintendo', '任天堂'],
    ['steamdeck', 'Steam Deck', 'Steam掌机'],
    ['instax', '拍立得', '富士拍立得', '富士instax', 'Fujifilm instax'],
    ['lenovo', '联想'],
    ['asus', '华硕'],
    ['mechrevo', '机械革命'],
    ['hp', '惠普', 'Hewlett-Packard', 'Hewlett Packard'],
    ['thinkpad', 'ThinkPad', '联想ThinkPad', 'Lenovo ThinkPad', 'ThinkPad联想']
  ].map(([id, name, ...aliases], rank) => ({ id, name, aliases, rank, logoPath: '/assets/quote-brands/' + id + '.png' }));
  const brandKey = name => name.toLowerCase().replace(/[\s（）()]+/g, '');
  const knownBrands = new Map();
  for (const preset of brandPresets) {
    const { id, name, aliases } = preset;
    for (const alias of [id, name, name + id, id + name, ...aliases]) knownBrands.set(brandKey(alias), preset);
  }

  function presetFor(name) {
    return typeof name === 'string' ? knownBrands.get(brandKey(name)) : undefined;
  }

  function orderBrands(brands, quotes = []) {
    const models = new Map();
    for (const quote of quotes) {
      if (!models.has(quote.brand)) models.set(quote.brand, new Set());
      models.get(quote.brand).add(quote.model);
    }
    const entries = new Map(brandPresets.map(preset => [preset, []]));
    const brandIds = new Set();
    for (const brand of brands || []) {
      if (!brand || typeof brand.id !== 'string' || !brand.id.trim() || typeof brand.name !== 'string' || !brand.name.trim() || brandIds.has(brand.id)) continue;
      brandIds.add(brand.id);
      const key = knownBrands.get(brandKey(brand.name)) || knownBrands.get(brandKey(brand.id)) || brand.id;
      if (!entries.has(key)) entries.set(key, []);
      entries.get(key).push(brand);
    }
    const result = [];
    for (const [key, records] of entries) {
      const preset = typeof key === 'string' ? null : key;
      // Retain the actual backend IDs for quote filtering and shared model links.
      records.sort((a, b) => a.id.localeCompare(b.id));
      const primary = records[0] || preset;
      const distinctModels = new Set();
      let modelCount = 0;
      for (const record of records) {
        const names = models.get(record.id) || new Set();
        const count = Number.isSafeInteger(record.modelCount) && record.modelCount >= 0 ? record.modelCount : names.size;
        if (!count) continue;
        let overlap = 0;
        for (const name of names) {
          if (distinctModels.has(name)) overlap++;
          distinctModels.add(name);
        }
        modelCount += Math.max(0, count - overlap);
      }
      result.push({
        id: primary.id, name: preset ? preset.name : primary.name,
        brandIds: records.map(record => record.id), modelCount,
        presetId: preset ? preset.id : '', logoPath: preset ? preset.logoPath : '', rank: preset ? preset.rank : brandPresets.length
      });
    }
    return result.sort((a, b) => b.modelCount - a.modelCount || a.rank - b.rank || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  return { presets: brandPresets, presetFor, orderBrands };
})();

if (typeof module !== 'undefined') module.exports = quoteBrands;
