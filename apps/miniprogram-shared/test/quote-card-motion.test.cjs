const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compileFunction } = require('node:vm');
function loadMiniLib(name) {
  const filename = path.join(__dirname, '../lib', name + '.js');
  const mod = { exports: {} };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require'], { filename })(mod, loadMiniLib);
  return mod.exports;
}
const { createQuoteCardMotion } = loadMiniLib('quote-card-motion');
const { groups } = loadMiniLib('quote-view');

function controller(wxApi) {
  const page = {
    _alive: true,
    _visible: true,
    data: {
      activeTab: 'quotes', canViewQuotes: true, navReservedHeight: 64,
      groups: [{ id: 'a' }, { id: 'b' }], quoteCardsOnscreen: []
    },
    setData(patch) {
      for (const [path, value] of Object.entries(patch)) {
        const match = /^quoteCardsOnscreen\[(\d+)\]$/.exec(path);
        if (match) this.data.quoteCardsOnscreen[Number(match[1])] = value;
        else this.data[path] = value;
      }
    }
  };
  return { page, motion: createQuoteCardMotion(page, wxApi) };
}

function observed() {
  const observers = [];
  const fixture = controller({
    createIntersectionObserver(page, options) {
      assert.ok(options.observeAll);
      const observer = {
        relativeToViewport() { return this; },
        observe(selector, callback) { this.callback = callback; },
        disconnect() { this.disconnected = true; },
        report(index, id, ratio) {
          this.callback({ dataset: { cardIndex: index, cardId: id }, intersectionRatio: ratio });
        }
      };
      observers.push(observer);
      return observer;
    }
  });
  return { ...fixture, observers };
}

test('one observer handles entry in both scroll directions and does not restart when prices refresh', () => {
  const { motion, page, observers } = observed();
  motion.sync();
  const [observer] = observers;
  observer.report(0, 'a', 1);
  assert.equal(page.data.quoteCardsOnscreen[0], 'a');
  page.data.groups = [{ id: 'a', price: 99 }, { id: 'b', price: 88 }];
  motion.sync();
  assert.equal(observers.length, 1);
  observer.report(0, 'a', 0);
  assert.equal(page.data.quoteCardsOnscreen[0], null);
  observer.report(0, 'a', .4);
  assert.equal(page.data.quoteCardsOnscreen[0], 'a');
});

test('list replacement, loss of approval and tab departure discard late updates', () => {
  const { motion, page, observers } = observed();
  motion.sync();
  const [first] = observers;
  page.data.groups.reverse();
  first.report(0, 'a', .3);
  assert.deepEqual(page.data.quoteCardsOnscreen, []);
  motion.sync();
  assert.ok(first.disconnected);
  first.report(1, 'a', .8);
  observers[1].report(0, 'b', .8);
  assert.deepEqual(page.data.quoteCardsOnscreen, ['b']);
  page.data.canViewQuotes = false;
  observers[1].report(1, 'a', .5);
  motion.sync();
  assert.ok(observers[1].disconnected);
  assert.deepEqual(page.data.quoteCardsOnscreen, []);
  page.data.activeTab = 'mine';
  page.data.canViewQuotes = true;
  motion.sync();
  assert.equal(observers.length, 2);
});

test('missing or unavailable observers leave the full list accessible', () => {
  for (const wxApi of [{}, { createIntersectionObserver() { throw new Error('unsupported'); } }]) {
    const { page, motion } = controller(wxApi);
    motion.sync();
    assert.deepEqual(page.data.quoteCardsOnscreen, []);
    assert.equal(page.data.groups.length, 2);
  }
});

test('only an actively receiving specification explicitly marked 主收型号 lights its own model', () => {
  const input = [
    ['A', 'full', ['主收型号']], ['A', 'receiving', ['非主收型号']], ['B', 'receiving', ['主收型号']],
    ['C', 'receiving', ['主收型号优先']], ['主收型号', 'receiving', []]
  ].map(([model, status, conditions], i) => ({
    id: 'q' + i, model, brand: 'dji', specification: '主收型号', status, conditions,
    priceChangedAt: '2026-11-26', priceCents: 100
  }));
  const highlighted = groups(input, 'dji').filter(group => group.mainReceiving);
  assert.deepEqual(highlighted.map(group => group.model), ['B']);
});
