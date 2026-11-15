import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuoteAdminAuth, hashAdminPassword } from '../quote-admin-auth.mjs';
import { createQuoteHttpServer } from '../quote-server.mjs';

test('管理员 Cookie 与小程序令牌隔离，变更来源及 JSON 受限，撤除角色或退出即失效', async t => {
  const origin = 'https://admin.example.test';
  const password = 'private-fictional-test-passphrase';
  let verified = true;
  const auth = createQuoteAdminAuth({
    origin, isVerifiedAdmin: id => id === 'trusted-admin' && verified,
    accounts: [{ username: 'administrator', userId: 'trusted-admin', passwordHash: hashAdminPassword(password), permissions: ['quotes'] }]
  });
  const server = createQuoteHttpServer({ dispatch(request) {
    return { status:200, body: { id: request.adminUser?.userId, permissions: request.adminUser?.permissions } };
  } }, { adminAuth: auth, allowedOrigins: ['https://other.example.test'] });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/admin`;
  const call = (route, init = {}) => fetch(base + route, init);
  const login = (source = origin, overrides = {}) => call('/login', {
    method: 'POST', headers: { origin: source, 'content-type':'application/json' },
    body: JSON.stringify({ username:'administrator', password, ...overrides })
  });
  assert.equal((await login('https://other.example.test')).status,403);
  assert.equal((await login(origin,{role:'admin'})).status,401);
  assert.equal((await login(origin,{password:'incorrect'})).status,401);
  assert.equal((await call('/session',{headers:{authorization:'Bearer '+'x'.repeat(43)}})).status,401);
  const response = await login();
  assert.equal(response.status,200);
  const value = response.headers.get('set-cookie');
  assert.match(value,/HttpOnly; SameSite=Strict; Secure/);
  assert.equal((await response.json()).admin.passwordHash,undefined);
  const cookie = value.split(';')[0];
  const cross = await call('/board',{headers:{cookie,origin:'https://other.example.test'}});
  assert.equal(cross.status,403);
  assert.equal(cross.headers.get('access-control-allow-origin'),null);
  assert.equal((await call('/logout',{method:'POST',headers:{origin,cookie}})).status,415);
  assert.equal((await call('/logout',{method:'POST',headers:{cookie,'content-type':'application/json'},body:'{}'})).status,403);
  assert.deepEqual(await (await call('/board',{headers:{cookie}})).json(),{id:'trusted-admin',permissions:['quotes']});
  verified = false;
  assert.equal((await call('/session',{headers:{cookie}})).status,401);
  verified = true;
  assert.equal((await call('/session',{headers:{cookie}})).status,401);
  const newCookie = (await login()).headers.get('set-cookie').split(';')[0];
  assert.equal((await call('/logout',{method:'POST',headers:{cookie:newCookie,origin,'content-type':'application/json'},body:'{}'})).status,200);
  assert.equal((await call('/session',{headers:{cookie:newCookie}})).status,401);
});
