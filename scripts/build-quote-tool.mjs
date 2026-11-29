#!/usr/bin/env node
// Builds the actual WeChat project from the shared source; never uploads it.
import {readFile,writeFile,mkdir,copyFile,readdir,lstat,rename,rm,mkdtemp} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {resolve,dirname,join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import quoteBrands from '../apps/miniprogram-shared/lib/quote-brands.js';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const source=join(root,'apps/miniprogram-shared');
const args=process.argv.slice(2), local=args.includes('--local');
function value(flag,fallback){const i=args.indexOf(flag);return i<0?fallback:args[i+1];}
if(args.some((v,i)=>v.startsWith('--')&&!['--local','--config','--output','--api-base-url'].includes(v))) throw new Error('Unsupported build argument');
const settings=JSON.parse(await readFile(resolve(root,value('--config','release.config.local.json')),'utf8'));
if(Object.keys(settings).some(k=>!['appId','merchantAppId','internalAppId','apiBaseUrl'].includes(k))) throw new Error('Client config must not contain secrets or extra options');
const appId=settings.appId;
if(!/^wx[0-9a-f]{16}$/.test(appId||''))throw new Error('A verified-format WeChat AppID is required');
const url=new URL(value('--api-base-url',settings.apiBaseUrl));
// The existing domain stays on the WeChat allowlist. Keep legacy clients on the
// old namespace while the new application is reviewed and released.
const quoteApiPath = local ? '/api/v1' : '/quotes/api/v1';
if (!local && !args.includes('--api-base-url') && url.pathname.replace(/\/$/, '') === '/api/v1') url.pathname = quoteApiPath;
if(url.username||url.password||url.search||url.hash||url.pathname.replace(/\/$/,'')!==quoteApiPath)throw new Error('Invalid API base URL');
if(local){if(url.protocol!=='http:'||!['127.0.0.1','localhost'].includes(url.hostname))throw new Error('Local build only accepts loopback test service');}
else if(url.protocol!=='https:'||url.port||!/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname)||/\.(test|local|invalid|example)$/i.test(url.hostname))throw new Error('Candidate requires real HTTPS domain');
const version=JSON.parse(await readFile(join(root,'package.json'),'utf8')).version;
const target=resolve(root,value('--output',local?'.local-data/quote-tool-devtools':`release-candidates/quote-tool-${version}`));
const allowedRoot=resolve(root,local?'.local-data':'release-candidates')+'/';
if(!target.startsWith(allowedRoot)||target===allowedRoot.slice(0,-1))throw new Error('Build must remain in isolated candidate directory; old uploaded project is protected');
const files=['app.js','app.json','app.wxss','themes.wxss','theme.json','sitemap.json','lib/quote-api.js','lib/quote-view.js','lib/quote-brands.js','lib/theme.js','lib/quote-card-motion.js',
 'lib/wechat-customer-service.js','lib/customer-service-config.js','lib/home-content.json','lib/quote-home.js',
 ...['js','json','wxml','wxss'].map(ext=>`pages/index/index.${ext}`),
 'pages/index/home.wxml','pages/index/home.wxss','pages/index/mine.wxml','pages/index/mine.wxss','pages/index/banners.wxss','pages/index/access.wxml','pages/index/access.wxss',
 'assets/brand-golden-dragon.png','assets/yongle-dragon.png','assets/quote-share-cover.png',
 ...quoteBrands.presets.map(brand=>brand.logoPath.slice(1)),
 'assets/hero-walnut-dragon.jpg','assets/hero-camera.jpg','assets/hero-motion.jpg','assets/hero-bulk-trade.jpg'];
