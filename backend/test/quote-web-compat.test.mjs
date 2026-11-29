import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const catalogScript = await readFile(new URL('../../apps/miniprogram-shared/lib/quote-brands.js', import.meta.url), 'utf8');

test('web console renders quotes and retains filters without newer browser APIs', async () => {
  const source = await readFile(new URL('../../apps/quote-admin/admin.js', import.meta.url), 'utf8');
  class LegacySearchParams extends URLSearchParams {
    get size() { return undefined; }
  }
  const content = {};
  const element = { addEventListener() {}, querySelector: () => content };
  const requests = [];
  const replies = {
    '/api/v1/admin/board': { brands: [{ id: 'dji', modelCount: 1 }, { id: '索尼', modelCount: 2 }, { id: '佳能', modelCount: 0 }], quotes: [
      { id: 'q-1', brand: 'dji', model: 'Action', specification: '标准套装', conditions: ['列表隐藏的收货条件'], priceCents: 129900, status: 'receiving' },
      { id: 'q-2', brand: 'dji', model: 'Action', specification: '全能套装', conditions: [], priceCents: 159900, status: 'receiving' },
      { id: 'q-3', brand: '索尼', model: 'Alpha 7 V', conditions: [], priceCents: 1220000, status: 'receiving' },
      { id: 'q-4', brand: '索尼', model: 'G Master', conditions: [], priceCents: 890000, status: 'full' }
    ] },
    '/api/v1/admin/users?offset=30&status=pending': { users: [], count: 61 }
  };
  const context = vm.createContext({
    document: { querySelector: () => element, addEventListener() {} },
    URLSearchParams: LegacySearchParams,
    fetch: async path => {
      if (path.endsWith('/session')) return new Promise(() => {});
      requests.push(path);
      assert.ok(replies[path], `Unexpected request: ${path}`);
      return { ok: true, json: async () => replies[path] };
    }
  });
  vm.runInContext(catalogScript, context);
  vm.runInContext('Object.hasOwn = undefined;\n' + source, context);
  await vm.runInContext("admin = { permissions: ['quotes', 'users'] }; section = 'quotes'; loadSection()", context);
  assert.match(content.innerHTML, /大疆[\s\S]*Action/);
  assert.match(content.innerHTML, /<option value="索尼">索尼<\/option>[\s\S]*<option value="dji">大疆<\/option>[\s\S]*<option value="佳能">佳能<\/option>/);
  assert.ok(content.innerHTML.indexOf('Alpha 7 V') < content.innerHTML.indexOf('Action'));
  assert.match(content.innerHTML, /3 个型号 · 4 条报价/);
  assert.match(content.innerHTML, /标准套装/);
  assert.doesNotMatch(content.innerHTML, /列表隐藏的收货条件/);
  vm.runInContext("brandFilter = 'dji'; render()", context);
  assert.match(content.innerHTML, /<option value="dji" selected>/);
  assert.match(content.innerHTML, /1 个型号 · 2 条报价/);
  assert.doesNotMatch(content.innerHTML, /Alpha 7 V/);
  const aliased = { brands: [
    { id: 'APPLE', name: 'Apple', modelCount: 1 }, { id: '苹果', name: '苹果', modelCount: 1 }
  ], quotes: [
    { id: 'q-a', brand: 'APPLE', model: '同一型号', specification: '规格一', conditions: [], priceCents: 200000, status: 'receiving' },
    { id: 'q-b', brand: '苹果', model: '同一型号', specification: '规格二', conditions: ['主收型号'], priceCents: 300000, status: 'receiving' }
  ] };
  context.aliases = aliased;
  const desktop = vm.runInContext("desktopLayout = true; brandFilter = ''; renderQuotes(aliases)", context);
  assert.match(desktop, /1 个型号 · 2 条报价/);
  assert.ok(desktop.includes('暂无报价 · ' + vm.runInContext('quoteBrands.presets.length - 1', context)));
  assert.match(desktop, /quote-brands\/apple\.png/);
  assert.match(desktop, /quote-brands\/thinkpad\.png/);
  assert.match(desktop, /归档 APPLE/);
  assert.match(desktop, /归档 苹果/);
  assert.match(desktop, /class="main-quote-label">主收/);
  assert.deepEqual(Array.from(vm.runInContext("conditionList('现款\\n原封', true, ['现款','主收型号','原封'])", context)), ['现款','主收型号','原封']);
  assert.deepEqual(Array.from(vm.runInContext("conditionList('现款', false, ['主收型号','现款'])", context)), ['现款']);
  vm.runInContext("desktopLayout = false", context);
  assert.equal(vm.runInContext("brandName('constructor')", context), 'constructor');
  await vm.runInContext("section = 'users'; offsets.users = 30; loadSection()", context);
  assert.deepEqual(requests, Object.keys(replies));
  assert.match(content.innerHTML, /第 31–60 条，共 61 条/);
});

test('startup connection errors retain the restore flow and do not demand the password', async () => {
  const source = await readFile(new URL('../../apps/quote-admin/admin.js', import.meta.url), 'utf8');
  const app = { addEventListener() {} };
  const context = vm.createContext({
    document: { querySelector: () => app, addEventListener() {} },
    fetch: async () => { throw new Error('offline'); },
    clearTimeout() {}
  });
  vm.runInContext(source, context);
  await vm.runInContext('restoreDashboard()', context);
  assert.match(app.innerHTML, /暂时无法恢复登录/);
  assert.match(app.innerHTML, /data-action="restore-session"/);
  assert.doesNotMatch(app.innerHTML, /name="password"/);
});

