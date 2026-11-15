import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('web console renders quotes and retains filters without newer browser APIs', async () => {
  const source = await readFile(new URL('../../apps/quote-admin/admin.js', import.meta.url), 'utf8');
  class LegacySearchParams extends URLSearchParams {
    get size() { return undefined; }
  }
  const content = {};
  const element = { addEventListener() {}, querySelector: () => content };
  const requests = [];
  const replies = {
    '/api/v1/admin/board': { brands: [{ id: 'Sony' }, { id: 'dji' }], quotes: [
      { id: 'q-1', brand: 'dji', model: 'Action', conditions: [], priceCents: 129900, status: 'receiving' }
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
  vm.runInContext('Object.hasOwn = undefined;\n' + source, context);
  await vm.runInContext("admin = { permissions: ['quotes', 'users'] }; section = 'quotes'; loadSection()", context);
  assert.match(content.innerHTML, /大疆[\s\S]*Action/);
  assert.equal(vm.runInContext("brandName('constructor')", context), 'constructor');
  await vm.runInContext("section = 'users'; offsets.users = 30; loadSection()", context);
  assert.deepEqual(requests, Object.keys(replies));
  assert.match(content.innerHTML, /第 31–60 条，共 61 条/);
});