const git=(a)=>{const r=spawnSync('git',a,{cwd:root,encoding:'utf8'});if(r.status!==0)throw new Error('Git provenance unavailable');return r.stdout.trim();};
const commit=git(['rev-parse','HEAD']),dirty=!!git(['status','--porcelain','--','package.json','scripts/build-quote-tool.mjs',...files.map(f=>'apps/miniprogram-shared/'+f)]);
if(!local&&dirty)throw new Error('Commit validated quote source before generating publication candidate');
const forbidden=/getUserProfile|chooseImage|chooseMedia|chooseMessageFile|uploadFile|requestPayment|requestSubscribeMessage|getClipboardData|\/erp\/|document-queue|\/review\/api/;
const sourceDigest=createHash('sha256');
for(const file of files){
 const p=join(source,file),s=await lstat(p);if(!s.isFile()||s.isSymbolicLink())throw new Error('Source must be a regular file: '+file);
 const b=await readFile(p);sourceDigest.update(file+'\0').update(b);
 if(/\.(js|wxml|json)$/.test(file)){
   const text=b.toString();
   if(forbidden.test(text))throw new Error('Exited capability detected in active source: '+file);
   if(file!=='lib/wechat-customer-service.js' && /openCustomerServiceChat/.test(text))throw new Error('Customer service must use the configured entry point: '+file);
 }
}
const app=JSON.parse(await readFile(join(source,'app.json'),'utf8'));
if(JSON.stringify(app.pages)!==JSON.stringify(['pages/index/index']))throw new Error('Only quote pages may be registered');
if(app.plugins||app.requiredPrivateInfos||app.permission)throw new Error('Unreviewed capabilities in app.json');
await mkdir(dirname(target),{recursive:true});const stage=await mkdtemp(join(dirname(target),'.quote-build-'));
try{
 const mini=join(stage,'miniprogram');await mkdir(mini);
 for(const file of files){await mkdir(dirname(join(mini,file)),{recursive:true});await copyFile(join(source,file),join(mini,file));}
 const homeContent=JSON.parse(await readFile(join(source,'lib/home-content.json'),'utf8'));
 const config={homeContent,portal:'unified',production:!local,apiBaseUrl:url.href.replace(/\/$/,''),...(local?{environmentLabel:'本地预览 · 未发布报价'}:{})};
 await writeFile(join(mini,'config.js'),`// Generated. No secrets and no runtime endpoint overrides.\nmodule.exports = ${JSON.stringify(config,null,2)};\n`);
 await writeFile(join(stage,'project.config.json'),JSON.stringify({appid:appId,projectname:local?'longcheng-quote-local':'longcheng-quote-candidate',description:'龍成明仓独立收货报价',compileType:'miniprogram',miniprogramRoot:'miniprogram/',libVersion:'3.7.0',setting:{es6:true,enhance:true,postcss:false,minified:!local,urlCheck:!local},packOptions:{ignore:[]},condition:{}},null,2)+'\n');
 for(const file of files.filter(f=>f.endsWith('.js')).concat('config.js')){const r=spawnSync(process.execPath,['--check',join(mini,file)],{encoding:'utf8'});if(r.status)throw new Error(r.stderr);}
 const compilerRoot='/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec';
 let wechatSyntaxChecked=false;
 if(existsSync(join(compilerRoot,'wcc'))&&existsSync(join(compilerRoot,'wcsc'))){
   for(const [binary,inputs] of [['wcc',files.filter(f=>f.endsWith('.wxml'))],['wcsc',files.filter(f=>f.endsWith('.wxss'))]]){
     const compiled=spawnSync(join(compilerRoot,binary),inputs,{cwd:mini,encoding:'utf8',maxBuffer:10*1024*1024});
     if(compiled.status!==0)throw new Error(binary+' compile failed: '+compiled.stderr);
   }
   wechatSyntaxChecked=true;
 }
 const hash=createHash('sha256');async function digest(dir){for(const e of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){const p=join(dir,e.name);if(e.isDirectory())await digest(p);else hash.update(relative(stage,p)+'\0').update(await readFile(p));}}await digest(stage);
 const info={version,sourceCommit:commit,sourceDirty:dirty,sourceSHA256:sourceDigest.digest('hex'),projectSHA256:hash.digest('hex'),appId,apiBaseUrl:config.apiBaseUrl,production:!local,uploaded:false,wechatSyntaxChecked,files};
 await writeFile(join(stage,'release-info.json'),JSON.stringify(info,null,2)+'\n');
 // Only replace a previous isolated candidate. The published 0.6.2 directory is never touched.
 await rm(target,{recursive:true,force:true});await rename(stage,target);
 console.log(JSON.stringify({project:target,...info},null,2));
}finally{await rm(stage,{recursive:true,force:true});}
