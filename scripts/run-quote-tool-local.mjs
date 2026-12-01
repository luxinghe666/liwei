#!/usr/bin/env node
// Explicit loopback-only fixture, never included in a runtime image or mini package.
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,existsSync,writeFileSync,readFileSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {initializeQuoteSchema,createQuoteService,beijingDay} from '../backend/quote-service.mjs';
import {createQuoteHttpServer} from '../backend/quote-server.mjs';
import {ADMIN_PERMISSIONS, createQuoteAdminAuth, hashAdminPassword, readAdminAccounts} from '../backend/quote-admin-auth.mjs';
import {randomBytes} from 'node:crypto';
if(process.env.NODE_ENV==='production')throw new Error('Local fixture must never run in production');
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),dir=resolve(root,'.local-data/quote-access-admin-runtime');
const port=Number(process.env.LC_PREVIEW_PORT || 18943);
if(!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('LC_PREVIEW_PORT invalid');
const origin='http://127.0.0.1:'+port;
mkdirSync(dir,{recursive:true,mode:0o700});
writeFileSync(resolve(dir,'LOCAL-TEST-ONLY.json'),JSON.stringify({fictional:true,purpose:'quote-tool acceptance',noRealWechatVerification:true}));
const dbPath=resolve(dir,'longcheng.sqlite'),identityPath=resolve(dir,'identity.txt');
// Use a synthetic ID for local-only previews; optionally retain an existing local fixture's identity namespace.
const appId=process.env.LC_PREVIEW_WECHAT_APP_ID?.trim() || 'local-quote-fixture';
if(!existsSync(identityPath))writeFileSync(identityPath,'viewer',{mode:0o600});
const db=new DatabaseSync(dbPath);initializeQuoteSchema(db);
const at=new Date().toISOString();
db.prepare('INSERT OR IGNORE INTO users VALUES(?,?,?,?,?,?,?)').run('fixture-admin','fixture-admin','隔离测试管理员',null,'["admin"]','disabled',at);
db.prepare('INSERT OR IGNORE INTO wechat_identities VALUES(?,?,?,?)').run(appId,'fictional_quote_admin','fixture-admin',at);
if(!db.prepare('SELECT count(*) n FROM quote_catalog').get().n){
 const day=beijingDay(Date.now()),dayAt=(offset,hour='16:30')=>new Date(Date.parse(day+'T00:00:00+08:00')+offset*86400000+Number(hour.slice(0,2))*3600000+Number(hour.slice(3))*60000).toISOString();
 const fixtures=[
  ['q_action_base','大疆','Osmo Action 5 Pro','标准套装',['未激活','含票','主收型号'],218000,'receiving',-1000],
  ['q_action_pro','大疆','Osmo Action 5 Pro','畅拍套装',['未激活','含票'],268000,'full',0],
  ['q_pocket_single','大疆','Osmo Pocket 3','单机',['激活未使用'],238000,'receiving',2000],
  ['q_pocket_combo','大疆','Osmo Pocket 3','全能套装',['未激活','含票'],318000,'receiving',0],
  ['q_action4','大疆','Osmo Action 4','标准套装',['未激活'],168000,'full',0],
  ['q_onepoint','Insta360','X4','标准套装',['未激活','主收型号'],208000,'receiving',null],
  ['q_empty','Insta360','X3','单机',['激活未使用'],138000,'full',null]
 ];
 db.prepare("INSERT OR IGNORE INTO quote_settings(key,data) VALUES('contacts',?)").run(JSON.stringify([
  {id:'fixture-buyer',name:'演示采销',brands:['大疆','影石'],wechat:'DEMO_CONTACT'}
 ]));
 for(const [id,brand,model,spec,conditions,price,status,delta] of fixtures){
  db.prepare('INSERT INTO quote_catalog VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,brand,model,spec,JSON.stringify(conditions),price,status,1,id==='q_empty'?'':dayAt(0,'09:00'),id==='q_empty'?'':dayAt(0,'09:00'));
  if(id!=='q_empty'){
   const points=delta===null?[[0,price]]:[[-12,price-2000],[-7,price+1000],[-1,price-delta],[0,price]];
   for(const [offset,cents] of points)db.prepare('INSERT INTO quote_price_events(quote_id,price_cents,published_at,actor_id,source) VALUES(?,?,?,?,?)').run(id,cents,dayAt(offset,offset===0?'09:00':'16:30'),'fixture-admin','fictional-local-fixture');
  }
 }
}
db.close();
const credentials=resolve(dir,'web-admin-handoff.json'), accountsPath=resolve(dir,'web-admin-accounts.json');
if(!existsSync(accountsPath)){
 const password=randomBytes(27).toString('base64url');
 const username='preview-admin';
 writeFileSync(credentials,JSON.stringify({username,password},null,2)+'\n',{flag:'wx',mode:0o600});
 writeFileSync(accountsPath,JSON.stringify([{username,userId:'fixture-admin',passwordHash:hashAdminPassword(password),permissions:ADMIN_PERMISSIONS}],null,2)+'\n',{flag:'wx',mode:0o600});
}
const service=createQuoteService({dbPath,localTestOnly:true,
 phoneProvider:async ({code})=>{
  if(typeof code!=='string'||code.length<5||code==='fixture-phone-invalid')throw Object.assign(new Error('测试授权凭据已失效，请重新授权'),{status:400,code:'WECHAT_PHONE_CODE_INVALID'});
  return {countryCode:'1',purePhoneNumber:'2025550142'};
 },
 wechatConfig:{appId,appSecret:'local-fixture-not-a-secret'},wechatProvider:{async exchange({code}){
 if(typeof code!=='string'||!code.trim())throw new Error('Missing code');
 const identity=readFileSync(identityPath,'utf8').trim();
 if(!['viewer','viewer-two','admin'].includes(identity))throw new Error('Unknown local fixture identity');
 return {openid:identity==='admin'?'fictional_quote_admin':identity==='viewer-two'?'fictional_quote_viewer_two':'fictional_quote_viewer'};
}}});
const accountStore=service.openAdminAccounts(readAdminAccounts(accountsPath));
const adminAuth=createQuoteAdminAuth({origin,accountStore,isVerifiedAdmin:service.isVerifiedAdmin});
const server=createQuoteHttpServer(service,{adminAuth});
server.on('error',()=>{console.error('Isolated quote fixture could not listen');service.close();process.exitCode=1;});
server.listen(port,'127.0.0.1',()=>console.log('隔离预览 '+origin+'/admin/；微信身份及手机号为模拟，数据库和 HTTP 为实际运行。后台账号保存在 '+credentials));
const stop=()=>server.close(()=>{service.close();process.exit(0);});process.once('SIGINT',stop);process.once('SIGTERM',stop);
