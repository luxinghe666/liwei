import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { createQuoteService, initializeQuoteSchema, beijingDay } from '../quote-service.mjs';
import { createQuoteHttpServer, validateQuoteEnvironment } from '../quote-server.mjs';
import { createQuoteAdminAuth, hashAdminPassword } from '../quote-admin-auth.mjs';

const wxConfig = { appId: 'wx1111111111111111', appSecret: 'fictional-unit-only' };
const adminPassword = 'fictional-test-only-' + process.pid;
const accounts = [{username:'test-admin',userId:'u-admin',passwordHash:hashAdminPassword(adminPassword),permissions:['quotes','users','presence','settings','audit']}];
const approveFixtureSQL = "INSERT OR IGNORE INTO quote_applications(user_id,state,reason,version,updated_at) VALUES (?,'approved','隔离报价回归夹具',1,?)";
const testOrigin = 'http://127.0.0.1:18943';
const commonDisplayConditions = ['未绑未锁', '非定制机', '非租赁机', '非国补', '淘天未销售', '含税（型号对应）'];
const adminSetup = service => createQuoteAdminAuth({ origin:testOrigin, accounts, isVerifiedAdmin:service.isVerifiedAdmin });
const isOk = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
async function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fictional-quote-'));
  const dbPath = join(dir, 'longcheng.sqlite');
  const db = new DatabaseSync(dbPath); initializeQuoteSchema(db);
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?)').run('u-admin', 'old-admin', '虚构管理员', null, '["admin"]', 'old-password-unchanged', '2026-11-01T00:00:00.000Z');
  db.prepare('INSERT INTO wechat_identities VALUES(?,?,?,?)').run(wxConfig.appId, 'openid_admin', 'u-admin', '2026-11-01T00:00:00.000Z');
  db.exec('CREATE TABLE orders(id TEXT PRIMARY KEY,data TEXT);');
  db.prepare('INSERT INTO orders VALUES(?,?)').run('archived-order','{"private":"must stay archived","qty":13}');
  db.close();
  let current = '2026-11-14T07:30:00.000Z';
  const config = { dbPath, wechatConfig: wxConfig, localTestOnly: true, wechatProvider: { exchange: async ({code}) => ({ openid: 'openid_' + code }) }, clock: () => current, ...extra };
  let service = createQuoteService(config), adminAuth = adminSetup(service), server = createQuoteHttpServer(service,{adminAuth});
  let adminCookie;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let base = `http://127.0.0.1:${server.address().port}`;
  const stop = async () => { await new Promise(resolve => server.close(resolve)); service.close(); };
  t.after(async () => { await stop(); rmSync(dir, {recursive: true, force: true}); });
  const request = async (method, path, body, token, key, cookie) => {
    const response = await fetch(base + '/api/v1' + path, {method, headers: {'content-type':'application/json', ...(token ? {authorization:'Bearer ' + token} : {}), ...(key ? {'Idempotency-Key':key} : {}), ...(path.startsWith('/admin/') ? {origin:testOrigin} : {}), ...(cookie ? {cookie} : {})}, ...(body === undefined ? {} : {body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  };
  const inspect = fn => {const db=new DatabaseSync(dbPath);try{return fn(db);}finally{db.close();}};
  const seed = ({id='q-a',brand='虚构品牌',model='虚构型号',specification='虚构标准套装',conditions=['虚构未激活条件'],status='receiving',price=10000,at='2026-11-12T06:00:00.000Z',events=[]}={}) => inspect(db=>{
    db.prepare('INSERT INTO quote_catalog VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,brand,model,specification,JSON.stringify(conditions),price,status,1,at,at);
    for(const [publishedAt,priceCents] of events)db.prepare('INSERT INTO quote_price_events(quote_id,price_cents,published_at,actor_id,source) VALUES(?,?,?,?,?)').run(id,priceCents,publishedAt,'fixture','fictional-test');
  });
  async function openAdmin() {
    const response = await fetch(base+'/api/v1/admin/login',{method:'POST',headers:{'content-type':'application/json',origin:testOrigin},
      body:JSON.stringify({username:'test-admin',password:adminPassword})});
    assert.equal(response.status,200);
    adminCookie=response.headers.get('set-cookie').split(';',1)[0];
  }
  function serviceTestGrant(id) {
    // Isolated fixture for quotation regressions. Approval API is covered by access workflow tests.
    inspect(db=>db.prepare(approveFixtureSQL).run(id, current));
  }
  async function login(code, grant = true) {
    const session=isOk(await request('POST','/auth/wechat',{code}));
    if(grant) serviceTestGrant(session.user.id);
    if(code==='admin' && !adminCookie) await openAdmin();
    return session;
  }
  return {request,inspect,seed,config,dbPath,dir,time:at=>{current=at;},login, openAdmin, adminCookie:()=>adminCookie, adminAuth:()=>adminAuth,
    edit:(method,path,body,token,key)=> request(method,path.replace(/^\/quote-board(?=\/|$)/,'/admin/quotes'),body,undefined,key,token ? adminCookie : undefined),
    restart:async()=>{await stop();service=createQuoteService(config);adminAuth=adminSetup(service);server=createQuoteHttpServer(service,{adminAuth});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${server.address().port}`;if(adminCookie) await openAdmin();},
    service:()=>service,base:()=>base};
}

test('微信新用户无需邀请码，审核前不能看价；原核验管理员只能通过网页改价', async t=>{
  const f=await fixture(t);f.seed();
  assert.equal((await f.request('GET','/quote-board')).status,401);
  const viewer=await f.login('viewer',false);
  assert.equal((await f.request('GET','/quote-board',undefined,viewer.token)).status,403);
  assert.equal(isOk(await f.request('GET','/me',undefined,viewer.token)).user.status,'unapplied');
  await f.login('viewer');
  const board=isOk(await f.request('GET','/quote-board',undefined,viewer.token));assert.equal(board.quotes.length,1);assert.equal(board.contactsConfigured,false);
  const row=f.inspect(db=>db.prepare('SELECT * FROM users WHERE id=?').get(viewer.user.id));assert.equal(row.display_name,'微信用户');assert.equal(row.roles,'["viewer"]');assert.equal(row.merchant_id,null);
  const denied=await f.request('PATCH','/quote-board/q-a',{priceCents:12000,status:'receiving',version:1},viewer.token,'save-viewer');assert.equal(denied.status,404);
  const admin=await f.login('admin');
  assert.equal((await f.request('PATCH','/quote-board/q-a',{priceCents:12000,status:'receiving',version:1},admin.token,'old-admin')).status,404);
  assert.equal((await f.request('GET','/admin/board',undefined,admin.token)).status,401);
  const changed=isOk(await f.edit('PATCH','/quote-board/q-a',{priceCents:12000,status:'receiving',version:1},admin.token,'save-admin'));assert.equal(changed.quote.priceCents,12000);
  assert.equal(f.inspect(db=>db.prepare('SELECT password_hash FROM users WHERE id=?').get('u-admin')).password_hash,'old-password-unchanged');
  assert.deepEqual(f.inspect(db=>db.prepare('SELECT * FROM orders').all()).map(r=>({...r})),[{id:'archived-order',data:'{"private":"must stay archived","qty":13}'}]);
  const exposed=JSON.stringify(board);for(const field of ['openid','merchantId','password_hash','targetQty','remainingQty','archived-order'])assert.equal(exposed.includes(field),false);
});

test('客户端报价列表、详情和走势使用同一收货条件，不补写原封或未激活', async t => {
  const f = await fixture(t);
  const defaults = commonDisplayConditions;
  const raw = ['原封｜未激活', '含税（型号对应）', '配件齐全'];
  f.seed({ id: 'q-active', specification: '激活含税', conditions: [], price: 262000, events: [['2026-11-13T06:00:00.000Z', 260000]] });
  f.seed({ id: 'q-explicit', specification: '标准套装', conditions: raw });
  f.seed({ id: 'q-stale-label', specification: '激活含税', conditions: ['拆封', '未激活', '配件齐全'] });
  const { token } = await f.login('viewer');
  const get = async path => isOk(await f.request('GET', path, undefined, token));
  const { quotes } = await get('/quote-board');
  const active = quotes.find(q => q.id === 'q-active');
  assert.deepEqual(active.displayConditions, defaults);
  assert.equal(active.priceCents, 262000);
  assert.equal(active.specification, '激活含税');
  assert.deepEqual(active.conditions, []);
  assert.deepEqual((await get('/quote-board/q-active')).quote, active);
  const history = await get('/quote-board/q-active/history');
  assert.deepEqual(history.quote, active);
  assert.equal(history.points[0].priceCents, 260000);
  const expected = ['原封', '未激活', ...defaults.slice(0, -1), '配件齐全', defaults.at(-1)];
  assert.deepEqual(quotes.find(q => q.id === 'q-explicit').displayConditions, expected);
  assert.deepEqual(quotes.find(q => q.id === 'q-explicit').conditions, raw);
  assert.deepEqual(quotes.find(q => q.id === 'q-stale-label').displayConditions, ['拆封', ...expected.slice(2)]);
  await f.openAdmin();
  const adminBoard = isOk(await f.request('GET', '/admin/board', undefined, undefined, undefined, f.adminCookie()));
  assert.deepEqual(adminBoard.quotes.find(q => q.id === 'q-explicit').conditions, raw);
  assert.equal(Object.hasOwn(adminBoard.quotes[0], 'displayConditions'), false);
});

test('登录只接受 code，不能通过角色昵称或旧邀请授予管理员',async t=>{
  const f=await fixture(t);
  for(const extra of [{roles:['admin']},{isAdmin:true},{nickname:'管理员'},{phone:'123'},{inviteToken:'fake'},{portal:'internal'}])assert.equal((await f.request('POST','/auth/wechat',{code:'viewer',...extra})).status,400);
  assert.equal((await f.request('POST','/auth/login',{username:'old-admin',password:'anything'})).status,404);
  assert.throws(()=>createQuoteService({production:true,dbPath:f.dbPath,wechatProvider:{exchange(){}}}),/隔离测试/);
  assert.throws(()=>createQuoteService({dbPath:f.dbPath,wechatProvider:{exchange(){}}}),/隔离测试/);
});

test('权限每次从后端读取；过期、撤销绑定及退出登录立即生效',async t=>{
  const f=await fixture(t);f.seed();const a=await f.login('admin');
  f.inspect(db=>db.prepare('UPDATE users SET roles=? WHERE id=?').run('["viewer"]','u-admin'));
  assert.equal((await f.edit('PATCH','/quote-board/q-a',{priceCents:12000,status:'receiving',version:1},a.token,'save-demoted')).status,401);
  assert.equal(isOk(await f.request('GET','/me',undefined,a.token)).user.status,'approved');
  const v=await f.login('viewer');isOk(await f.request('POST','/auth/logout',{},v.token));assert.equal((await f.request('GET','/quote-board',undefined,v.token)).status,401);
  f.time(new Date(Date.parse(a.expiresAt)+1).toISOString());assert.equal((await f.request('GET','/quote-board',undefined,a.token)).status,401);
});

test('仅展示已配置的全部采销，不按品牌过滤、不透露配置其他字段',async t=>{
  const f=await fixture(t);f.seed({brand:'品牌甲'});f.seed({id:'q-b',brand:'品牌乙'});
  f.inspect(db=>db.prepare('INSERT INTO quote_settings VALUES(?,?)').run('contacts',JSON.stringify([{id:'x',name:'虚构测试采销甲',brands:['品牌甲'],wechat:'FICTIONAL_CONTACT_A',private:'secret'},{id:'y',name:'虚构测试采销乙',brands:['品牌乙'],wechat:'FICTIONAL_CONTACT_B'}])));
  const v=await f.login('viewer');const b=isOk(await f.request('GET','/quote-board',undefined,v.token));assert.equal(b.contacts.length,2);assert.equal(b.contactsConfigured,true);assert.equal(b.contacts[0].private,undefined);
});

test('佳能尼康适马索尼没有报价也返回；保留任意旧品牌且不生成虚构产品',async t=>{
  const f=await fixture(t),v=await f.login('viewer');
  const empty=isOk(await f.request('GET','/quote-board',undefined,v.token));
  const requested=['佳能','尼康','索尼','适马'];
  assert.deepEqual(empty.brands,requested.map(name=>({id:name,name,modelCount:0})));
  assert.deepEqual(empty.quotes,[]);
  f.seed({id:'existing-canon',brand:'佳能'});f.seed({id:'existing-other',brand:'已有其他品牌'});
  const before=f.inspect(db=>db.prepare('SELECT * FROM quote_catalog ORDER BY id').all());
  const board=isOk(await f.request('GET','/quote-board',undefined,v.token));
  assert.deepEqual(board.brands.map(brand=>[brand.id,brand.modelCount]),[
    ['佳能',1],['已有其他品牌',1],['尼康',0],['索尼',0],['适马',0]
  ]);
  assert.equal(board.quotes.length,2);
  assert.deepEqual(f.inspect(db=>db.prepare('SELECT * FROM quote_catalog ORDER BY id').all()),before);
  assert.equal(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM quote_price_events').get()).n,0);
});

test('小程序和网页管理后台按已发布的不同型号数排序，下架或重发后同时更新', async t => {
  const f = await fixture(t);
  f.seed({ id: 'dji-phone', brand: 'DJI', model: 'Mini 2', specification: '手机版' });
  f.seed({ id: 'dji-camera', brand: 'DJI', model: 'Mini 2', specification: '相机版' });
  f.seed({ id: 'dji-pocket', brand: 'DJI', model: 'Pocket 3', status: 'full' });
  f.seed({ id: 'insta-one', brand: 'Insta360', model: 'X4' });
  f.seed({ id: 'insta-two', brand: 'Insta360', model: 'X5' });
  f.seed({ id: 'canon-one', brand: '佳能', model: 'EOS R5' });
  f.seed({ id: 'canon-two', brand: '佳能', model: 'EOS R6' });
  f.seed({ id: 'canon-three', brand: '佳能', model: 'EOS R7', status: 'full' });
  const viewer = await f.login('viewer');
  const admin = await f.login('admin');
  const board = async () => isOk(await f.request('GET', '/quote-board', undefined, viewer.token));
  const fromAdmin = async (method, path, body) =>
    isOk(await f.request(method, path, body, undefined, undefined, f.adminCookie()));
  const rank = brands => brands.map(({ id, modelCount }) => [id, modelCount]);
  const published = [['佳能', 3], ['DJI', 2], ['Insta360', 2], ['尼康', 0], ['索尼', 0], ['适马', 0]];
  const assertPublishedRanking = async expected => {
    const { brands } = await board();
    assert.deepEqual(rank(brands), expected);
    assert.deepEqual((await fromAdmin('GET', '/admin/board')).brands, brands);
  };

  await assertPublishedRanking(published);
  isOk(await f.edit('DELETE', '/quote-board/canon-three/model', undefined, admin.token));
  await assertPublishedRanking([
    ['DJI', 2], ['Insta360', 2], ['佳能', 2], ['尼康', 0], ['索尼', 0], ['适马', 0]
  ]);
  const { drafts: [draft] } = await fromAdmin('GET', '/admin/drafts');
  await fromAdmin('POST', '/admin/drafts/' + draft.id + '/publish', {});
  await assertPublishedRanking(published);
});

test('同型号不拆组；组内收货优先，全收满组最后；调价排序不受状态切换影响',async t=>{
  const f=await fixture(t);f.seed({id:'q-a1',model:'型号甲',at:'2026-11-10T06:00:00.000Z'});f.seed({id:'q-a2',model:'型号甲',status:'full',at:'2026-11-14T06:00:00.000Z'});f.seed({id:'q-b',model:'型号乙',at:'2026-11-12T06:00:00.000Z'});f.seed({id:'q-c',model:'型号丙',status:'full',at:'2026-11-14T07:00:00.000Z'});
  const a=await f.login('admin');let b=isOk(await f.request('GET','/quote-board',undefined,a.token));assert.deepEqual(b.quotes.map(q=>q.id),['q-a1','q-a2','q-b','q-c']);
  const before=b.quotes.find(q=>q.id==='q-b').priceChangedAt;
  isOk(await f.edit('PATCH','/quote-board/q-b',{priceCents:10000,status:'full',version:1},a.token,'status-full'));
  const restored=isOk(await f.edit('PATCH','/quote-board/q-b',{priceCents:10000,status:'receiving',version:2},a.token,'status-back')).quote;assert.equal(restored.priceCents,10000);assert.equal(restored.priceChangedAt,before);
  b=isOk(await f.request('GET','/quote-board',undefined,a.token));assert.deepEqual(b.quotes.map(q=>q.id),['q-a1','q-a2','q-b','q-c']);
  assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_price_events').get()).n,0);
  const audits=f.inspect(db=>db.prepare('SELECT changed_fields FROM quote_audit').all());assert.deepEqual(audits.map(a=>JSON.parse(a.changed_fields)),[['status'],['status']]);
});

test('昨日口径按北京时间，缺记录为 null 不用更早日期，收满不冒充有效涨跌',async t=>{
  const f=await fixture(t);f.time('2026-11-14T00:01:00.000Z');
  f.seed({id:'rise',price:12000,events:[['2026-11-12T16:00:00.000Z',9000],['2026-11-13T15:59:59.000Z',10000],['2026-11-13T16:00:00.000Z',12000]]});
  f.seed({id:'fall',price:9000,events:[['2026-11-13T10:00:00.000Z',10000]]});f.seed({id:'same',price:10000,events:[['2026-11-13T10:00:00.000Z',10000]]});
  f.seed({id:'unknown',price:10000,events:[['2026-11-12T10:00:00.000Z',10000]]});f.seed({id:'full',status:'full',price:12000,events:[['2026-11-13T10:00:00.000Z',10000]]});
  const v=await f.login('viewer');const q=isOk(await f.request('GET','/quote-board',undefined,v.token)).quotes;const by=Object.fromEntries(q.map(r=>[r.id,r.deltaCents]));assert.deepEqual(by,{fall:-1000,full:null,rise:2000,same:0,unknown:null});
  assert.equal(beijingDay('2026-11-13T16:00:00.000Z'),'2026-11-14');
});

test('30 天日末聚合保留实际调价原始记录，规格不串线、无记录不补点',async t=>{
  const f=await fixture(t);f.seed({id:'q-a',events:[['2026-10-15T06:00:00.000Z',8000],['2026-10-16T06:00:00.000Z',8500],['2026-11-12T06:00:00.000Z',9000],['2026-11-14T06:00:00.000Z',9500],['2026-11-14T07:00:00.000Z',10000]]});f.seed({id:'other',specification:'其他规格',price:99999,events:[['2026-11-14T06:00:00.000Z',99999]]});f.seed({id:'empty'});
  const a=await f.login('admin');let h=isOk(await f.request('GET','/quote-board/q-a/history',undefined,a.token));assert.equal(h.from,'2026-10-16');assert.equal(h.to,'2026-11-14');assert.deepEqual(h.points.map(p=>[p.date,p.priceCents]),[['2026-10-16',8500],['2026-11-12',9000],['2026-11-14',10000]]);assert.equal(h.points[2].previousDate,'2026-11-12');assert.equal(h.points[2].deltaCents,1000);
  isOk(await f.edit('PATCH','/quote-board/q-a',{priceCents:10100,status:'receiving',version:1},a.token,'price-latest'));
  h=isOk(await f.request('GET','/quote-board/q-a/history',undefined,a.token));assert.equal(h.points.length,3);assert.equal(h.points.at(-1).priceCents,10100);assert.equal(h.quote.priceCents,10100);
  assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_price_events WHERE quote_id=?').get('q-a')).n,6);
  assert.deepEqual(isOk(await f.request('GET','/quote-board/empty/history',undefined,a.token)).points,[]);
  assert.equal(isOk(await f.request('GET','/quote-board/other/history',undefined,a.token)).points.length,1);
});

test('HTTP 重复保存只记一次；无变化保存不改时间',async t=>{
  const f=await fixture(t);f.seed();const a=await f.login('admin');const body={priceCents:12345,status:'receiving',version:1};
  const one=isOk(await f.edit('PATCH','/quote-board/q-a',body,a.token,'retry-one'));
  f.time('2026-11-14T08:00:00.000Z');
  const retry=isOk(await f.edit('PATCH','/quote-board/q-a',body,a.token,'retry-one'));assert.deepEqual(retry,one);
  assert.equal((await f.edit('PATCH','/quote-board/q-a',{...body,priceCents:12346},a.token,'retry-one')).body.error.code,'IDEMPOTENCY_CONFLICT');
  const noop=isOk(await f.edit('PATCH','/quote-board/q-a',{priceCents:12345,status:'receiving',version:2},a.token,'noop-save'));assert.equal(noop.unchanged,true);assert.equal(noop.quote.updatedAt,one.quote.updatedAt);assert.equal(noop.quote.version,2);
  assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_audit').get()).n,1);assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_price_events').get()).n,1);
});

test('HTTP 保存已落库但响应丢失，断线重试不产生第二条历史或审计',async t=>{
  const f=await fixture(t);f.seed();const a=await f.login('admin');
  let committedResolve,releaseResolve,first=true;
  const committed=new Promise(resolve=>{committedResolve=resolve;});
  const release=new Promise(resolve=>{releaseResolve=resolve;});
  const delayed=createQuoteHttpServer({dispatch:async request=>{
    const reply=await f.service().dispatch(request);
    if(first&&request.method==='PATCH'){first=false;committedResolve();await release;}
    return reply;
  }},{adminAuth:f.adminAuth()});
  await new Promise(resolve=>delayed.listen(0,'127.0.0.1',resolve));
  const controller=new AbortController();
  const body={priceCents:13579,status:'receiving',version:1};
  const lost=fetch(`http://127.0.0.1:${delayed.address().port}/api/v1/admin/quotes/q-a`,{method:'PATCH',headers:{'content-type':'application/json',origin:testOrigin,cookie:f.adminCookie(),'idempotency-key':'lost-response'},body:JSON.stringify(body),signal:controller.signal}).catch(e=>e);
  try {
    await committed;controller.abort();const failure=await lost;assert.equal(failure.name,'AbortError');
    const retry=isOk(await f.edit('PATCH','/quote-board/q-a',body,a.token,'lost-response'));assert.equal(retry.quote.priceCents,13579);assert.equal(retry.quote.version,2);
    assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_audit').get()).n,1);
    assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_price_events').get()).n,1);
  } finally {releaseResolve();delayed.closeAllConnections();await new Promise(resolve=>delayed.close(resolve));}
});

test('真实并行 HTTP 过期版本报 409，不悄悄覆盖；金额必须精确整数分且大于 0',async t=>{
  const f=await fixture(t);f.seed();const a=await f.login('admin');
  const responses=await Promise.all([f.edit('PATCH','/quote-board/q-a',{priceCents:10101,status:'receiving',version:1},a.token,'concurrent-one'),f.edit('PATCH','/quote-board/q-a',{priceCents:20202,status:'full',version:1},a.token,'concurrent-two')]);assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);const conflict=responses.find(r=>r.status===409);assert.equal(conflict.body.error.code,'VERSION_CONFLICT');assert.equal(conflict.body.error.latestQuote.version,2);
  for(const value of [0,-1,1.5,'100',null,100000001])assert.equal((await f.edit('PATCH','/quote-board/q-a',{priceCents:value,status:'receiving',version:2},a.token,'invalid-price')).status,400);
  assert.equal((await f.edit('PATCH','/quote-board/q-a',{priceCents:1,status:'closed',version:2},a.token,'invalid-status')).status,400);
  assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_audit').get()).n,1);
});

test('真正多连接 SQLite 并发幂等保存只产生一次有效操作',async t=>{
  const f=await fixture(t);f.seed();
  const barrier=new SharedArrayBuffer(4),gate=new Int32Array(barrier),workers=[];
  const replies=[0,1].map(()=>new Promise((resolve,reject)=>{
    const w=new Worker(`const{parentPort,workerData}=require('node:worker_threads');(async()=>{const{createQuoteService}=await import(workerData.module);const s=createQuoteService({...workerData.config,clock:()=>Date.parse('2026-11-14T07:30:00.000Z')});parentPort.postMessage({ready:true});Atomics.wait(new Int32Array(workerData.barrier),0,0);try{parentPort.postMessage({reply:await s.dispatch(workerData.request)});}finally{s.close();}})().catch(e=>parentPort.postMessage({error:e.message}));`,{eval:true,workerData:{module:new URL('../quote-service.mjs',import.meta.url).href,barrier,config:{dbPath:f.dbPath,wechatConfig:wxConfig,clock:undefined},request:{method:'PATCH',path:'/api/v1/admin/quotes/q-a',adminUser:{userId:'u-admin',permissions:['quotes']},headers:{'idempotency-key':'multi-process-save'},body:{priceCents:34567,status:'receiving',version:1}}}});
    workers.push(w);w.on('error',reject);w.on('message',m=>{if(m.ready){w.ready=true;if(workers.length===2&&workers.every(w=>w.ready)){Atomics.store(gate,0,1);Atomics.notify(gate,0,2);}}if(m.reply)resolve(m.reply);if(m.error)reject(new Error(m.error));});
  }));
  try {const r=await Promise.all(replies);assert.deepEqual(r.map(x=>x.status),[200,200]);assert.deepEqual(r[0].body,r[1].body);}finally{await Promise.all(workers.map(w=>w.terminate()));}
  assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_audit').get()).n,1);
});

test('重启保留报价、状态、审计与历史，刷新不会改变更新时间',async t=>{
  const f=await fixture(t);f.seed();const a=await f.login('admin');const saved=isOk(await f.edit('PATCH','/quote-board/q-a',{priceCents:12345,status:'full',version:1},a.token,'persist-save')).quote;
  await f.restart();const b=isOk(await f.request('GET','/quote-board',undefined,a.token));
  assert.deepEqual(b.quotes[0],{...saved,displayConditions:['虚构未激活条件',...commonDisplayConditions]});
  f.time('2026-11-14T09:30:00.000Z');for(let n=0;n<3;n++)assert.equal(isOk(await f.request('GET','/quote-board',undefined,a.token)).quotes[0].updatedAt,saved.updatedAt);
  assert.equal(isOk(await f.request('GET','/quote-board/q-a/history',undefined,a.token)).points[0].priceCents,12345);
  assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_audit').get()).n,1);
});

test('旧交易/上传/同步路由不可用，生产拒绝外部系统及隔离配置，启动不注册任务',async t=>{
  const f=await fixture(t);const a=await f.login('admin');
  for(const route of ['/orders','/offers','/quotes','/erp/quotes','/profile','/profile/avatar','/files','/invitations','/payments','/shipments','/review/login','/erp/events'])assert.equal((await f.request('POST',route,{},a.token)).status,404);
  for(const env of [{LC_ERP_URL:'https://invalid.test'},{ERP_TOKEN:'x'},{WPS_SECRET:'x'},{AISIGN_TOKEN:'x'},{ASIGN_TOKEN:'x'},{AIQIAN_SECRET:'x'},{WECOM_TOKEN:'x'},{LC_BUSINESS_MODE:'standalone'},{LC_REVIEW_MODE:'1'}])assert.throws(()=>validateQuoteEnvironment(env));
  validateQuoteEnvironment({LC_BUSINESS_MODE:'quotes'});
  assert.throws(()=>validateQuoteEnvironment({NODE_ENV:'production',LC_DATA_DIR:f.dir}),/网页后台/);
  const source=readFileSync(new URL('../quote-server.mjs',import.meta.url),'utf8');assert.equal(source.includes('setInterval('),false);assert.equal(source.includes("from './server.mjs'"),false);assert.equal(source.includes("from './service.mjs'"),false);
  assert.deepEqual(isOk(await f.request('GET','/health')),{ok:true,mode:'quotes',version:'0.9.7',externalBusinessSync:false});
});

test('HTTP 错误明确且不伪装成功，未知凭据、未知报价与超大输入正确拒绝',async t=>{
  const f=await fixture(t);const a=await f.login('admin');
  assert.equal((await f.request('GET','/quote-board/q-missing/history',undefined,a.token)).status,404);
  assert.equal((await f.request('GET','/quote-board',undefined,'x'.repeat(43))).status,401);
  const r=await fetch(f.base()+'/api/v1/auth/wechat',{method:'POST',headers:{'content-type':'application/json'},body:'not json'});assert.equal(r.status,400);
  const big=await f.request('POST','/auth/wechat',{code:'x'.repeat(17000)});assert.equal(big.status,413);
  const missing=await fixture(t,{wechatConfig:{}});assert.equal((await missing.request('POST','/auth/wechat',{code:'any-code'})).status,503);
});

test('生产启动只读检查迁移状态并拒绝预演标记，不把测试资料改名上线',async t=>{
  const f=await fixture(t);
  const env={NODE_ENV:'production',LC_DATA_DIR:f.dir,LC_BUSINESS_MODE:'quotes',WX_APP_ID:wxConfig.appId,WX_APP_SECRET:wxConfig.appSecret,LC_ADMIN_ORIGIN:'https://admin.fixture.test',LC_ADMIN_ACCOUNTS_FILE:'/run/test-admin-config'};
  validateQuoteEnvironment(env);
  writeFileSync(f.dbPath+'.preview.json',JSON.stringify({previewOnly:true}));
  assert.throws(()=>validateQuoteEnvironment(env),/预演库/);
});

test('管理员新增报价生成稳定唯一 ID 和首条价格，普通用户不可新增',async t=>{
  const f=await fixture(t);const admin=await f.login('admin'),viewer=await f.login('viewer');
  const body={brand:'虚构品牌',model:'虚构新型号',specification:'虚构套装',conditions:['虚构未激活'],priceCents:12345,status:'receiving'};
  assert.equal((await f.request('POST','/quote-board',body,viewer.token,'create-viewer')).status,404);
  const first=isOk(await f.edit('POST','/quote-board',body,admin.token,'create-admin'));
  assert.match(first.quote.id,/^q_[0-9a-f-]+$/);assert.equal(first.quote.version,1);assert.equal(first.quote.priceCents,12345);assert.equal(first.quote.deltaCents,null);
  const retried=isOk(await f.edit('POST','/quote-board',body,admin.token,'create-admin'));assert.deepEqual(retried,first);
  const h=isOk(await f.request('GET','/quote-board/'+first.quote.id+'/history',undefined,viewer.token));assert.equal(h.points.length,1);assert.equal(h.points[0].priceCents,12345);
  const a=f.inspect(db=>db.prepare('SELECT * FROM quote_audit WHERE quote_id=?').get(first.quote.id));assert.equal(a.actor_id,'u-admin');assert.equal(a.before_json,'null');assert.deepEqual(JSON.parse(a.changed_fields),['created']);
  assert.equal(f.inspect(db=>db.prepare('SELECT count(*) n FROM quote_catalog').get()).n,1);
});

test('管理员删除型号同时下架各规格，保留历史、审计和品牌', async t => {
  const f = await fixture(t);
  f.seed({ id: 'q-a', brand: '大疆', specification: '单机', events: [['2026-11-12T06:00:00.000Z', 10000]] });
  f.seed({ id: 'q-b', brand: '大疆', specification: '套装', status: 'full' });
  f.seed({ id: 'q-other-brand', brand: '影石' });
  f.seed({ id: 'q-other-model', brand: '大疆', model: '其他型号' });
  // Simulate startup with a catalog from before model archiving was introduced.
  f.inspect(db => db.exec('DROP TABLE quote_archive'));
  await f.restart();
  const viewer = await f.login('viewer'), admin = await f.login('admin');
  const path = '/quote-board/q-a/model';
  const patch = { priceCents: 12000, status: 'receiving', version: 1 };
  isOk(await f.edit('PATCH', '/quote-board/q-a', patch, admin.token, 'before-archive'));
  assert.equal((await f.edit('DELETE', path)).status, 401);
  assert.equal((await f.request('DELETE', path, undefined, viewer.token)).status, 404);
  assert.equal((await f.edit('DELETE', '/quote-board/missing/model', undefined, admin.token)).status, 404);
  const responses = await Promise.all([path, '/quote-board/q-b/model'].map(route => f.edit('DELETE', route, undefined, admin.token)));
  const archived = { archived: true, quoteIds: ['q-a', 'q-b'] };
  for (const response of responses) assert.deepEqual(isOk(response), archived);

  await f.restart();
  const board = isOk(await f.request('GET', '/quote-board', undefined, viewer.token));
  assert.deepEqual(board.quotes.map(quote => quote.id).sort(), ['q-other-brand', 'q-other-model']);
  for (const id of archived.quoteIds) {
    assert.equal((await f.request('GET', '/quote-board/' + id + '/history', undefined, viewer.token)).status, 404);
    assert.equal((await f.edit('PATCH', '/quote-board/' + id, patch, admin.token, 'before-archive')).status, 404);
  }
  f.inspect(db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM quote_catalog').get().n, 4);
    assert.equal(db.prepare('SELECT count(*) AS n FROM quote_price_events').get().n, 2);
    const audit = db.prepare("SELECT quote_id, actor_id, after_json FROM quote_audit WHERE changed_fields='[\"archived\"]' ORDER BY quote_id").all();
    assert.deepEqual(audit.map(row => [row.quote_id, row.actor_id, JSON.parse(row.after_json).archived]), [
      ['q-a', 'u-admin', true],
      ['q-b', 'u-admin', true]
    ]);
  });
});

test('重新添加同名型号后，旧报价链接和删除重试仍指向原记录', async t => {
  const f = await fixture(t), admin = await f.login('admin');
  const quote = { brand: '大疆', model: '虚构型号', specification: '单机', priceCents: 11000, status: 'receiving' };
  const original = isOk(await f.edit('POST', '/quote-board', quote, admin.token, 'original-create')).quote;
  const path = '/quote-board/' + original.id + '/model';
  const archived = isOk(await f.edit('DELETE', path, undefined, admin.token));
  const board = isOk(await f.request('GET', '/quote-board', undefined, admin.token));
  assert.deepEqual(board.quotes, []);
  assert.ok(board.brands.some(brand => brand.id === '大疆'));
  assert.equal((await f.edit('POST', '/quote-board', quote, admin.token, 'original-create')).status, 404);

  const added = isOk(await f.edit('POST', '/quote-board', quote, admin.token, 'recreated-model')).quote;
  assert.notEqual(added.id, original.id);
  assert.deepEqual(isOk(await f.edit('DELETE', path, undefined, admin.token)), archived);
  assert.deepEqual(isOk(await f.request('GET', '/quote-board', undefined, admin.token)).quotes, [{ ...added, displayConditions: commonDisplayConditions }]);
  assert.equal((await f.request('GET', '/quote-board/' + original.id + '/history', undefined, admin.token)).status, 404);
});

test('重复规格并发创建被阻止，不同规格独立报价与历史；元数据不能与现有规格冲突',async t=>{
  const f=await fixture(t);const admin=await f.login('admin');
  const body={brand:' Fictional ',model:'Unit Test',specification:'Kit A',conditions:['含税','未激活'],priceCents:10000,status:'receiving'};
  const results=await Promise.all([f.edit('POST','/quote-board',body,admin.token,'new-variant-one'),f.edit('POST','/quote-board',{...body,brand:'fictional',conditions:['未激活','含税']},admin.token,'new-variant-two')]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);const created=results.find(r=>r.status===200).body.quote;assert.equal(results.find(r=>r.status===409).body.error.code,'QUOTE_EXISTS');
  const other=isOk(await f.edit('POST','/quote-board',{...body,specification:'Kit B',priceCents:20000},admin.token,'new-variant-three')).quote;assert.notEqual(other.id,created.id);
  assert.equal((await f.edit('PATCH','/quote-board/'+created.id,{priceCents:15000,status:'receiving',version:1,specification:'Kit B'},admin.token,'relabel-variant')).status,409);
  const h1=isOk(await f.request('GET','/quote-board/'+created.id+'/history',undefined,admin.token));const h2=isOk(await f.request('GET','/quote-board/'+other.id+'/history',undefined,admin.token));assert.equal(h1.points[0].priceCents,10000);assert.equal(h2.points[0].priceCents,20000);
});

test('新增规格及条件可按商品实际省略，非法元数据及测试数量字段被拒绝',async t=>{
  const f=await fixture(t);const admin=await f.login('admin');const base={brand:'虚构品牌',model:'仅型号商品',priceCents:1,status:'full'};
  const q=isOk(await f.edit('POST','/quote-board',base,admin.token,'minimal-product')).quote;assert.equal(q.specification,'');assert.deepEqual(q.conditions,[]);
  for(const bad of [{brand:''},{model:'x'.repeat(121)},{specification:4},{conditions:'含税'},{conditions:['']},{conditions:Array(21).fill('x')},{priceCents:0},{targetQty:1}])assert.equal((await f.edit('POST','/quote-board',{...base,...bad},admin.token,'invalid-product')).status,400);
});

test('固定现款含税含运不区分报价身份，旧含票与含税等价，实际激活条件仍独立',async t=>{
  const f=await fixture(t);f.seed({id:'legacy-invoice',brand:'虚构品牌',model:'虚构型号',specification:'标准套装',events:[['2026-11-12T06:00:00.000Z',10000]]});
  f.inspect(db=>db.prepare('UPDATE quote_catalog SET conditions=? WHERE id=?').run('["未激活","含票"]','legacy-invoice'));
  const before=f.inspect(db=>({quote:db.prepare('SELECT * FROM quote_catalog WHERE id=?').get('legacy-invoice'),events:db.prepare('SELECT * FROM quote_price_events WHERE quote_id=?').all('legacy-invoice')}));
  const admin=await f.login('admin'),body={brand:'虚构品牌',model:'虚构型号',specification:'标准套装',priceCents:12000,status:'receiving'};
  const variants=[['未激活'],['主收型号','未激活'],['未激活','含税'],['未激活','现款','含票','含税','含运'],[' 未激活 ','　现款　',' 含税 ','　含运　']];
  for(const [index,conditions] of variants.entries()){
    const response=await f.edit('POST','/quote-board',{...body,conditions},admin.token,'global-terms-'+index);
    assert.equal(response.status,409);assert.equal(response.body.error.code,'QUOTE_EXISTS');assert.equal(response.body.error.existingQuoteId,'legacy-invoice');
  }
  const other=isOk(await f.edit('POST','/quote-board',{...body,conditions:['激活未使用','现款','含税','含运']},admin.token,'different-activation')).quote;
  assert.notEqual(other.id,'legacy-invoice');assert.deepEqual(other.conditions,['激活未使用','现款','含税','含运']);
  // Exact terms only: other substantive conditions are not swallowed by substring matching.
  const qualified=isOk(await f.edit('POST','/quote-board',{...body,conditions:['未激活','原封含税说明']},admin.token,'qualified-tax-condition')).quote;
  assert.notEqual(qualified.id,'legacy-invoice');
  assert.deepEqual(f.inspect(db=>({quote:db.prepare('SELECT * FROM quote_catalog WHERE id=?').get('legacy-invoice'),events:db.prepare('SELECT * FROM quote_price_events WHERE quote_id=?').all('legacy-invoice')})),before);
  assert.equal(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM quote_audit WHERE quote_id=?').get('legacy-invoice')).n,0);
});

test('新增规格复用同品牌型号写法，全角大小写及空格差异不拆分型号组',async t=>{
  const f=await fixture(t);f.seed({id:'original',brand:'DJI',model:'Osmo Pocket',specification:'虚构标准套装'});const admin=await f.login('admin');
  const created=isOk(await f.edit('POST','/quote-board',{brand:'ｄｊｉ',model:' osmo   pocket ',specification:'虚构全能套装',conditions:['虚构含税'],priceCents:20000,status:'receiving'},admin.token,'same-model-other-spec')).quote;
  assert.equal(created.brand,'DJI');assert.equal(created.model,'Osmo Pocket');assert.equal(created.specification,'虚构全能套装');assert.notEqual(created.id,'original');
  const board=isOk(await f.request('GET','/quote-board',undefined,admin.token));
  assert.deepEqual(board.brands[0],{id:'DJI',name:'DJI',modelCount:1});
  assert.deepEqual([...new Set(board.quotes.map(q=>q.model))],['Osmo Pocket']);
  const original=isOk(await f.request('GET','/quote-board/original/history',undefined,admin.token));assert.equal(original.quote.specification,'虚构标准套装');assert.deepEqual(original.points,[]);
  assert.equal(isOk(await f.request('GET','/quote-board/'+created.id+'/history',undefined,admin.token)).points[0].priceCents,20000);
});