test('manual desktop and mobile brand choices rank the empty shelf locally while published brands keep model order', async () => {
  const source = await readFile(new URL('../../apps/quote-admin/admin.js', import.meta.url), 'utf8');
  const saved = new Map();
  const data = { brands: [{ id: 'DJI', modelCount: 4 }, { id: 'SONY', modelCount: 1 }], quotes: [] };
  function open() {
    const handlers = {};
    const content = {};
    const app = {
      addEventListener: (name, handler) => { handlers[name] = handler; },
      querySelector: selector => selector === '#content' ? content : null
    };
    const context = vm.createContext({
      document: { querySelector: () => app, addEventListener() {} },
      localStorage: { getItem: key => saved.get(key) || null, setItem: (key, value) => saved.set(key, value) },
      fetch: () => new Promise(() => {}), data
    });
    vm.runInContext(catalogScript, context);
    vm.runInContext(source, context);
    vm.runInContext("admin = { permissions: ['quotes'] }; section = 'quotes'; pages.quotes = data; desktopLayout = true; render()", context);
    const click = id => handlers.click({ target: { closest: () => ({ dataset: { action: 'filter-brand', id } }) } });
    function shelf(open) {
      const grid = {};
      handlers.toggle({ target: { open, classList: { contains: () => true }, querySelector: () => grid } });
      return grid.innerHTML;
    }
    const emptyIds = () => [...content.innerHTML.split('class="empty-brand-grid">')[1].split('</div>')[0].matchAll(/data-id="([^"]+)"/g)].map(match => match[1]);
    return { context, content, handlers, click, shelf, emptyIds };
  }
  const page = open();
  const original = page.emptyIds();
  await page.click('SONY');
  assert.ok(page.content.innerHTML.indexOf('data-id="DJI"') < page.content.innerHTML.indexOf('data-id="SONY"'));
  page.shelf(true);
  await page.click('thinkpad');
  await page.click('thinkpad');
  assert.deepEqual(page.emptyIds(), original);
  page.shelf(false);
  assert.match(page.shelf(true), /^<button[^>]+data-id="thinkpad"/);
  page.shelf(false);
  vm.runInContext('desktopLayout = false; render()', page.context);
  page.handlers.change({ target: { id: 'brand-filter', value: 'redmi' } });
  let next = open();
  assert.deepEqual(next.emptyIds().slice(0, 2), ['thinkpad', 'redmi']);
  next.shelf(true);
  await next.click('redmi');
  next.shelf(false);
  data.brands = [];
  next = open();
  assert.deepEqual(next.emptyIds().slice(0, 4), ['redmi', 'thinkpad', 'sony', 'dji']);
});

test('web quote and purchasing editors retain legacy brand IDs and conditions while saving new selections', async () => {
  const source = await readFile(new URL('../../apps/quote-admin/admin.js', import.meta.url), 'utf8');
  const stub = { addEventListener() {} };
  const context = vm.createContext({
    document: { querySelector: () => stub, addEventListener() {} },
    crypto: globalThis.crypto,
    fetch: async () => new Promise(() => {})
  });
  vm.runInContext(catalogScript, context);
  vm.runInContext(source, context);
  let submit;
  let markup;
  let saved;
  context.openDialog = (title, html, callback) => { markup = html; submit = callback; };
  context.api = async (url, options) => { saved = options.data; return {}; };
  const quote = { id: 'q-legacy', brand: 'APPLE', model: '一款型号', specification: '规格 A', priceCents: 10000, status: 'receiving', conditions: ['含票', '主收型号', '原封'], version: 7 };
  const contact = { id: 'c-first', name: '采销甲', wechat: 'test-only', brands: ['Apple', '其他老品牌'] };
  context.quote = quote;
  context.contact = contact;
  vm.runInContext("pages.quotes = { quotes: [quote], brands: [] }; editQuote(quote)", context);
  assert.match(markup, /name="mainReceiving" checked/);
  assert.match(markup, /<option value="戴森">/);
  const form = new URLSearchParams({ brand: '苹果', model: quote.model, specification: quote.specification, price: '100', status: 'receiving', conditions: '含票\n原封', mainReceiving: 'on' });
  await submit(form);
  assert.equal(saved.brand, 'APPLE');
  assert.deepEqual([...saved.conditions], quote.conditions);
  form.delete('mainReceiving');
  await submit(form);
  assert.deepEqual([...saved.conditions], ['含票', '原封']);
  vm.runInContext("pages.contacts = { contacts: [contact], version: 5 }; editContact(contact)", context);
  assert.match(markup, /name="presetBrand" value="apple" checked/);
  const selections = new URLSearchParams({ name: contact.name, wechat: contact.wechat, brands: '其他老品牌、Dyson、自定义' });
  selections.append('presetBrand', 'apple');
  selections.append('presetBrand', 'huawei');
  await submit(selections);
  assert.deepEqual([...saved.contacts[0].brands], ['Apple', '其他老品牌', '华为', '戴森', '自定义']);
  assert.equal(saved.version, 5);
});
