import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {randomBytes} from 'node:crypto';
import { once } from 'node:events';
import { test } from './test-support/sharded-test.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DeploymentError, acquireLease } from './runtime-safety.mjs';
import { prepareRelease, publishActivation, readActivation, releaseCompatibility,ensureBootstrapGeneration,inspectSessionBindingsV2,prepareRuntimeEvidence,preparePairPublicationEvidence,revalidatePairPublicationEvidence,bindEntryPair } from './runtime-store.mjs';
import {installRouterV2} from './runtime-entry.mjs';
import { runDeployment, wiringPhase, reconcilePairJournal, deploymentErrorOutput } from './runtime-deploy.mjs';
import {recordDeploymentRetention} from './runtime-prune.mjs';
import {assertNoBindingRecords} from './test-support/runtime-v2.mjs';
import {removeRuntimeFixture} from './test-support/runtime-fixture-cleanup.mjs';

const gitLocalEnvironment = spawnSync('git',['rev-parse','--local-env-vars'],{
  encoding:'utf8',env:{PATH:process.env.PATH??'/usr/bin:/bin',LANG:'C',LC_ALL:'C'},
});
assert.equal(gitLocalEnvironment.status,0,gitLocalEnvironment.stderr);
for(const name of gitLocalEnvironment.stdout.split('\n').filter(Boolean))delete process.env[name];

const source = path.dirname(fileURLToPath(import.meta.url));
const helpers = ['runtime-entry.mjs','runtime-safety.mjs','runtime-store.mjs','runtime-deploy.mjs','install-wiring.sh','install-config.mjs','jhw-runtime-entry','jhw-runtime-control','jhw-runtime-hook','jhw-control-hook'];
function write(root, name, value, mode=0o644) {
  const file=path.join(root,name);
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o755});
  fs.writeFileSync(file,value,{mode}); fs.chmodSync(file,mode); return file;
}
function addPruneRecent(root,count=32,oldFirst=false) {
  const runtime=path.join(root,'.jhw-runtime'),previous={activationId:'a-'+'1'.repeat(32),releaseId:'r-'+'1'.repeat(40)+'-'+'2'.repeat(64),predecessorActivationId:null,observation:{target:'activations/a-'+'1'.repeat(32),dev:'1',ino:'2',ctimeNs:'3'}},releaseId='r-'+'3'.repeat(40)+'-'+'4'.repeat(64);
  for(let index=0;index<count;index++){const name=`.deploy.${(0x1000+index).toString(16).padStart(32,'0')}`,directory=path.join(runtime,name),activationId=`a-${(0x2000+index).toString(16).padStart(32,'0')}`;fs.mkdirSync(directory,{mode:0o700});write(directory,'state.json',JSON.stringify({version:1,status:'complete',operation:'activate',compatible:true,candidateReleaseId:releaseId,compatibilityDigest:'5'.repeat(64),phase:'complete',previous,variables:{},mutationStarted:true,destination:{activationId,releaseId,predecessorActivationId:previous.activationId},current:{activationId,releaseId,predecessorActivationId:previous.activationId,observation:{target:`activations/${activationId}`,dev:'7',ino:String(index+10),ctimeNs:'9'}}})+'\n',0o600);write(directory,'candidate-probe.log','ok\n',0o600);recordDeploymentRetention({repositoryRoot:root,journalDirectory:directory,completedAt:new Date(Date.now()-(oldFirst&&index===0?90*24*60*60*1000:index*1000)).toISOString()});}
}
async function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'jhw-coexist-test-')); fs.chmodSync(root,0o700);
  t.after(()=>removeRuntimeFixture(root));
  const home=path.join(root,'home'); const procRoot=path.join(root,'proc');
  fs.mkdirSync(home,{mode:0o700}); fs.mkdirSync(procRoot,{mode:0o700});
  for(const [name,value] of Object.entries({
    '.gitignore':'.jhw-runtime/\nhome/\nproc/\n',
    'mcp-server/package.json':'{"type":"module"}','mcp-server/package-lock.json':'{"lockfileVersion":3}',
    'mcp-server/tsconfig.json':'{}','mcp-server/src/index.ts':'export const generation=1;','mcp-server/src/config.ts':'export const config=1;',
    'mcp-server/src/control/runtime-compatibility.json':'{"version":1,"generation":1,"guardFloor":1}\n',
    'mcp-server/src/control/hook-adapter.ts':'export const implementation="A";',
    'mcp-server/src/control/schemas.ts':'export const stateVersion=1;',
    'mcp-server/scripts/clean-dist.mjs':'','scripts/sync-codex-skills.mjs':'',
    'skills/claude/task.md':'same immutable skills','skills/codex/jhw-task/SKILL.md':'generated fixture skill',
  })) write(root,name,value);
  for(const name of helpers) write(root,'scripts/'+name,fs.readFileSync(path.join(source,name)),name.startsWith('jhw-')?0o755:0o644);
  for(const args of [['init','-q'],['add','.'],['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']]) {
    const r=spawnSync('git',args,{cwd:root,encoding:'utf8'}); assert.equal(r.status,0,r.stderr);
  }
  let broken=false;let guardHook=null;let implementation='A';let mcpOptions={protocolVersion:'2024-11-05',capabilities:{},tools:[{name:'fixture',inputSchema:{type:'object'}}]};
  const build=async({stagingRoot})=>{
    const stableControl="process.stdout.write(JSON.stringify({release:require('node:path').basename(globalThis.__JHW_MANAGED_RELEASE_ROOT__)})+'\\n');if(process.argv.includes('--hold'))process.stdin.resume();";
    const control="// "+implementation+"\n"+stableControl;
    const trace="if(process.env.JHW_TEST_TRACE)require('node:fs').appendFileSync(process.env.JHW_TEST_TRACE,JSON.stringify({event:process.argv.at(-1),release:require('node:path').basename(globalThis.__JHW_MANAGED_RELEASE_ROOT__)})+'\\n');";
    const hook="// "+implementation+"\n"+trace+(guardHook??"const event=process.argv.at(-1);const release=require('node:path').basename(globalThis.__JHW_MANAGED_RELEASE_ROOT__);const value=event==='SessionEnd'?{}:event==='PostToolUse'?{systemMessage:release}:event==='UserPromptSubmit'?{hookSpecificOutput:{hookEventName:event,additionalContext:release},systemMessage:release}:{hookSpecificOutput:{hookEventName:event}};process.stdout.write(JSON.stringify(value)+'\\n');");
    const mcp=broken?"process.stderr.write('candidate failed\\n');process.exitCode=1;":String.raw`
      const contract=__MCP_CONTRACT__;
      const lines=require('node:readline').createInterface({input:process.stdin});
      lines.on('line',line=>{const request=JSON.parse(line);if(!request.id)return;
        const result=request.method==='initialize'?{protocolVersion:contract.protocolVersion,serverInfo:{name:'fixture',version:require('node:path').basename(globalThis.__JHW_MANAGED_RELEASE_ROOT__)},capabilities:contract.capabilities}:{tools:contract.tools,...(Object.hasOwn(contract,'nextCursor')?{nextCursor:contract.nextCursor}:{})};
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\n');
      });`.replace('__MCP_CONTRACT__',JSON.stringify(mcpOptions));
    for(const [name,body,mode] of [
      ['mcp-server/dist/index.js',mcp,0o644],['mcp-server/dist/control/cli.js',stableControl,0o755],
      ['mcp-server/dist/control/hook-adapter.js',hook,0o755],['mcp-server/dist/runtime/mcp.cjs',mcp,0o644],
      ['mcp-server/dist/runtime/control.cjs',control,0o755],['mcp-server/dist/runtime/hook.cjs',hook,0o755],
    ]) write(stagingRoot,name,body,mode);
    fs.mkdirSync(path.join(stagingRoot,'mcp-server/node_modules'),{mode:0o755});
  };
  const prepare=()=>prepareRelease({repositoryRoot:root,build});
  const first=await prepare();
  const hostContract={commands:['unlock','preflight','portfolio status','task start','task child-start','task contract','task completion-ready','task promote','task status','task handoff','task finish','task recover','task assert-owner','board status','board acquire','board with'],credential_policy:'secure-store-only',name:'jhw-control-host',version:5};
  write(home,'.local/bin/jhw-control-host',`#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(hostContract)}'\n`,0o755);
  for(const name of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(home,name),{recursive:true,mode:0o700});
  await runDeployment({repositoryRoot:root,home,procRoot,argv:['--activate',first.releaseId],
    phaseRunner:options=>options.phase==='validate'?undefined:wiringPhase(options)});
  return {root,home,procRoot,first,prepare,breakCandidate:()=>{broken=true;},useHook:value=>{guardHook=value;},changeImplementation:()=>{implementation='B';write(root,'mcp-server/src/control/hook-adapter.ts','export const implementation="B";');write(root,'skills/claude/task.md','changed ordinary Markdown');write(root,'skills/codex/jhw-task/SKILL.md','changed generated Markdown');},configureMcp:value=>{mcpOptions={...mcpOptions,...value};},entry:path.join(root,'.jhw-runtime/bootstrap/jhw-runtime-entry')};
}
function seedV2Current(f,pair,priorCurrent=null) {
  const activationId=`a-${randomBytes(16).toString('hex')}`;
  const activation=path.join(f.root,'.jhw-runtime/v2/activations',activationId);
  fs.mkdirSync(activation,{recursive:true,mode:0o700});
  for(const directory of [path.join(f.root,'.jhw-runtime/v2'),path.dirname(activation),activation])fs.chmodSync(directory,0o700);
  for(const name of ['mcp-server','scripts','skills'])fs.symlinkSync(`../../../releases/${pair.releaseId}/${name}`,path.join(activation,name));
  fs.symlinkSync(`../../bootstraps/${pair.bootstrapId}`,path.join(activation,'bootstrap'));
  const manifest={version:2,activationId,...pair,predecessorActivationId:priorCurrent?.activationId??null,migrationId:null,createdAt:new Date().toISOString(),priorCurrent};
  const canonical=value=>Array.isArray(value)?value.map(canonical):value!==null&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
  write(activation,'manifest.json',JSON.stringify(canonical(manifest))+'\n',0o600);
  const current=path.join(f.root,'.jhw-runtime/current');fs.unlinkSync(current);fs.symlinkSync(`v2/activations/${activationId}`,current);
  return readActivation({repositoryRoot:f.root});
}
async function v2Fixture(t,{originWiring,adjust}={}) {
  const f=await fixture(t);
  if(originWiring!==undefined)write(f.root,'scripts/install-wiring.sh',originWiring);
  adjust?.(f);
  write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-a";');
  const releaseA=await f.prepare();const deploy=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  const admission=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'));
  let pairA;try{
    pairA=ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:releaseA.releaseId,deployLease:deploy});
    await installRouterV2({repositoryRoot:f.root,releaseId:releaseA.releaseId,deployLease:deploy,admissionLease:admission});
  }finally{admission.close();deploy.close();}
  seedV2Current(f,pairA);return {...f,pairA,releaseA};
}
function pairForToken(f,token) {
  const row=inspectSessionBindingsV2({repositoryRoot:f.root}).find(item=>item.kind==='session'&&item.token===token&&item.live);
  assert.ok(row,`live v2 root binding missing for ${token}; rows=${JSON.stringify(inspectSessionBindingsV2({repositoryRoot:f.root}).map(item=>({token:item.token,kind:item.kind,live:item.live})))}`);
  return {releaseId:row.releaseId,bootstrapId:row.bootstrapId,runtimeContract:row.runtimeContract,compatibilityDigest:row.compatibilityDigest};
}
function run(f,args,options={}) {
  return spawnSync(process.execPath,[f.entry,...args],{encoding:'utf8',timeout:12000,...options});
}
const sampleClient=String.raw`
const {spawnSync}=require('node:child_process');
const r=spawnSync(process.execPath,[process.argv[1],'control'],{encoding:'utf8'});
process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exitCode=r.status??1;
`;

test('session launcher pins its later control invocation to one release',async t=>{
  const f=await fixture(t);
  const r=run(f,['session','--',process.execPath,'-e',sampleClient,f.entry]);
  assert.equal(r.status,0,r.stderr);
  assert.deepEqual(JSON.parse(r.stdout),{release:f.first.releaseId});
});
test('unknown inherited session binding refuses without falling back to current',async t=>{
  const f=await fixture(t);
  const r=run(f,['control'],{env:{...process.env,JHW_RUNTIME_SESSION_BINDING:'s-'+('1'.repeat(32))+':'+('2'.repeat(64))}});
  assert.equal(r.status,75);
  assert.match(r.stderr,/DEPLOY_SESSION_INVALID/);
  assert.equal(r.stdout,'');
});

test('compatible activation validates candidate before changing the default',async t=>{
  const f=await fixture(t);
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');
  const second=await f.prepare();
  const result=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',second.releaseId],phaseRunner:async()=>{}});
  assert.equal(result.code,'DEPLOY_COMPATIBLE_ACTIVATED');
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,second.releaseId);
  const journal=fs.readdirSync(path.join(f.root,'.jhw-runtime')).find(name=>/^\.deploy\.[a-f0-9]{32}$/.test(name));
  assert.ok(journal);assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime',journal,'retention.json'),'utf8')).journal,journal);
});

const persistentClient=String.raw`const fs=require('node:fs');const {spawnSync}=require('node:child_process');const readline=require('node:readline');
const [entry,trace]=process.argv.slice(1);
const call=(args,input='',environment=process.env)=>spawnSync(process.execPath,[entry,...args],{encoding:'utf8',input,env:environment});
const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
send({ready:true});
readline.createInterface({input:process.stdin}).on('line',command=>{
  try {
    if(command==='exit'){process.exit(0);return;}
    if(command==='lost-pin'){const environment={...process.env};delete environment.JHW_RUNTIME_SESSION_BINDING;const r=call(['control'],'',environment);send({status:r.status,stderr:r.stderr,stdout:r.stdout});return;}
    const control=call(['control']);if(control.status!==0)throw new Error(control.stderr);
    const input=[{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'fixture',version:'1'}}},{jsonrpc:'2.0',method:'notifications/initialized'},{jsonrpc:'2.0',id:2,method:'tools/list',params:{}}].map(JSON.stringify).join('\n')+'\n';
    const mcp=call(['mcp'],input);if(mcp.status!==0)throw new Error(mcp.stderr);
    const events=['PreToolUse','PostToolUse','UserPromptSubmit','SessionEnd'];const codes=[];
    for(const event of events){const r=call(['hook','--adapter','codex','--event',event],'{}');codes.push(r.status);}
    const hooks=fs.readFileSync(trace,'utf8').trim().split('\n').slice(-4).map(JSON.parse);
    send({control:JSON.parse(control.stdout).release,mcp:mcp.stdout.trim().split('\n').map(JSON.parse).find(x=>x.id===1).result.serverInfo.version,hooks,codes,token:process.env.JHW_RUNTIME_SESSION_BINDING});
  }catch(error){send({error:error.message});}
});`;

async function until(check,label) {
  const deadline=Date.now()+10000;
  while(!check()){if(Date.now()>deadline)assert.fail('timed out: '+label);await new Promise(resolve=>setTimeout(resolve,10));}
}
function startClient(t,f) {
  const trace=path.join(f.root,'trace-'+Math.random().toString(16).slice(2)+'.jsonl');
  const child=spawn(process.execPath,[f.entry,'session','--',process.execPath,'-e',persistentClient,f.entry,trace],{
    stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,LANG:'C',JHW_TEST_TRACE:trace}});
  let buffered='';let stderr='';const messages=[];
  child.stdout.on('data',chunk=>{buffered+=chunk;let n;while((n=buffered.indexOf('\n'))>=0){messages.push(JSON.parse(buffered.slice(0,n)));buffered=buffered.slice(n+1);}});
  child.stderr.on('data',chunk=>{stderr+=chunk;});
  const done=once(child,'close');
  t.after(async()=>{child.stdin.end();await done;});
  return {child,done,ready:async()=>{await until(()=>messages.length||child.exitCode!==null,'session ready '+stderr);assert.equal(child.exitCode,null,stderr);assert.deepEqual(messages.shift(),{ready:true});},
    request:async command=>{child.stdin.write(command+'\n');await until(()=>messages.length||child.exitCode!==null,'client response '+stderr);const result=messages.shift();assert.ok(result,stderr);assert.equal(result.error,undefined);return result;}};
}
function snapshotConsumer(f,pid) {
  const name=path.join(f.procRoot,String(pid));fs.mkdirSync(name,{mode:0o700});
  for(const file of ['stat','status','cmdline']) write(name,file,fs.readFileSync('/proc/'+pid+'/'+file),0o600);
  write(name,'environ','',0o600);fs.symlinkSync(f.root,path.join(name,'cwd'));
}
function assertSample(sample,release) {
  assert.equal(sample.control,release);assert.equal(sample.mcp,release);
  assert.deepEqual(sample.codes,[0,0,0,0]);assert.equal(sample.hooks.length,4);
  assert.deepEqual(sample.hooks.map(x=>x.event),['PreToolUse','PostToolUse','UserPromptSubmit','SessionEnd']);
  assert.ok(sample.hooks.every(x=>x.release===release));
}
const compatible=(f,releaseId)=>runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate-compatible',releaseId],phaseRunner:async()=>{}});
test('live A keeps control, reconnecting MCP and every hook on A while new B uses B',async t=>{
  const f=await fixture(t);const a=startClient(t,f);await a.ready();
  snapshotConsumer(f,a.child.pid);assertSample(await a.request('sample'),f.first.releaseId);
  f.changeImplementation();const second=await f.prepare();
  let verifiedRealWiring=false;
  const published=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',second.releaseId],phaseRunner:async options=>{verifiedRealWiring=true;return wiringPhase(options);}});
  assert.equal(verifiedRealWiring,true);
  assert.equal(published.inventory.before.bound.managed,1);assert.equal(a.child.exitCode,null);
  assertSample(await a.request('sample'),f.first.releaseId);
  const b=startClient(t,f);await b.ready();assertSample(await b.request('sample'),second.releaseId);
  snapshotConsumer(f,b.child.pid);await compatible(f,f.first.releaseId);
  assertSample(await a.request('sample'),f.first.releaseId);assertSample(await b.request('sample'),second.releaseId);
  const c=startClient(t,f);await c.ready();assertSample(await c.request('sample'),f.first.releaseId);
  assert.throws(()=>acquireLease(path.join(f.root,'.jhw-runtime/admission.lock')),{code:'DEPLOY_LOCK_CONTENDED'});
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate',f.first.releaseId],phaseRunner:async()=>{}}),{code:'DEPLOY_CONSUMERS_ACTIVE'});
});
test('v2 compatible publication keeps both bound pairs callable',async t=>{
  const f=await v2Fixture(t);const samples=[];
  const a=startClient(t,f);await a.ready();snapshotConsumer(f,a.child.pid);
  const oldResponse=await a.request('sample');assertSample(oldResponse,f.pairA.releaseId);const oldSample={...oldResponse,pair:pairForToken(f,oldResponse.token)};samples.push(oldSample);
  assert.deepEqual(oldSample.pair,f.pairA);
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-b";');const releaseB=await f.prepare();
  let verifiedRealWiring=false;const published=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',releaseB.releaseId],phaseRunner:async options=>{verifiedRealWiring=true;return wiringPhase(options);}});
  assert.equal(published.code,'DEPLOY_COMPATIBLE_ACTIVATED');
  assert.equal(verifiedRealWiring,true);
  const selected=readActivation({repositoryRoot:f.root});
  const pairB={releaseId:selected.releaseId,bootstrapId:selected.bootstrapId,runtimeContract:selected.runtimeContract,
    compatibilityDigest:selected.compatibilityDigest};
  const b=startClient(t,f);await b.ready();snapshotConsumer(f,b.child.pid);
  const newResponse=await b.request('sample');assertSample(newResponse,pairB.releaseId);const newSample={...newResponse,pair:pairForToken(f,newResponse.token)};samples.push(newSample);
  assert.deepEqual(newSample.pair,pairB);
  const rollback=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--rollback'],phaseRunner:async()=>{}});
  assert.equal(rollback.code,'DEPLOY_ROLLED_BACK');
  const afterA=await a.request('sample');const afterB=await b.request('sample');
  assertSample(afterA,f.pairA.releaseId);assertSample(afterB,pairB.releaseId);
  samples.push({...afterA,pair:pairForToken(f,afterA.token)});
  samples.push({...afterB,pair:pairForToken(f,afterB.token)});
  assert.deepEqual(samples.at(-2).pair,f.pairA);assert.deepEqual(samples.at(-1).pair,pairB);
  assert.ok(samples.every(row=>row.codes.every(code=>code===0)));
  assert.equal((await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--status']})).recoveryPending,0);
});
for(const operation of ['--activate-compatible','--activate'])
  test(`v2 ${operation} builds the bootstrap from the deployed release although its helpers did not change`,async t=>{
    const f=await v2Fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation="v2-b";');const releaseB=await f.prepare();
    const helpersOf=releaseId=>['runtime-entry.mjs','runtime-safety.mjs','runtime-store.mjs'].map(name=>fs.readFileSync(path.join(f.root,'.jhw-runtime/releases',releaseId,'scripts',name),'utf8'));
    assert.deepEqual(helpersOf(releaseB.releaseId),helpersOf(f.releaseA.releaseId));
    await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:[operation,releaseB.releaseId],phaseRunner:async()=>{}});
    const current=readActivation({repositoryRoot:f.root});assert.equal(current.releaseId,releaseB.releaseId);
    const spoil=releaseId=>fs.appendFileSync(path.join(f.root,'.jhw-runtime/releases',releaseId,'skills/claude/task.md'),'changed');
    // Every entry verifies the whole tree of the selected release and of the bootstrap's source release.
    spoil(f.releaseA.releaseId);
    const called=run(f,['control']);assert.equal(called.status,0,called.stderr);assert.deepEqual(JSON.parse(called.stdout),{release:releaseB.releaseId});
    spoil(releaseB.releaseId);
    const refused=run(f,['control']);assert.notEqual(refused.status,0);assert.equal(refused.stdout,'');assert.match(refused.stderr,/DEPLOY_/);
    const source=bootstrapId=>JSON.parse(fs.readFileSync(path.join(f.root,`.jhw-runtime/v2/bootstrap-catalog/${bootstrapId}.json`),'utf8')).sourceReleaseId;
    assert.equal(source(current.bootstrapId),releaseB.releaseId);assert.equal(source(f.pairA.bootstrapId),f.releaseA.releaseId);
  });
test('v2 activate-compatible rejects incompatible candidate without consumers',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/control/schemas.ts','export const stateVersion=99;');const candidate=await f.prepare();
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:async()=>{}}),{code:'DEPLOY_COMPATIBILITY_MISMATCH'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
});

test('v2 activate publishes an incompatible candidate only while stopped and rollback restores its predecessor',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="detached-source";');
  const candidate=await f.prepare();
  assert.notEqual(releaseCompatibility({repositoryRoot:f.root,releaseId:candidate.releaseId}),before.compatibilityDigest);

  const activated=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate',candidate.releaseId],phaseRunner:async()=>{}});
  assert.equal(activated.code,'DEPLOY_ACTIVATED');
  assert.equal(activated.previousReleaseId,before.releaseId);
  assert.equal(activated.releaseId,candidate.releaseId);
  assert.equal(activated.inventory.before.clear,true);
  assert.equal(activated.inventory.after.clear,true);
  const selected=readActivation({repositoryRoot:f.root});
  assert.equal(selected.version,2);
  assert.equal(selected.releaseId,candidate.releaseId);
  assert.equal(selected.predecessorActivationId,before.activationId);
  const repeated=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate',candidate.releaseId],phaseRunner:async()=>{}});
  assert.equal(repeated.unchanged,true);
  assert.equal(repeated.releaseId,candidate.releaseId);
  const unchanged=readActivation({repositoryRoot:f.root});
  assert.equal(unchanged.activationId,selected.activationId);
  assert.equal(unchanged.predecessorActivationId,before.activationId);
  const status=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--status']});
  assert.equal(status.releaseId,candidate.releaseId);
  assert.equal(status.recoveryPending,0);
  assert.equal(status.inventory.clear,true);

  const safetyUrl=new URL('./runtime-safety.mjs',import.meta.url).href;
  const holderSource='import {acquireLease} from '+JSON.stringify(safetyUrl)+';const lease=acquireLease(process.argv[1],{shared:true});process.stdout.write("ready\\n");process.stdin.resume();process.stdin.on("end",()=>lease.close());';
  const holder=spawn(process.execPath,['--input-type=module','-e',holderSource,
    path.join(f.root,'.jhw-runtime/v2/bootstraps',selected.bootstrapId,'lease')],{stdio:['pipe','pipe','pipe']});
  t.after(()=>{if(holder.exitCode===null)holder.kill('SIGKILL');});
  assert.equal(String((await once(holder.stdout,'data'))[0]),'ready\n');
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--rollback'],phaseRunner:async()=>{}}),
    {code:'DEPLOY_CONSUMERS_ACTIVE',reason:'orphan_generation_lease'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),selected);
  holder.stdin.end();await once(holder,'exit');

  const rolled=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--rollback'],phaseRunner:async()=>{}});
  assert.equal(rolled.code,'DEPLOY_ROLLED_BACK');
  assert.equal(rolled.releaseId,before.releaseId);
  assert.equal((await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--status']})).recoveryPending,0);
});
test('stopped publication checks generation leases without walking invocation history under the publication lock',async t=>{
  const f=await v2Fixture(t);
  const origin=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="stopped-history";');
  const candidate=await f.prepare();
  const invocations=path.join(f.root,'.jhw-runtime/v2/invocations');
  fs.mkdirSync(invocations,{recursive:true,mode:0o700});
  let exclusive=false,walks=0,lateLease;
  const opendir=fs.opendirSync;
  t.mock.method(fs,'opendirSync',function(name,...args){
    if(exclusive && fs.realpathSync(name)===invocations) walks++;
    return opendir.call(this,name,...args);
  });
  const phase=async()=>{};
  phase.observe=event=>{
    if(event.phase==='publication_acquired'){
      exclusive=true;
      lateLease=acquireLease(path.join(f.root,'.jhw-runtime/v2/bootstraps',origin.bootstrapId,'lease'),{shared:true});
    }
    if(event.phase==='publication_released')exclusive=false;
  };
  try {
    await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
      argv:['--activate',candidate.releaseId],phaseRunner:phase}),
      {code:'DEPLOY_CONSUMERS_ACTIVE',reason:'orphan_generation_lease'});
  } finally {lateLease?.close();}
  assert.deepEqual(readActivation({repositoryRoot:f.root}),origin);
  assert.equal(walks,0);
});

test('v2 stopped activation preserves current when a consumer is active or inventory is uncertain',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="detached-source";');
  const candidate=await f.prepare();
  const client=startClient(t,f);await client.ready();snapshotConsumer(f,client.child.pid);
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate',candidate.releaseId],phaseRunner:async()=>{}}),{code:'DEPLOY_CONSUMERS_ACTIVE'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
  client.child.stdin.end();await client.done;
  fs.rmSync(path.join(f.procRoot,String(client.child.pid)),{recursive:true});

  const uncertain=path.join(f.procRoot,'999');fs.mkdirSync(uncertain,{mode:0o700});
  write(uncertain,'stat','999 (fixture) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n',0o600);
  write(uncertain,'cmdline','jhw-control\0',0o600);
  write(uncertain,'environ','',0o600);
  fs.symlinkSync(f.root,path.join(uncertain,'cwd'));
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate',candidate.releaseId],phaseRunner:async()=>{}}),{code:'DEPLOY_INVENTORY_UNCERTAIN'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
  const status=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--status']});
  assert.equal(status.releaseId,before.releaseId);
  assert.equal(status.recoveryPending,0);
});

// #353: a process that starts or ends anywhere on the host while a check reads /proc makes that one sample uncertain.
// Each sample reads the process list twice: `before` runs ahead of the first read, `during` ahead of the second.
function watchSamples(t,f,{before=()=>{},during=()=>{}}={}) {
  const read=fs.readdirSync;const seen={samples:0};let reads=0;
  t.mock.method(fs,'readdirSync',function(name,...args){
    if(typeof name==='string'&&name.startsWith('/proc/self/fd/')&&fs.realpathSync(name)===f.procRoot){
      if(reads++%2===0)before(++seen.samples);else during(seen.samples);
    }
    return read.call(this,name,...args);
  });
  return seen;
}
const passingProcess=f=>{
  const entry=path.join(f.procRoot,'999');
  return {start:()=>fs.mkdirSync(entry),end:()=>fs.rmSync(entry,{recursive:true,force:true})};
};
const deployFixture=(f,...argv)=>runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv,phaseRunner:async()=>{}});

// Break caught (#353): any of the six checks before the pointer moves refusing on its first uncertain sample.
test('v2 stopped activation samples each of its checks again when a process came and went',async t=>{
  const f=await v2Fixture(t);write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="passing-process";');
  const candidate=await f.prepare();const passing=passingProcess(f);
  const seen=watchSamples(t,f,{before:sample=>{if(sample%2===1)passing.start();},during:passing.end});
  assert.equal((await deployFixture(f,'--activate',candidate.releaseId)).code,'DEPLOY_ACTIVATED');
  assert.equal(seen.samples,12);
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,candidate.releaseId);
  assert.equal((await deployFixture(f,'--status')).recoveryPending,0);
});
// Break caught (#353): a check that accepts an uncertain sample, samples forever, or hides how often it looked.
test('v2 stopped activation refuses a process that stays uncertain and reports how often it was sampled',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="lasting-process";');
  const candidate=await f.prepare();passingProcess(f).start();const seen=watchSamples(t,f);let refusal;
  await assert.rejects(deployFixture(f,'--activate',candidate.releaseId),error=>{refusal=error;return true;});
  assert.equal(seen.samples,5);
  assert.deepEqual(deploymentErrorOutput(refusal),{error:{code:'DEPLOY_INVENTORY_UNCERTAIN',samples:5,
    inventory:{clear:false,counts:{tui:0,app_server:0,legacy:0,managed:0},uncertain:1}}});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
  assert.equal((await deployFixture(f,'--status')).recoveryPending,0);
});
// Break caught (#353): a consumer being waited out because the sample that saw it was also uncertain.
test('v2 stopped activation refuses a consumer at any check without another sample even when that sample was also uncertain',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="passing-consumer";');
  const candidate=await f.prepare();const passing=passingProcess(f);const consumer=path.join(f.procRoot,'101');
  const uid=process.getuid();let refusedAt;
  const seen=watchSamples(t,f,{before:sample=>{
    if(sample!==refusedAt)return;
    passing.start();fs.mkdirSync(consumer);
    write(consumer,'status','Uid:\t'+[uid,uid,uid,uid].join('\t')+'\n',0o600);
    write(consumer,'stat','101 (claude) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n',0o600);
    write(consumer,'cmdline','claude\0',0o600);write(consumer,'environ','',0o600);fs.symlinkSync(f.root,path.join(consumer,'cwd'));
  },during:()=>{passing.end();fs.rmSync(consumer,{recursive:true,force:true});}});
  for(refusedAt=1;refusedAt<=6;refusedAt++) {
    seen.samples=0;
    await assert.rejects(deployFixture(f,'--activate',candidate.releaseId),error=>{
      assert.equal(error.code,'DEPLOY_INVENTORY_UNCERTAIN',`check ${refusedAt}`);assert.equal(error.samples,1);
      assert.equal(error.inventory.counts.tui,1);return true;
    });
    assert.equal(seen.samples,refusedAt);
    assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
  }
  refusedAt=undefined;assert.equal((await deployFixture(f,'--status')).recoveryPending,0);
});
// Break caught (#353): more or longer samples than the five-second publication limit of a stopped update allows.
test('v2 stopped activation publishes in time when both checks under the publication lock need every sample',async t=>{
  const f=await v2Fixture(t);write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="slowest-samples";');
  const candidate=await f.prepare();const passing=passingProcess(f);let publishing=0;let renamedAfter;
  const seen=watchSamples(t,f,{before:()=>{if(publishing&&publishing++%5!==0)passing.start();},during:passing.end});
  const phase=async()=>{};phase.observe=event=>{
    if(event.phase==='publication_acquired')publishing=1;
    if(event.phase==='pointer_renamed'){publishing=0;renamedAfter=Number(event.elapsedNs)/1e6;}
  };
  const activated=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate',candidate.releaseId],phaseRunner:phase});
  assert.equal(activated.code,'DEPLOY_ACTIVATED');assert.equal(seen.samples,14);
  assert.ok(renamedAfter>=1600&&renamedAfter<5000,`${renamedAfter} ms`);t.diagnostic(`publication ${Math.round(renamedAfter)} ms`);
});
// Break caught (#353): the rollback paths keeping their own single sample.
for(const [name,file] of [['that keeps sessions','mcp-server/src/index.ts'],['of a stopped update','mcp-server/src/control/worktree.ts']])
  test(`v2 rollback ${name} samples its checks again when a process came and went`,async t=>{
    const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
    write(f.root,file,'export const generation="passing-rollback";');const candidate=await f.prepare();
    assert.equal((await deployFixture(f,'--activate',candidate.releaseId)).code,'DEPLOY_ACTIVATED');
    const passing=passingProcess(f);
    const seen=watchSamples(t,f,{before:sample=>{if(sample%2===1)passing.start();},during:passing.end});
    assert.equal((await deployFixture(f,'--rollback')).code,'DEPLOY_ROLLED_BACK');
    assert.ok(seen.samples>4,String(seen.samples));
    assert.equal(readActivation({repositoryRoot:f.root}).releaseId,before.releaseId);
    assert.equal((await deployFixture(f,'--status')).recoveryPending,0);
  });

test('v2 candidate status classifies compatible and stopped releases without changing runtime state',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-status-compatible";');
  const compatibleCandidate=await f.prepare();
  write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="v2-status-stopped";');
  const stoppedCandidate=await f.prepare();
  const currentPath=path.join(f.root,'.jhw-runtime/current');
  const pointerBefore=fs.readlinkSync(currentPath);
  const journalsRoot=path.join(f.root,'.jhw-runtime/v2/journals');
  const journalsBefore=fs.existsSync(journalsRoot)?fs.readdirSync(journalsRoot).sort():[];

  const compatibleStatus=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--status',compatibleCandidate.releaseId]});
  assert.deepEqual(compatibleStatus.candidate,{releaseId:compatibleCandidate.releaseId,activationMode:'compatible',mcpContractVerified:true});
  const stoppedStatus=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--status',stoppedCandidate.releaseId]});
  assert.deepEqual(stoppedStatus.candidate,{releaseId:stoppedCandidate.releaseId,activationMode:'stopped',mcpContractVerified:true});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
  assert.equal(fs.readlinkSync(currentPath),pointerBefore);
  assert.deepEqual(fs.existsSync(journalsRoot)?fs.readdirSync(journalsRoot).sort():[],journalsBefore);
  assert.equal(fs.readdirSync(path.join(f.root,'.jhw-runtime/v2')).some(name=>name.startsWith('.pair-validation.')),false);
});

test('v2 candidate status rejects a changed existing MCP tool before publication',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  f.configureMcp({tools:[{name:'fixture',inputSchema:{type:'object',properties:{project:{type:'string'}},required:['project']} }]});
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-status-contract-changed";');
  const candidate=await f.prepare();
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--status',candidate.releaseId]}),{
      code:'DEPLOY_COMPATIBILITY_MISMATCH',reason:'mcp_contract_changed',changedTools:['fixture']});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
  assert.equal(fs.readdirSync(path.join(f.root,'.jhw-runtime/v2')).some(name=>name.startsWith('.pair-validation.')),false);
});

test('v2 candidate status accepts an added MCP tool and marks the comparison verified',async t=>{
  const f=await v2Fixture(t);
  f.configureMcp({tools:[{name:'fixture',inputSchema:{type:'object'}},{name:'fixture_by_id',inputSchema:{type:'object'}}]});
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-status-tool-added";');
  const candidate=await f.prepare();
  const status=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--status',candidate.releaseId]});
  assert.deepEqual(status.candidate,{releaseId:candidate.releaseId,activationMode:'compatible',mcpContractVerified:true});
  assert.equal(fs.readdirSync(path.join(f.root,'.jhw-runtime/v2')).some(name=>name.startsWith('.pair-validation.')),false);
});

test('v2 candidate status releases the deploy lease when probe cleanup fails',async t=>{
  const f=await v2Fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation="v2-status-cleanup";');
  const candidate=await f.prepare();const original=fs.rmdirSync;let injected=false;
  fs.rmdirSync=(target,...args)=>{
    if(!injected&&String(target).includes('.pair-validation.')){injected=true;throw new Error('injected status cleanup failure');}
    return original(target,...args);
  };
  try {
    await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
      argv:['--status',candidate.releaseId]}),/injected status cleanup failure/);
  } finally {fs.rmdirSync=original;}
  assert.equal(injected,true);
  const lease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));lease.close();
});

test('v2 candidate status rejects a stable router change without changing runtime state',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  const currentPath=path.join(f.root,'.jhw-runtime/current');const pointerBefore=fs.readlinkSync(currentPath);
  fs.appendFileSync(path.join(f.root,'scripts/install-wiring.sh'),'\n# stable router changed\n');
  const candidate=await f.prepare();
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--status',candidate.releaseId]}),{code:'DEPLOY_COMPATIBILITY_MISMATCH',reason:'stopped_migration_required'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
  assert.equal(fs.readlinkSync(currentPath),pointerBefore);
  const journalsRoot=path.join(f.root,'.jhw-runtime/v2/journals');
  assert.equal(fs.existsSync(journalsRoot)?fs.readdirSync(journalsRoot).filter(name=>name.startsWith('d-')).length:0,0);
});

test('v2 candidate status accepts the deployed v6 to v7 host wiring transition',async t=>{
  const repositoryRoot=path.dirname(source);
  const old=spawnSync('git',['show','68cd81d57c8924cc7dd7f01468e8b066003c0c29:scripts/install-wiring.sh'],
    {cwd:repositoryRoot,encoding:null});
  assert.equal(old.status,0,old.stderr?.toString());
  const f=await v2Fixture(t,{originWiring:old.stdout});
  write(f.root,'scripts/install-wiring.sh',fs.readFileSync(path.join(source,'install-wiring.sh')));
  const v6={commands:['unlock','preflight','portfolio status','task start','task child-start','task contract',
    'task completion-ready','task promote','task status','task handoff','task finish','task recover',
    'task assert-owner','board status','board acquire','board with','repository register'],
    credential_policy:'secure-store-only',name:'jhw-control-host',version:6};
  write(f.home,'.local/bin/jhw-control-host',`#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(v6)}'\n`,0o755);
  const candidate=await f.prepare();
  const status=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--status',candidate.releaseId]});
  assert.deepEqual(status.candidate,{releaseId:candidate.releaseId,activationMode:'stopped',
    mcpContractVerified:true,hostWiringTransition:true});
});

test('v2 candidate status keeps the prior v5 to v6 host wiring transition',async t=>{
  const repositoryRoot=path.dirname(source);
  const old=spawnSync('git',['show','54b2253dfa54490d6af442f6253bac318a0c5943:scripts/install-wiring.sh'],
    {cwd:repositoryRoot,encoding:null});
  const candidateWiring=spawnSync('git',
    ['show','68cd81d57c8924cc7dd7f01468e8b066003c0c29:scripts/install-wiring.sh'],
    {cwd:repositoryRoot,encoding:null});
  assert.equal(old.status,0,old.stderr?.toString());
  assert.equal(candidateWiring.status,0,candidateWiring.stderr?.toString());
  const f=await v2Fixture(t,{originWiring:old.stdout});
  write(f.root,'scripts/install-wiring.sh',candidateWiring.stdout);
  const candidate=await f.prepare();
  const status=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--status',candidate.releaseId]});
  assert.deepEqual(status.candidate,{releaseId:candidate.releaseId,activationMode:'stopped',
    mcpContractVerified:true,hostWiringTransition:true});
});

test('v2 candidate status refuses a host wiring transition when the previous release could not be restored',async t=>{
  const old=spawnSync('git',['show','68cd81d57c8924cc7dd7f01468e8b066003c0c29:scripts/install-wiring.sh'],
    {cwd:path.dirname(source),encoding:null});
  assert.equal(old.status,0,old.stderr?.toString());
  const f=await v2Fixture(t,{originWiring:old.stdout});
  write(f.root,'scripts/install-wiring.sh',fs.readFileSync(path.join(source,'install-wiring.sh')));
  const candidate=await f.prepare();
  const status=()=>runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--status',candidate.releaseId]});
  assert.equal((await status()).candidate.hostWiringTransition,true);
  const origin=readActivation({repositoryRoot:f.root}).releaseId;
  const damaged=path.join(f.root,'.jhw-runtime/releases',origin,'scripts/install-wiring.sh');
  fs.appendFileSync(damaged,'\n# changed after activation\n');
  await assert.rejects(status(),error=>error.code==='DEPLOY_RELEASE_INVALID');
});

test('host wiring transition verifier runs from any repository directory and still refuses changed bytes',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'jhw-host-wiring-outer-'));t.after(()=>fs.rmSync(root,{recursive:true}));
  const repo=path.join(root,'repo');const name='test-host-wiring-transition.sh';
  const script=write(repo,'scripts/'+name,fs.readFileSync(path.join(source,name)),0o755);
  write(repo,'mcp-server/package.json','{}');
  for(const args of [['init','-q'],['add','.'],['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']]) {
    const r=spawnSync('git',args,{cwd:repo,encoding:'utf8'});assert.equal(r.status,0,r.stderr);
  }
  write(root,'bin/docker','#!/bin/sh\ncat >/dev/null\necho container-started\n',0o755);
  const start=(directory,command,includeWorktree)=>spawnSync('bash',[command],{cwd:path.join(repo,directory),encoding:'utf8',
    env:{PATH:path.join(root,'bin')+':'+process.env.PATH,HOME:root,TMPDIR:root,LANG:'C',
      JHW_HOST_WIRING_ORIGIN_REVISION:'HEAD',JHW_HOST_WIRING_INCLUDE_WORKTREE:includeWorktree}});
  for(const includeWorktree of ['0','1'])for(const [directory,command] of [['.','scripts/'+name],['scripts',name],['mcp-server','../scripts/'+name]]) {
    await t.test(`${command} from ${directory}, include worktree ${includeWorktree}`,()=>{
      const r=start(directory,command,includeWorktree);
      assert.equal(r.status,0,`status ${r.status}: ${r.stderr}`);assert.match(r.stdout,/^container-started$/m);
    });
  }
  fs.appendFileSync(script,'\n# changed after commit\n');
  for(const [directory,command] of [['.','scripts/'+name],['scripts',name]]) {
    await t.test(`changed ${command} from ${directory} is refused`,()=>{
      const r=start(directory,command,'0');
      assert.equal(r.status,1);assert.match(r.stderr,/executing verifier differs from selected revision/);
      assert.doesNotMatch(r.stdout,/container-started/);
    });
  }
});

test('v2 status and stopped activation reject a changed runtime entry router hash',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  const currentPath=path.join(f.root,'.jhw-runtime/current');const pointerBefore=fs.readlinkSync(currentPath);
  fs.appendFileSync(path.join(f.root,'scripts/jhw-runtime-entry'),'\n# runtime entry changed\n');
  const candidate=await f.prepare();
  for(const argv of [['--status',candidate.releaseId],['--activate',candidate.releaseId]])
    await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv,phaseRunner:async()=>{}}),
      {code:'DEPLOY_COMPATIBILITY_MISMATCH',reason:'bootstrap_refresh_required'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
  assert.equal(fs.readlinkSync(currentPath),pointerBefore);
  const journalsRoot=path.join(f.root,'.jhw-runtime/v2/journals');
  assert.equal(fs.existsSync(journalsRoot)?fs.readdirSync(journalsRoot).filter(name=>name.startsWith('d-')).length:0,0);
});

test('v2 publication EX performs no retained release payload reads',async t=>{
  const f=await v2Fixture(t);const a=startClient(t,f);await a.ready();snapshotConsumer(f,a.child.pid);
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-no-ex-read";');const candidate=await f.prepare();
  let exclusive=false;const payloadReads=[];const original=fs.readSync;fs.readSync=function(fd,...args){
    if(exclusive){try{const file=fs.readlinkSync(`/proc/self/fd/${fd}`);if(file.includes('/.jhw-runtime/releases/'))payloadReads.push(file);}catch{}}
    return original.call(this,fd,...args);
  };
  const phase=async()=>{};phase.observe=value=>{if(value.phase==='publication_acquired')exclusive=true;if(value.phase==='publication_released')exclusive=false;};
  try{await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:phase});}finally{fs.readSync=original;}
  assert.deepEqual(payloadReads,[]);
});

for(const failure of ['timeout','current change','root change'])test(`rejected v2 publication releases EX before payload inspection: ${failure}`,async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/index.ts',`export const generation=${JSON.stringify('rejected-'+failure)};`);
  const candidate=await f.prepare();let entered=false;let unlocked=false;let expectedObservation=before.observation;
  const payloadReads=[];const original=fs.readSync;
  fs.readSync=function(fd,...args){
    if(entered&&!unlocked){
      let file;try{file=fs.readlinkSync(`/proc/self/fd/${fd}`);}catch{}
      if(file?.includes('/.jhw-runtime/releases/')||file?.includes('/.jhw-runtime/v2/bootstraps/')){
        const probe=spawnSync('/usr/bin/flock',['--shared','--nonblock','--conflict-exit-code','75',path.join(f.root,'.jhw-runtime/publication.lock'),'/bin/true']);
        assert.ok(probe.status===0||probe.status===75,`flock probe failed: ${probe.status}`);
        if(probe.status===75)payloadReads.push(file);else unlocked=true;
      }
    }
    return original.call(this,fd,...args);
  };
  const phase=async()=>{};phase.observe=value=>{
    if(value.phase!=='publication_acquired')return;entered=true;
    if(failure==='timeout'){const until=Date.now()+1050;while(Date.now()<until){}}
    else if(failure==='current change'){
      const current=path.join(f.root,'.jhw-runtime/current');const target=fs.readlinkSync(current);
      fs.renameSync(current,current+'.foreign-preimage');fs.symlinkSync(target,current);
      const stat=fs.lstatSync(current,{bigint:true});
      expectedObservation={target,dev:String(stat.dev),ino:String(stat.ino),ctimeNs:String(stat.ctimeNs)};
    }else fs.mkdirSync(path.join(f.root,'.jhw-runtime/v2/sessions','s-'+'9'.repeat(32)),{recursive:true,mode:0o700});
  };
  try{await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:phase}),{
      code:failure==='timeout'?'DEPLOY_SOURCE_CHANGED':failure==='current change'?'DEPLOY_CURRENT_CHANGED':'DEPLOY_CONSUMERS_ACTIVE',
    });}finally{fs.readSync=original;}
  assert.equal(entered,true);assert.deepEqual(payloadReads,[]);
  assert.deepEqual(readActivation({repositoryRoot:f.root}).observation,expectedObservation);
});

for(const kind of ['creating','retired'])test(`publication metadata rejects incomplete ${kind} private roots`,async t=>{
  const f=await v2Fixture(t);const evidence=prepareRuntimeEvidence({repositoryRoot:f.root,pairs:[f.pairA]});
  const prepared=preparePairPublicationEvidence({repositoryRoot:f.root,evidence,current:readActivation({repositoryRoot:f.root}),roots:[]});
  const id='s-'+'9'.repeat(32);const name=kind==='creating'?`.creating.${id}`:`.retired.${id}.${'8'.repeat(32)}`;
  fs.mkdirSync(path.join(f.root,'.jhw-runtime/v2/sessions',name),{recursive:true,mode:0o700});
  const publication=acquireLease(path.join(f.root,'.jhw-runtime/publication.lock'),{create:true});
  try{
    assert.throws(()=>inspectSessionBindingsV2({repositoryRoot:f.root}),{code:'DEPLOY_SESSION_INVALID'});
    assert.throws(()=>revalidatePairPublicationEvidence({repositoryRoot:f.root,prepared}),{code:'DEPLOY_SESSION_INVALID'});
  }finally{publication.close();evidence.close();}
});

test('second publication index acquisition failure releases the first index',async t=>{
  const f=await v2Fixture(t);const evidence=prepareRuntimeEvidence({repositoryRoot:f.root,pairs:[f.pairA]});
  const prepared=preparePairPublicationEvidence({repositoryRoot:f.root,evidence,current:readActivation({repositoryRoot:f.root}),roots:[]});
  const safety=new URL('./runtime-safety.mjs',import.meta.url).href;
  const holderSource=`import {acquireLease} from ${JSON.stringify(safety)};const lease=acquireLease(process.argv[1],{create:true});console.log('ready');process.stdin.once('data',()=>{lease.close();process.exit(0)});`;
  const holder=spawn(process.execPath,['--input-type=module','-e',holderSource,path.join(f.root,'.jhw-runtime/v2/session-index.lock')],{stdio:['pipe','pipe','pipe']});
  const done=once(holder,'close');let output='';let errors='';holder.stdout.on('data',chunk=>{output+=chunk;});holder.stderr.on('data',chunk=>{errors+=chunk;});
  let publication;
  try{
    await until(()=>output.includes('ready')||holder.exitCode!==null,'v2 index holder');assert.equal(holder.exitCode,null,errors);
    publication=acquireLease(path.join(f.root,'.jhw-runtime/publication.lock'),{create:true});
    assert.throws(()=>revalidatePairPublicationEvidence({repositoryRoot:f.root,prepared}),{code:'DEPLOY_SESSION_INVALID'});
    const contenderSource=`import {acquireLease} from ${JSON.stringify(safety)};try{const lease=acquireLease(process.argv[1]);lease.close();console.log('acquired')}catch(error){console.log(error.code);process.exitCode=75}`;
    const contender=spawnSync(process.execPath,['--input-type=module','-e',contenderSource,path.join(f.root,'.jhw-runtime/session-index.lock')],{encoding:'utf8'});
    assert.equal(contender.status,0,contender.stdout+contender.stderr);assert.equal(contender.stdout.trim(),'acquired');
  }finally{
    publication?.close();evidence.close();if(holder.exitCode===null)holder.stdin.write('release\n');await done;
  }
});

test('pre-pointer cleanup failure still releases every deployment lease',async t=>{
  const f=await v2Fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation="v2-cleanup";');const candidate=await f.prepare();
  const sync=fs.fsyncSync;let inject=false;fs.fsyncSync=function(fd){
    if(inject){try{if(fs.readlinkSync(`/proc/self/fd/${fd}`).endsWith('candidate-probe.log'))throw new Error('injected log fsync failure');}catch(error){if(error.message.includes('injected'))throw error;}}
    return sync.call(this,fd);
  };
  const phase=async()=>{};phase.observe=value=>{if(value.phase==='publication_acquired'){
    const current=path.join(f.root,'.jhw-runtime/current');const target=fs.readlinkSync(current);fs.unlinkSync(current);fs.symlinkSync(target,current);inject=true;
  }};
  try{await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:phase}),/injected log fsync failure/);}finally{fs.fsyncSync=sync;}
  const safety=new URL('./runtime-safety.mjs',import.meta.url).href;
  for(const name of ['publication.lock','admission.lock','deploy.lock']){
    const source=`import {acquireLease} from ${JSON.stringify(safety)};const lease=acquireLease(process.argv[1]);lease.close();`;
    const result=spawnSync(process.execPath,['--input-type=module','-e',source,path.join(f.root,'.jhw-runtime',name)],{encoding:'utf8'});
    assert.equal(result.status,0,`${name}: ${result.stderr}`);
  }
});
test('v2 candidate MCP contract rejection preserves current',async t=>{
  const f=await v2Fixture(t);const a=startClient(t,f);await a.ready();snapshotConsumer(f,a.child.pid);
  const before=readActivation({repositoryRoot:f.root});f.configureMcp({tools:[]});
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-contract-rejected";');const candidate=await f.prepare();
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:async()=>{}}),{code:'DEPLOY_CONSUMERS_ACTIVE',reason:'stopped_rollback_required'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
  const journal=fs.readdirSync(path.join(f.root,'.jhw-runtime/v2/journals')).find(name=>name.startsWith('d-'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime/v2/journals',journal,'state.json'),'utf8')).status,'complete');
});
test('v2 publication refuses an unknown legacy consumer',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  const p=path.join(f.procRoot,'101');fs.mkdirSync(p);write(p,'status','Uid:\t'+[process.getuid(),process.getuid(),process.getuid(),process.getuid()].join('\t')+'\n',0o600);
  write(p,'stat','101 (fixture) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n',0o600);
  write(p,'cmdline','jhw-control\0',0o600);write(p,'environ','',0o600);fs.symlinkSync(f.root,path.join(p,'cwd'));
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-unknown-consumer";');const candidate=await f.prepare();
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:async()=>{}}),{code:'DEPLOY_CONSUMERS_ACTIVE'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
});
test('v2 publication rejects current identity replacement before pointer intent',async t=>{
  const f=await v2Fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation="v2-current-race";');const candidate=await f.prepare();
  const phase=async()=>{};phase.observe=value=>{
    if(value.phase!=='publication_acquired')return;
    const current=path.join(f.root,'.jhw-runtime/current');const target=fs.readlinkSync(current);fs.unlinkSync(current);fs.symlinkSync(target,current);
  };
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:phase}),{code:'DEPLOY_CURRENT_CHANGED'});
  const journals=fs.readdirSync(path.join(f.root,'.jhw-runtime/v2/journals')).filter(name=>name.startsWith('d-'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime/v2/journals',journals[0],'state.json'),'utf8')).status,'pending');
});
test('v2 publication keeps probes and log fsync outside exclusive interval',async t=>{
  const f=await v2Fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation="v2-timing";');const candidate=await f.prepare();
  const events=[];const phase=async()=>{};phase.observe=value=>{
    const event={...value,observedNs:String(process.hrtime.bigint())};
    if(value.phase==='root_index_held'){
      const safety=new URL('./runtime-safety.mjs',import.meta.url).href;
      const source=`import {acquireLease} from ${JSON.stringify(safety)};try{acquireLease(process.argv[1]);console.log('acquired')}catch(error){console.log(error.code)}`;
      const result=spawnSync(process.execPath,['--input-type=module','-e',source,path.join(f.root,'.jhw-runtime/v2/session-index.lock')],{encoding:'utf8'});
      assert.equal(result.status,0,result.stderr);event.contender=result.stdout.trim();
    }
    events.push(event);
  };
  await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:phase});
  for(const name of ['candidate_probe_start','candidate_probe_complete','log_fsync_start','log_fsync_complete'])
    assert.equal(events.find(row=>row.phase===name)?.exclusive,false,name);
  for(const name of ['publication_acquired','pointer_intent','pointer_renamed'])assert.equal(events.find(row=>row.phase===name)?.exclusive,true,name);
  assert.equal(events.find(row=>row.phase==='publication_released')?.exclusive,false);
  assert.equal(events.find(row=>row.phase==='root_index_held')?.contender,'DEPLOY_LOCK_CONTENDED');
  assert.ok(BigInt(events.find(row=>row.phase==='pointer_renamed').elapsedNs)<1_000_000_000n);
  const acquired=BigInt(events.find(row=>row.phase==='publication_acquired').observedNs);
  const released=BigInt(events.find(row=>row.phase==='publication_released').observedNs);
  assert.ok(released-acquired<1_000_000_000n);
  console.log(JSON.stringify({timing:events}));
});
test('v2 publication aborts over-budget caller recheck before pointer rename',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-budget";');const candidate=await f.prepare();
  const phase=async()=>{};phase.observe=value=>{if(value.phase==='publication_acquired'){const until=Date.now()+1050;while(Date.now()<until){}}};
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:phase}),{code:'DEPLOY_SOURCE_CHANGED',reason:'publication_time_limit'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
});
function slowPublication(milliseconds) {
  const phase=async()=>{};phase.observe=value=>{
    if(value.phase==='publication_acquired'){const until=Date.now()+milliseconds;while(Date.now()<until){}}
  };
  return phase;
}
test('stopped v2 activation completes when publication takes longer than one second',async t=>{
  const f=await v2Fixture(t);
  write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="slow-activation";');const candidate=await f.prepare();
  const activated=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate',candidate.releaseId],phaseRunner:slowPublication(1050)});
  assert.equal(activated.code,'DEPLOY_ACTIVATED');
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,candidate.releaseId);
});
for(const [kind,file] of [['incompatible','mcp-server/src/control/worktree.ts'],['compatible','mcp-server/src/index.ts']])
  test(`v2 rollback without sessions completes when publication takes longer than one second: ${kind}`,async t=>{
    const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
    write(f.root,file,`export const generation="slow-rollback-${kind}";`);const candidate=await f.prepare();
    await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
      argv:['--activate',candidate.releaseId],phaseRunner:async()=>{}});
    const rolled=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
      argv:['--rollback'],phaseRunner:slowPublication(1050)});
    assert.equal(rolled.code,'DEPLOY_ROLLED_BACK');
    assert.equal(readActivation({repositoryRoot:f.root}).releaseId,before.releaseId);
  });
test('v2 rollback that keeps a live session stays within the one-second publication budget',async t=>{
  const f=await v2Fixture(t);
  write(f.root,'mcp-server/src/index.ts','export const generation="live-rollback";');const candidate=await f.prepare();
  await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate-compatible',candidate.releaseId],phaseRunner:async()=>{}});
  const client=startClient(t,f);await client.ready();snapshotConsumer(f,client.child.pid);
  const selected=readActivation({repositoryRoot:f.root});
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--rollback'],phaseRunner:slowPublication(1050)}),{code:'DEPLOY_SOURCE_CHANGED',reason:'publication_time_limit'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),selected);
});
test('stopped v2 activation still rejects publication longer than five seconds',async t=>{
  const f=await v2Fixture(t);const before=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="over-budget";');const candidate=await f.prepare();
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,
    argv:['--activate',candidate.releaseId],phaseRunner:slowPublication(5050)}),{code:'DEPLOY_SOURCE_CHANGED',reason:'publication_time_limit'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),before);
});
test('v2 rollback reconstructs a reclaimed predecessor generation from catalog source',async t=>{
  const f=await v2Fixture(t);fs.appendFileSync(path.join(f.root,'scripts/runtime-entry.mjs'),'\n// v2-reconstruct-b\n');write(f.root,'mcp-server/src/index.ts','export const generation="v2-reconstruct-b";');const candidate=await f.prepare();
  await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate-compatible',candidate.releaseId],phaseRunner:async()=>{}});
  fs.appendFileSync(path.join(f.root,'scripts/runtime-entry.mjs'),'// v2-reconstruct-c\n');write(f.root,'mcp-server/src/index.ts','export const generation="v2-reconstruct-c";');const latest=await f.prepare();
  await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate-compatible',latest.releaseId],phaseRunner:async()=>{}});
  const journalsRoot=path.join(f.root,'.jhw-runtime/v2/journals'),historicalJournal=fs.readdirSync(journalsRoot).find(name=>{const state=JSON.parse(fs.readFileSync(path.join(journalsRoot,name,'state.json')));return state.kind==='pair'&&state.destination.releaseId===candidate.releaseId;});const historicalReceipt=path.join(journalsRoot,historicalJournal,'retention.json'),receipt=JSON.parse(fs.readFileSync(historicalReceipt));receipt.completedAt=new Date(Date.now()-40*24*60*60*1000).toISOString();write(path.dirname(historicalReceipt),'retention.json',JSON.stringify(receipt)+'\n',0o600);addPruneRecent(f.root,33,true);
  const reclaimed=path.join(f.root,'.jhw-runtime/v2/bootstraps',f.pairA.bootstrapId),old=new Date(Date.now()-40*24*60*60*1000);fs.utimesSync(reclaimed,old,old);
  const plan=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--prune']});assert.equal(plan.candidates.bootstrapGenerations.includes(f.pairA.bootstrapId),true,JSON.stringify(plan));assert.equal(plan.candidates.journals.includes(historicalJournal),true);
  const pruned=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--prune','--apply']});assert.equal(pruned.removed.bootstrapGenerations,1);assert.equal(pruned.removed.journals,2);assert.equal(fs.existsSync(reclaimed),false);assert.equal(fs.existsSync(path.join(journalsRoot,historicalJournal)),false);
  const toB=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--rollback'],phaseRunner:async()=>{}});assert.equal(toB.releaseId,candidate.releaseId);
  const rolled=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--rollback'],phaseRunner:async()=>{}});
  assert.equal(rolled.releaseId,f.pairA.releaseId);assert.equal(fs.existsSync(reclaimed),true);
  const a=startClient(t,f);await a.ready();const sample=await a.request('sample');assert.equal(sample.control,f.pairA.releaseId);
  assert.deepEqual(pairForToken(f,sample.token),f.pairA);
});
test('noncompatible v2 rollback uses admission EX after consumers stop',async t=>{
  const f=await v2Fixture(t);f.configureMcp({tools:[{name:'fixture',inputSchema:{type:'object',required:['changed']}}]});
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-stopped-b";');const candidate=await f.prepare();
  const prior=readActivation({repositoryRoot:f.root});const deploy=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  let pairB;try{pairB=ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:candidate.releaseId,deployLease:deploy});}finally{deploy.close();}
  seedV2Current(f,pairB,prior);
  let contender;const phase=async()=>{};phase.observe=value=>{
    if(value.phase!=='publication_acquired')return;
    const safety=new URL('./runtime-safety.mjs',import.meta.url).href;
    const source=`import {acquireLease} from ${JSON.stringify(safety)};try{acquireLease(process.argv[1],{shared:true});console.log('acquired')}catch(error){console.log(error.code)}`;
    contender=spawnSync(process.execPath,['--input-type=module','-e',source,path.join(f.root,'.jhw-runtime/admission.lock')],{encoding:'utf8'}).stdout.trim();
  };
  const rolled=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--rollback'],phaseRunner:phase});
  assert.equal(rolled.releaseId,f.pairA.releaseId);assert.equal(contender,'DEPLOY_LOCK_CONTENDED');
});
// Runs one deployment command in its own process and ends that process when the command reaches the phase.
function interruptDeployment(options,phase) {
  const moduleUrl=new URL('./runtime-deploy.mjs',import.meta.url).href;
  const childSource=`import {runDeployment} from ${JSON.stringify(moduleUrl)};const phase=async()=>{};phase.observe=value=>{if(value.phase===process.argv[1])process.exit(37)};await runDeployment({...JSON.parse(process.argv[2]),phaseRunner:phase});`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',childSource,phase,JSON.stringify(options)],{encoding:'utf8',timeout:15000});
  assert.equal(result.status,37,result.stderr);
}
async function interruptedV2Pair(t,phase) {
  const f=await v2Fixture(t);write(f.root,'mcp-server/src/index.ts',`export const generation=${JSON.stringify(phase)};`);const candidate=await f.prepare();
  const options={repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate-compatible',candidate.releaseId]};
  interruptDeployment(options,phase);
  const journals=fs.readdirSync(path.join(f.root,'.jhw-runtime/v2/journals')).filter(name=>name.startsWith('d-'));
  assert.equal(journals.length,1);const journalDirectory=path.join(f.root,'.jhw-runtime/v2/journals',journals[0]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(journalDirectory,'state.json'),'utf8')).status,'pending');
  return {f,candidate,journalDirectory,options};
}
async function interruptedStoppedV2Activation(t,phase) {
  const f=await v2Fixture(t);const origin=readActivation({repositoryRoot:f.root});
  write(f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy='+JSON.stringify(phase)+';');
  const candidate=await f.prepare();
  const options={repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate',candidate.releaseId]};
  interruptDeployment(options,phase);
  const journals=fs.readdirSync(path.join(f.root,'.jhw-runtime/v2/journals')).filter(name=>name.startsWith('d-'));
  assert.equal(journals.length,1);
  const journalDirectory=path.join(f.root,'.jhw-runtime/v2/journals',journals[0]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(journalDirectory,'state.json'),'utf8')).status,'pending');
  return {f,candidate,journalDirectory,options,origin};
}
for(const phase of ['pointer_intent','pointer_renamed','published_checkpointed'])test(`stopped v2 activation recovers crash at ${phase}`,async t=>{
  const interrupted=await interruptedStoppedV2Activation(t,phase);
  const recovered=await runDeployment({...interrupted.options,phaseRunner:async()=>{}});
  assert.equal(recovered.recovery.outcome,phase==='pointer_intent'?'pointer_not_published':'pointer_published');
  assert.equal(recovered.previousReleaseId,interrupted.origin.releaseId);
  const selected=readActivation({repositoryRoot:interrupted.f.root});
  assert.equal(selected.releaseId,interrupted.candidate.releaseId);
  assert.equal(selected.predecessorActivationId,interrupted.origin.activationId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(interrupted.journalDirectory,'state.json'),'utf8')).status,'complete');
  const status=await runDeployment({...interrupted.options,argv:['--status']});
  assert.equal(status.recoveryPending,0);
  assert.equal(status.inventory.clear,true);
});
test('stopped v2 activation refuses recovery with a different candidate and preserves the pending transition',async t=>{
  const interrupted=await interruptedStoppedV2Activation(t,'pointer_intent');
  write(interrupted.f.root,'mcp-server/src/control/worktree.ts','export const cleanupPolicy="different-candidate";');
  const other=await interrupted.f.prepare();
  await assert.rejects(runDeployment({...interrupted.options,argv:['--activate',other.releaseId],phaseRunner:async()=>{}}),
    {code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_journal_target_mismatch'});
  assert.deepEqual(readActivation({repositoryRoot:interrupted.f.root}),interrupted.origin);
  assert.equal(JSON.parse(fs.readFileSync(path.join(interrupted.journalDirectory,'state.json'),'utf8')).status,'pending');
  const status=await runDeployment({...interrupted.options,argv:['--status']});
  assert.equal(status.releaseId,interrupted.origin.releaseId);
  assert.equal(status.recoveryPending,1);
});
const journalState=directory=>JSON.parse(fs.readFileSync(path.join(directory,'state.json'),'utf8'));
for(const phase of ['pointer_intent','pointer_renamed','published_checkpointed'])test(`v2 pair journal recovers crash at ${phase}`,async t=>{
  const interrupted=await interruptedV2Pair(t,phase);
  const recovered=await runDeployment({...interrupted.options,phaseRunner:async()=>{}});
  assert.equal(recovered.recovery.outcome,phase==='pointer_intent'?'pointer_not_published':'pointer_published');
  assert.equal(journalState(interrupted.journalDirectory).status,'complete');
  assert.equal((await runDeployment({...interrupted.options,argv:['--status']})).recoveryPending,0);
});
test('v2 rollback recovers an activation that crashed at published_checkpointed and returns to its origin',async t=>{
  const {f,candidate,journalDirectory,options}=await interruptedV2Pair(t,'published_checkpointed');
  const crashed=await runDeployment({...options,argv:['--status']});
  assert.equal(crashed.releaseId,candidate.releaseId);assert.equal(crashed.recoveryPending,1);
  const rolled=await runDeployment({...options,argv:['--rollback'],phaseRunner:async()=>{}});
  assert.equal(rolled.code,'DEPLOY_ROLLED_BACK');assert.equal(rolled.recovery.outcome,'pointer_published');
  assert.equal(rolled.previousReleaseId,candidate.releaseId);assert.equal(rolled.releaseId,f.pairA.releaseId);
  assert.equal(journalState(journalDirectory).outcome,'pointer_published');
  const status=await runDeployment({...options,argv:['--status']});
  assert.equal(status.releaseId,f.pairA.releaseId);assert.equal(status.recoveryPending,0);
});
// The interrupted rollback is already published. --status shows its release, --activate refuses its record, and the next
// --activate-compatible or --rollback finishes the record first, so that --rollback goes back one more release.
for(const [label,source,activate,next,selected] of [
  ['compatible','mcp-server/src/index.ts','--activate-compatible','--activate-compatible',2],
  ['stopped','mcp-server/src/control/worktree.ts','--activate','--rollback',0]])
test(`${label} v2 rollback that crashed at published_checkpointed is finished by the next ${next}`,async t=>{
  const f=await v2Fixture(t);const options={repositoryRoot:f.root,home:f.home,procRoot:f.procRoot};const releases=[f.pairA.releaseId];
  for(const generation of ['b','c']){
    write(f.root,source,`export const generation=${JSON.stringify(generation)};`);const {releaseId}=await f.prepare();releases.push(releaseId);
    await runDeployment({...options,argv:[activate,releaseId],phaseRunner:async()=>{}});
  }
  const journals=path.join(f.root,'.jhw-runtime/v2/journals');const known=new Set(fs.readdirSync(journals));
  interruptDeployment({...options,argv:['--rollback']},'published_checkpointed');
  const added=fs.readdirSync(journals).filter(name=>!known.has(name));assert.equal(added.length,1);
  const interrupted=path.join(journals,added[0]);assert.equal(journalState(interrupted).operation,'rollback');
  const crashed=await runDeployment({...options,argv:['--status']});
  assert.equal(crashed.releaseId,releases[1]);assert.equal(crashed.recoveryPending,1);
  await assert.rejects(runDeployment({...options,argv:['--activate',releases[1]],phaseRunner:async()=>{}}),
    {code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_journal_target_mismatch'});
  assert.equal(journalState(interrupted).status,'pending');
  const finished=await runDeployment({...options,argv:next==='--rollback'?[next]:[next,releases[selected]],phaseRunner:async()=>{}});
  assert.equal(finished.recovery.outcome,'pointer_published');assert.equal(journalState(interrupted).outcome,'pointer_published');
  assert.equal(finished.previousReleaseId,releases[1]);assert.equal(finished.releaseId,releases[selected]);
  assert.equal((await runDeployment({...options,argv:['--status']})).recoveryPending,0);
});
test('published journal rejects a pointer whose only change is its ctime',async t=>{
  const {f,journalDirectory}=await interruptedV2Pair(t,'published_checkpointed');
  const current=path.join(f.root,'.jhw-runtime/current');const reconcile=()=>reconcilePairJournal({repositoryRoot:f.root,journalDirectory});
  fs.renameSync(current,current+'.moved');spawnSync('/bin/sleep',['0.02']);fs.renameSync(current+'.moved',current);
  const state=journalState(journalDirectory);const {ctimeNs}=readActivation({repositoryRoot:f.root}).observation;
  assert.notEqual(state.destination.observation.ctimeNs,ctimeNs);
  assert.throws(reconcile,{code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_journal_identity_changed'});
  assert.deepEqual(journalState(journalDirectory),state);
  // With the new ctime in the record the same journal is accepted, so nothing else caused the refusal.
  state.destination.observation.ctimeNs=ctimeNs;write(journalDirectory,'state.json',JSON.stringify(state)+'\n',0o600);
  assert.equal(reconcile().outcome,'pointer_published');
});
test('published journal rejects a current pointer that is not the witnessed link',async t=>{
  const {f,journalDirectory}=await interruptedV2Pair(t,'published_checkpointed');
  const current=path.join(f.root,'.jhw-runtime/current');const target=fs.readlinkSync(current);fs.unlinkSync(current);fs.symlinkSync(target,current);
  const state=journalState(journalDirectory);state.destination=readActivation({repositoryRoot:f.root});
  write(journalDirectory,'state.json',JSON.stringify(state)+'\n',0o600);
  assert.throws(()=>reconcilePairJournal({repositoryRoot:f.root,journalDirectory}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_pointer_changed'});
  assert.equal(journalState(journalDirectory).status,'pending');
});
test('pointer intent rejects replacement of the witness symlink alone',async t=>{
  const interrupted=await interruptedV2Pair(t,'pointer_intent');
  const pointer=path.join(interrupted.journalDirectory,'pointer-witness/current');const target=fs.readlinkSync(pointer);
  const before=fs.lstatSync(pointer,{bigint:true});fs.unlinkSync(pointer);fs.symlinkSync(target,pointer);
  assert.notEqual(fs.lstatSync(pointer,{bigint:true}).ino,before.ino);
  assert.throws(()=>reconcilePairJournal({repositoryRoot:interrupted.f.root,journalDirectory:interrupted.journalDirectory}),{code:'DEPLOY_RECOVERY_REQUIRED'});
});
for(const mutation of ['same bytes rewrite','content change','directory replacement'])test(`pointer intent keeps changed origin evidence pending: ${mutation}`,async t=>{
  const interrupted=await interruptedV2Pair(t,'pointer_intent');
  const state=JSON.parse(fs.readFileSync(path.join(interrupted.journalDirectory,'state.json'),'utf8'));
  const activation=path.join(interrupted.f.root,'.jhw-runtime/v2/activations',state.origin.activationId);const manifest=path.join(activation,'manifest.json');
  if(mutation==='same bytes rewrite'){const bytes=fs.readFileSync(manifest);spawnSync('/bin/sleep',['0.02']);fs.writeFileSync(manifest,bytes);}
  else if(mutation==='content change'){const value=JSON.parse(fs.readFileSync(manifest,'utf8'));value.createdAt=new Date(Date.parse(value.createdAt)+1000).toISOString();fs.writeFileSync(manifest,JSON.stringify(value)+'\n');}
  else {const moved=activation+'.moved';fs.renameSync(activation,moved);fs.cpSync(moved,activation,{recursive:true,dereference:false,preserveTimestamps:true});fs.chmodSync(activation,0o700);fs.chmodSync(manifest,0o600);}
  assert.throws(()=>reconcilePairJournal({repositoryRoot:interrupted.f.root,journalDirectory:interrupted.journalDirectory}),{code:'DEPLOY_RECOVERY_REQUIRED'});
  assert.equal(JSON.parse(fs.readFileSync(path.join(interrupted.journalDirectory,'state.json'),'utf8')).status,'pending');
});
test('rollback rejects a missing predecessor activation before reconstruction',async t=>{
  const f=await v2Fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation="v2-missing-predecessor";');const candidate=await f.prepare();
  const prior=readActivation({repositoryRoot:f.root});const deploy=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));let pair;
  try{pair=ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:candidate.releaseId,deployLease:deploy});}finally{deploy.close();}
  const current=seedV2Current(f,pair,prior);fs.renameSync(path.join(f.root,'.jhw-runtime/v2/activations',current.predecessorActivationId),path.join(f.root,'.jhw-runtime/v2/activations','.missing-predecessor'));
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--rollback'],phaseRunner:async()=>{}}),{code:'DEPLOY_PREDECESSOR_INVALID'});
});
test('v2 publication rejects a live cross-process v1 session root',async t=>{
  const f=await v2Fixture(t);const storeUrl=new URL('./runtime-store.mjs',import.meta.url).href;
  const source=`import readline from 'node:readline';import {createSessionBinding} from ${JSON.stringify(storeUrl)};const binding=createSessionBinding({repositoryRoot:process.argv[1],releaseId:process.argv[2]});console.log('ready');readline.createInterface({input:process.stdin}).once('line',()=>{binding.close();process.exit(0)});`;
  const child=spawn(process.execPath,['--input-type=module','-e',source,f.root,f.pairA.releaseId],{stdio:['pipe','pipe','pipe']});let output='';let error='';child.stdout.on('data',chunk=>{output+=chunk});child.stderr.on('data',chunk=>{error+=chunk});
  await until(()=>output.includes('ready')||child.exitCode!==null,'v1 session ready');assert.equal(child.exitCode,null,error);let closed=false;
  t.after(async()=>{if(!closed&&child.exitCode===null)child.stdin.write('exit\n');if(!closed){await once(child,'close').catch(()=>{});closed=true;}});
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-v1-reject";');const candidate=await f.prepare();
  await assert.rejects(runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate-compatible',candidate.releaseId],phaseRunner:async()=>{}}),{code:'DEPLOY_COMPATIBILITY_MISMATCH',reason:'v1_session'});
  child.stdin.write('exit\n');await once(child,'close');closed=true;assert.equal(child.exitCode,0,error);
});
test('publication requires a fresh root inventory after a root retires under EX', async t => {
  const f = await v2Fixture(t);
  const client = startClient(t, f);
  await client.ready();
  const repositoryRoot = f.root;
  const origin = readActivation({repositoryRoot});
  const root = inspectSessionBindingsV2({repositoryRoot}).find(row => row.kind === 'session' && row.live);
  assert.ok(root);
  write(repositoryRoot, 'mcp-server/src/index.ts', 'export const generation="v2-root-exit";');
  const candidate = await f.prepare();
  const options = {repositoryRoot, home: f.home, procRoot: f.procRoot, argv: ['--activate-compatible', candidate.releaseId]};
  const rootDirectory = path.join(repositoryRoot, '.jhw-runtime/v2/sessions', root.id);
  const phase = async () => {};
  phase.observe = ({phase: name}) => {
    if (name !== 'publication_acquired') return;
    client.child.stdin.write('exit\n');
    for (let attempt = 0; attempt < 500 && fs.existsSync(rootDirectory); attempt++) {
      spawnSync('/bin/sleep', ['0.01']);
    }
    assert.equal(fs.existsSync(rootDirectory), false);
  };
  await assert.rejects(runDeployment({...options, phaseRunner: phase}),
    {code: 'DEPLOY_CONSUMERS_ACTIVE', reason: 'root_membership_changed'});
  assert.deepEqual(readActivation({repositoryRoot}), origin);
  await client.done;
  const status = await runDeployment({...options, argv: ['--status']});
  assert.equal(status.recoveryPending, 0);
  const retried = await runDeployment({...options, phaseRunner: async () => {}});
  assert.equal(retried.releaseId, candidate.releaseId);
  assert.equal(retried.inventory.after.roots.length, 0);
});
test('v2 pointer intent rejects a foreign same-target current symlink',async t=>{
  const {f,options,journalDirectory}=await interruptedV2Pair(t,'pointer_renamed');
  const current=path.join(f.root,'.jhw-runtime/current');const target=fs.readlinkSync(current);fs.unlinkSync(current);fs.symlinkSync(target,current);
  await assert.rejects(runDeployment({...options,phaseRunner:async()=>{}}),{code:'DEPLOY_RECOVERY_REQUIRED'});
  assert.equal(JSON.parse(fs.readFileSync(path.join(journalDirectory,'state.json'),'utf8')).status,'pending');
});
for(const mutation of ['missing','replaced'])test(`v2 pointer intent rejects ${mutation} witness directory`,async t=>{
  const {f,options,journalDirectory}=await interruptedV2Pair(t,'pointer_renamed');const witness=path.join(journalDirectory,'pointer-witness');
  fs.unlinkSync(path.join(witness,'current'));fs.rmdirSync(witness);
  if(mutation==='replaced'){fs.mkdirSync(witness,{mode:0o700});fs.linkSync(path.join(f.root,'.jhw-runtime/current'),path.join(witness,'current'));}
  await assert.rejects(runDeployment({...options,phaseRunner:async()=>{}}),{code:'DEPLOY_RECOVERY_REQUIRED'});
  assert.equal(JSON.parse(fs.readFileSync(path.join(journalDirectory,'state.json'),'utf8')).status,'pending');
});
for(const phase of ['pointer_renamed','published_checkpointed'])test(`v2 pair journal rejects changed destination manifest evidence after a crash at ${phase}`,async t=>{
  const {f,journalDirectory}=await interruptedV2Pair(t,phase);
  const state=JSON.parse(fs.readFileSync(path.join(journalDirectory,'state.json'),'utf8'));
  const manifest=path.join(f.root,'.jhw-runtime/v2/activations',state.destination.activationId,'manifest.json');
  const bytes=fs.readFileSync(manifest);fs.writeFileSync(manifest,bytes); // ctime changes while canonical content stays identical.
  const {reconcilePairJournal}=await import('./runtime-deploy.mjs');
  assert.throws(()=>reconcilePairJournal({repositoryRoot:f.root,journalDirectory}),{code:'DEPLOY_RECOVERY_REQUIRED'});
  assert.equal(JSON.parse(fs.readFileSync(path.join(journalDirectory,'state.json'),'utf8')).status,'pending');
});
test('a session descendant that loses its pin is denied after promotion',async t=>{
  const f=await fixture(t);const a=startClient(t,f);await a.ready();snapshotConsumer(f,a.child.pid);
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');const second=await f.prepare();await compatible(f,second.releaseId);
  const result=await a.request('lost-pin');assert.equal(result.status,75);assert.match(result.stderr,/DEPLOY_SESSION_INVALID/);assert.equal(result.stdout,'');
});
test('failed candidate initialization preserves the default and clears only the rejected transaction',async t=>{
  const f=await fixture(t);f.breakCandidate();write(f.root,'mcp-server/src/index.ts','export const broken=true;');
  const candidate=await f.prepare();
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_VALIDATION_FAILED'});
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,f.first.releaseId);
  assert.equal((await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--status']})).recoveryPending,0);
});
for(const [label,name,value] of [
  ['shared state','mcp-server/src/control/schemas.ts','export const stateVersion=2;'],
  ['public config','mcp-server/src/config.ts','export const config=2;'],
  ['generation','mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n'],
  ['guard floor','mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":1,"guardFloor":2}\n'],
  ['new control file','mcp-server/src/control/new-implementation.ts','export const value=1;'],
  ['bootstrap','scripts/jhw-runtime-hook','#!/usr/bin/env node\n// changed\n'],
])test('compatible activation rejects changed '+label+' without moving the default',async t=>{
  const f=await fixture(t);write(f.root,name,value,name.startsWith('scripts/jhw-')?0o755:0o644);const candidate=await f.prepare();
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_COMPATIBILITY_MISMATCH'});
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,f.first.releaseId);
});
test('an unbound legacy consumer remains a blocker rather than being adopted',async t=>{
  const f=await fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation=2;');const candidate=await f.prepare();
  const p=path.join(f.procRoot,'100');fs.mkdirSync(p);
  write(p,'status','Uid:\t'+[process.getuid(),process.getuid(),process.getuid(),process.getuid()].join('\t')+'\n',0o600);
  write(p,'stat','100 (fixture) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n',0o600);
  write(p,'cmdline','codex\0',0o600);write(p,'environ','',0o600);
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_CONSUMERS_ACTIVE'});
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,f.first.releaseId);
});
test('a publication lock blocks selection before launching any target',async t=>{
  const f=await fixture(t);
  const lock=acquireLease(path.join(f.root,'.jhw-runtime/publication.lock'),{create:true});
  try {const r=run(f,['control']);assert.equal(r.status,75);assert.match(r.stderr,/DEPLOY_MAINTENANCE/);assert.equal(r.stdout,'');}
  finally {lock.close();}
});

test('an unbound managed invocation blocks a compatible update even without a classified proc entry',async t=>{
  const f=await fixture(t);
  const child=spawn(process.execPath,[f.entry,'control','--hold'],{stdio:['pipe','pipe','pipe']});
  let output='';let stderr='';child.stdout.on('data',part=>{output+=part;});child.stderr.on('data',part=>{stderr+=part;});
  const done=once(child,'close');t.after(async()=>{child.stdin.end();await done;});
  await until(()=>output.includes('\n')||child.exitCode!==null,'unbound control ready');
  assert.equal(child.exitCode,null,stderr);
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');const candidate=await f.prepare();
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_CONSUMERS_ACTIVE'});
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,f.first.releaseId);
});
// Leaves a v2 unbound invocation record whose owner was SIGKILLed, as a signal-ended MCP server does.
function deadUnboundInvocation(f,pair) {
  const source=`import fs from 'node:fs';import {acquireLease} from ${JSON.stringify(new URL('./runtime-safety.mjs',import.meta.url).href)};import {bindEntryPair} from ${JSON.stringify(new URL('./runtime-store.mjs',import.meta.url).href)};const [repositoryRoot,pairText]=process.argv.slice(1);const admission=acquireLease(repositoryRoot+'/.jhw-runtime/admission.lock',{shared:true});const binding=bindEntryPair({repositoryRoot,kind:'invocation',selectedPair:JSON.parse(pairText),admissionLease:admission});fs.writeSync(1,binding.id+'\\n');process.kill(process.pid,'SIGKILL');`;
  const r=spawnSync(process.execPath,['--input-type=module','-e',source,f.root,JSON.stringify(pair)],{encoding:'utf8',timeout:10000});
  assert.equal(r.signal,'SIGKILL',r.stderr);const id=r.stdout.trim();assert.match(id,/^i-[a-f0-9]{32}$/);
  const manifest=path.join(f.root,'.jhw-runtime/v2/invocations',pair.bootstrapId,id,'manifest.json');
  assert.equal(JSON.parse(fs.readFileSync(manifest,'utf8')).parentBinding,null);return manifest;
}
// Break caught: a dead unbound invocation record (lease no longer held) refused compatible activation as unbound_invocation (#280).
test('a dead unbound v2 invocation record does not block a compatible update',async t=>{
  const f=await v2Fixture(t);assertNoBindingRecords(f.root);const manifest=deadUnboundInvocation(f,f.pairA);
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-dead-unbound";');const candidate=await f.prepare();
  assert.equal((await compatible(f,candidate.releaseId)).code,'DEPLOY_COMPATIBLE_ACTIVATED');
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,candidate.releaseId);
  assert.equal(fs.existsSync(manifest),true,'the dead record must still be present while the gate passes');
  assert.deepEqual(inspectSessionBindingsV2({repositoryRoot:f.root}).filter(row=>row.kind==='invocation'),[]);
  // The cleanup helper shared with the v2 integration suite still sees the record the exported view omits.
  const id=path.basename(path.dirname(manifest));
  assert.throws(()=>assertNoBindingRecords(f.root),error=>error.code==='ERR_ASSERTION'&&error.message.includes(id));
});
// #322: a call started without a session wrapper keeps its own release, so a session-preserving update can pass it.
function fakeProcess(f,pid,argv,{unreadable=false,cwd=f.root}={}) {
  const p=path.join(f.procRoot,String(pid));fs.mkdirSync(p);if(unreadable)return;
  const uid=process.getuid();write(p,'status','Uid:\t'+[uid,uid,uid,uid].join('\t')+'\n',0o600);
  write(p,'stat',`${pid} (fixture) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n`,0o600);
  write(p,'cmdline',argv.map(value=>value+'\0').join(''),0o600);write(p,'environ','',0o600);if(cwd!==null)fs.symlinkSync(cwd,path.join(p,'cwd'));
}
async function plainCall(t,f) {
  const child=spawn(process.execPath,[f.entry,'control','--hold'],{stdio:['pipe','pipe','pipe']});
  let output='';let stderr='';child.stdout.on('data',part=>{output+=part;});child.stderr.on('data',part=>{stderr+=part;});
  const done=once(child,'close');t.after(async()=>{child.stdin.end();await done;});
  await until(()=>output.includes('\n')||child.exitCode!==null,'plain call ready');
  assert.equal(child.exitCode,null,stderr);
  const row=inspectSessionBindingsV2({repositoryRoot:f.root}).find(item=>item.kind==='invocation'&&item.live&&item.parentBinding===null);
  assert.ok(row,'the plain call must hold an unbound invocation record');
  return {child,row,release:JSON.parse(output).release};
}
const nextCallRelease=f=>{const result=run(f,['control']);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout).release;};
const outcome=async operation=>{try{return (await operation()).code;}catch(error){return `${error.code}/${error.reason??'-'}`;}};
for(const [label,setup] of [
  ['alone',()=>{}],
  ['beside client processes',f=>{fakeProcess(f,100,['claude']);fakeProcess(f,101,['codex','app-server','proxy']);}],
  ['beside an unreadable process',f=>fakeProcess(f,102,[],{unreadable:true})],
])test('a plain v2 call '+label+' keeps its release across a compatible update',async t=>{
  const f=await v2Fixture(t);const call=await plainCall(t,f);assert.equal(call.release,f.pairA.releaseId);setup(f);
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-plain-call";');const candidate=await f.prepare();
  assert.equal(await outcome(()=>compatible(f,candidate.releaseId)),'DEPLOY_COMPATIBLE_ACTIVATED');
  assert.equal(call.child.exitCode,null);
  const row=inspectSessionBindingsV2({repositoryRoot:f.root}).find(item=>item.id===call.row.id);
  assert.equal(row?.live,true);assert.equal(row.releaseId,f.pairA.releaseId);
  assert.equal(nextCallRelease(f),candidate.releaseId);
});
test('a plain v2 call on a release the candidate cannot replace blocks a compatible update',async t=>{
  const f=await v2Fixture(t);const call=await plainCall(t,f);
  write(f.root,'mcp-server/src/control/schemas.ts','export const stateVersion=2;');const other=await f.prepare();
  const deploy=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));let pairB;
  try{pairB=ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:other.releaseId,deployLease:deploy});}finally{deploy.close();}
  seedV2Current(f,pairB,readActivation({repositoryRoot:f.root}));
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-after-schema";');const candidate=await f.prepare();
  assert.equal(await outcome(()=>compatible(f,candidate.releaseId)),'DEPLOY_CONSUMERS_ACTIVE/unbound_incompatible');
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,other.releaseId);assert.equal(call.child.exitCode,null);
});
test('an incompatible plain v2 call missing from the first list still blocks a compatible update',async t=>{
  const f=await v2Fixture(t);const call=await plainCall(t,f);
  write(f.root,'mcp-server/src/control/schemas.ts','export const stateVersion=2;');const other=await f.prepare();
  const deploy=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));let pairB;
  try{pairB=ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:other.releaseId,deployLease:deploy});}finally{deploy.close();}
  seedV2Current(f,pairB,readActivation({repositoryRoot:f.root}));
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-late-call";');const candidate=await f.prepare();
  const record=path.join(f.root,'.jhw-runtime/v2/invocations',f.pairA.bootstrapId,call.row.id);const aside=path.join(f.root,'home/late-call');fs.renameSync(record,aside);
  let returned=false;const phase=async()=>{};phase.observe=value=>{if(value.phase==='candidate_probe_complete'&&!returned){fs.renameSync(aside,record);returned=true;}};
  assert.equal(await outcome(()=>runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate-compatible',candidate.releaseId],phaseRunner:phase})),'DEPLOY_CONSUMERS_ACTIVE/unbound_incompatible');
  assert.equal(returned,true);assert.equal(readActivation({repositoryRoot:f.root}).releaseId,other.releaseId);assert.equal(call.child.exitCode,null);
});
for(const [label,file,value] of [
  ['shared state','mcp-server/src/control/schemas.ts','export const stateVersion=3;'],
  ['host wiring','scripts/install-wiring.sh','#!/bin/sh\n# changed wiring\n'],
])test('a plain v2 call blocks an update that changes '+label,async t=>{
  const f=await v2Fixture(t);const call=await plainCall(t,f);
  write(f.root,file,value,file.endsWith('.sh')?0o755:0o644);const candidate=await f.prepare();
  assert.equal(await outcome(()=>compatible(f,candidate.releaseId)),'DEPLOY_CONSUMERS_ACTIVE/stopped_rollback_required');
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,f.pairA.releaseId);assert.equal(call.child.exitCode,null);
});
test('a release that changes only the installer keeps plain calls through update and rollback',async t=>{
  const f=await v2Fixture(t);const call=await plainCall(t,f);
  write(f.root,'scripts/runtime-deploy.mjs','// changed installer\n');const candidate=await f.prepare();
  const digest=releaseId=>releaseCompatibility({repositoryRoot:f.root,releaseId});
  assert.notEqual(digest(candidate.releaseId),digest(f.pairA.releaseId),'the stored fingerprint must keep covering the installer');
  const status=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--status',candidate.releaseId]});
  assert.equal(status.candidate.activationMode,'compatible');
  assert.equal(await outcome(()=>compatible(f,candidate.releaseId)),'DEPLOY_COMPATIBLE_ACTIVATED');
  const activated=readActivation({repositoryRoot:f.root});
  assert.equal(activated.releaseId,candidate.releaseId);assert.equal(activated.compatibilityDigest,digest(candidate.releaseId));
  assert.equal(nextCallRelease(f),candidate.releaseId);
  assert.equal(await outcome(()=>runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--rollback'],phaseRunner:async()=>{}})),'DEPLOY_ROLLED_BACK');
  assert.equal(nextCallRelease(f),f.pairA.releaseId);assert.equal(call.child.exitCode,null);
});
test('candidate status still asks for a stopped update when host wiring changes',async t=>{
  const f=await v2Fixture(t);write(f.root,'scripts/install-wiring.sh','#!/bin/sh\n# changed wiring\n',0o755);const candidate=await f.prepare();
  assert.equal(await outcome(()=>compatible(f,candidate.releaseId)),'DEPLOY_COMPATIBILITY_MISMATCH/incompatible_candidate');
});
for(const [label,argv,expected,cwd=f=>f.root] of [
  ['a legacy server',f=>['node',path.join(f.root,'mcp-server/dist/index.js')],'DEPLOY_CONSUMERS_ACTIVE/direct_server'],
  ['a legacy server behind an unknown interpreter option',f=>['node','--trace-exit',path.join(f.root,'mcp-server/dist/index.js')],'DEPLOY_INVENTORY_UNCERTAIN/-'],
  ['a legacy server named by a relative path behind an unknown option',()=>['node','--trace-exit','mcp-server/dist/index.js'],'DEPLOY_INVENTORY_UNCERTAIN/-'],
  ['a legacy server named from its own directory behind an unknown option',()=>['node','--trace-exit','dist/index.js'],'DEPLOY_INVENTORY_UNCERTAIN/-',f=>path.join(f.root,'mcp-server')],
  ['a legacy server behind an unknown option in an unreadable directory',()=>['node','--trace-exit','dist/index.js'],'DEPLOY_INVENTORY_UNCERTAIN/-',()=>null],
  ['a legacy server whose own directory was removed',()=>['node','dist/index.js'],'DEPLOY_INVENTORY_UNCERTAIN/-',f=>path.join(f.root,'mcp-server')+' (deleted)'],
  ['a legacy server behind an unknown option in a removed directory',()=>['node','--trace-exit','index.js'],'DEPLOY_INVENTORY_UNCERTAIN/-',f=>path.join(f.root,'mcp-server/dist')+' (deleted)'],
  ['a legacy server in a directory outside the visible root',()=>['node','dist/index.js'],'DEPLOY_INVENTORY_UNCERTAIN/-',()=>'(unreachable)/repo/mcp-server'],
  ['an unrelated process behind an unknown option in a removed directory',()=>['node','--trace-exit','server.js'],'DEPLOY_COMPATIBLE_ACTIVATED',()=>'/srv/other (deleted)'],
  ['a legacy hook link behind an unknown option',f=>{const link=path.join(f.home,'.local/bin/old-name');write(f.home,'.local/bin/placeholder','');fs.symlinkSync(path.join(f.root,'scripts/jhw-control-hook'),link);return ['node','--trace-exit',link];},'DEPLOY_INVENTORY_UNCERTAIN/-'],
  ['another program with the same relative path behind an unknown option',()=>['node','--trace-exit','mcp-server/dist/index.js'],'DEPLOY_COMPATIBLE_ACTIVATED',()=>'/srv/other'],
  ['a server started straight from a release',f=>['node',path.join(f.root,'.jhw-runtime/releases',f.pairA.releaseId,'mcp-server/dist/index.js')],'DEPLOY_CONSUMERS_ACTIVE/direct_server'],
  ['a server started straight from an activation',f=>['node',path.join(f.root,'.jhw-runtime/v2/activations',readActivation({repositoryRoot:f.root}).activationId,'mcp-server/dist/index.js')],'DEPLOY_CONSUMERS_ACTIVE/direct_server'],
  ['a server started straight from a release behind an unknown option',f=>['node','--trace-exit',path.join(f.root,'.jhw-runtime/releases',f.pairA.releaseId,'mcp-server/dist/index.js')],'DEPLOY_INVENTORY_UNCERTAIN/-'],
  ['a launcher link outside the bootstrap',f=>{const link=path.join(f.home,'.local/bin/jhw-control-hook');write(f.root,'scripts/old-hook','');fs.rmSync(link,{force:true});fs.symlinkSync(path.join(f.root,'scripts/old-hook'),link);return ['node',link];},'DEPLOY_CONSUMERS_ACTIVE/direct_server'],
  ['a call through the installed launcher link',f=>{const link=path.join(f.home,'.local/bin/jhw-control-hook');fs.rmSync(link,{force:true});fs.symlinkSync(path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-hook'),link);return ['node',link,'--adapter','claude','--event','PreToolUse'];},'DEPLOY_COMPATIBLE_ACTIVATED'],
  ['an unrelated process behind an unknown option',()=>['node','--trace-exit','/srv/other/server.js'],'DEPLOY_COMPATIBLE_ACTIVATED'],
  ['a hook of another checkout',(f,other)=>['bash',write(other,'home/.local/bin/jhw-control-hook',''),'--adapter','claude'],'DEPLOY_COMPATIBLE_ACTIVATED'],
  ['a server of another checkout',(f,other)=>['node',write(other,'.jhw-runtime/bootstrap/jhw-runtime-entry',''),'mcp'],'DEPLOY_COMPATIBLE_ACTIVATED'],
  ['a hook link that no longer resolves',()=>['bash','/srv/removed/jhw-control-hook'],'DEPLOY_CONSUMERS_ACTIVE/direct_server'],
])test('a compatible update beside '+label+': '+expected.split('/')[0],async t=>{
  const f=await v2Fixture(t);const other=fs.mkdtempSync(path.join(os.tmpdir(),'jhw-coexist-other-'));t.after(()=>fs.rmSync(other,{recursive:true,force:true}));
  fakeProcess(f,103,argv(f,other),{cwd:cwd(f)});
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-beside-process";');const candidate=await f.prepare();
  assert.equal(await outcome(()=>compatible(f,candidate.releaseId)),expected);
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,expected==='DEPLOY_COMPATIBLE_ACTIVATED'?candidate.releaseId:f.pairA.releaseId);
});
test('a compatible update waits for a call that is registering instead of failing',async t=>{
  const f=await v2Fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation="v2-wait";');const candidate=await f.prepare();
  let released=0;let acquired=0;let registering;const phase=async()=>{};
  phase.observe=value=>{
    // The last candidate probe is the final step before the installer takes the publication lock.
    if(value.phase==='candidate_probe_complete'&&!registering){registering=acquireLease(path.join(f.root,'.jhw-runtime/publication.lock'),{shared:true,create:true});
      setTimeout(()=>{released=performance.now();registering.close();},1500);}
    if(value.phase==='publication_acquired')acquired=performance.now();
  };
  assert.equal(await outcome(()=>runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate-compatible',candidate.releaseId],phaseRunner:phase})),'DEPLOY_COMPATIBLE_ACTIVATED');
  assert.ok(released>0&&acquired>=released,`acquired ${acquired} released ${released}`);
});
test('a new v2 call outlasts a publication that uses its whole one-second budget',async t=>{
  const f=await v2Fixture(t);const lock=acquireLease(path.join(f.root,'.jhw-runtime/publication.lock'),{create:true});
  let closed=false;try{
    const child=spawn(process.execPath,[f.entry,'control'],{stdio:['ignore','pipe','pipe']});let output='';let stderr='';
    child.stdout.on('data',part=>{output+=part;});child.stderr.on('data',part=>{stderr+=part;});const done=once(child,'close');
    await new Promise(resolve=>setTimeout(resolve,1300));assert.equal(child.exitCode,null,`the call gave up: ${stderr}`);
    lock.close();closed=true;const [code]=await done;assert.equal(code,0,stderr);assert.equal(JSON.parse(output).release,f.pairA.releaseId);
  }finally{if(!closed)lock.close();}
});
// #329: the limits from before #322, when a call waited half a second for a publication and for the call list.
const useHalfSecondWait=(f,name,constant)=>{
  const file='scripts/'+name;const parts=fs.readFileSync(path.join(f.root,file),'utf8').split(new RegExp(`(?<=\\b${constant} ?= ?)[\\d_]+n;`));
  assert.equal(parts.length,2,`${name} must set ${constant} once`);write(f.root,file,parts.join('500_000_000n;'));
};
for(const [label,adjust,status] of [
  ['outlasts a list held for longer than a second',undefined,0],
  ['with the former half-second limit is refused',f=>useHalfSecondWait(f,'runtime-store.mjs','BIND_INDEX_WAIT_NS'),75],
])test('a new v2 call that has to wait for the call list '+label,async t=>{
  const f=await v2Fixture(t,{adjust});assert.equal(nextCallRelease(f),f.pairA.releaseId);
  const lock=acquireLease(path.join(f.root,`.jhw-runtime/v2/invocation-index/${f.pairA.bootstrapId}.lock`),{create:true});
  let closed=false;try{
    const child=spawn(process.execPath,[f.entry,'control'],{stdio:['ignore','pipe','pipe']});let stderr='';
    child.stdout.resume();child.stderr.on('data',part=>{stderr+=part;});const done=once(child,'close');
    await new Promise(resolve=>setTimeout(resolve,1200));if(status===0)assert.equal(child.exitCode,null,`the call gave up: ${stderr}`);
    lock.close();closed=true;const [code]=await done;assert.equal(code,status,stderr);
    if(status!==0)assert.match(stderr,/DEPLOY_SESSION_INVALID/);
  }finally{if(!closed)lock.close();}
});
// Calls the hook events one after another, and all four at once whenever the installer reports that it holds the publication
// lock. More calls at once than that can use up the wait for the call list on two slow cores.
// A refused hook still exits 0, and a refused SessionEnd even prints what a successful one prints, so each call also
// reports whether its hook ran. It ends when the running file is gone, or after a minute if the test died.
const hookCaller=String.raw`
const {spawn}=require('node:child_process');const fs=require('node:fs');const path=require('node:path');
const [entry,directory]=process.argv.slice(1);const events=['PreToolUse','PostToolUse','UserPromptSubmit','SessionEnd'];
const at=name=>path.join(directory,name);const deadline=Date.now()+60000;const running=()=>Date.now()<deadline&&fs.existsSync(at('running'));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));const calls=[];const bursts=[];
const call=async event=>{
  const trace=at('ran-'+calls.length);const row={event,started:Date.now()};calls.push(row);let output='';
  const child=spawn(process.execPath,[entry,'hook','--adapter','codex','--event',event],{stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,LANG:'C',JHW_TEST_TRACE:trace}});
  for(const stream of [child.stdout,child.stderr])stream.on('data',part=>{output+=part;});child.stdin.on('error',()=>{});child.stdin.end('{}');
  row.code=await new Promise(resolve=>child.once('close',resolve));row.ended=Date.now();
  row.ran=fs.existsSync(trace);row.refusal=/(?:DEPLOY|GUARD)_[A-Z_]+/.exec(output)?.[0]??null;
};
(async()=>{
  const loop=(async()=>{for(let n=0;running();n++)await call(events[n%events.length]);})();
  while(running()){if(fs.existsSync(at('publication-'+bursts.length)))bursts.push(Promise.all(events.map(call)));await pause(5);}
  await Promise.all([loop,...bursts]);
  if(fs.existsSync(directory)){fs.writeFileSync(at('calls.tmp'),JSON.stringify(calls));fs.renameSync(at('calls.tmp'),at('calls.json'));}
})();`;
async function updateWhileHooksRun(t,adjust) {
  // An open session keeps the update and its rollback on the path that does not stop anything.
  const f=await v2Fixture(t,{adjust});const live=startClient(t,f);await live.ready();snapshotConsumer(f,live.child.pid);
  write(f.root,'mcp-server/src/index.ts','export const generation="v2-hooks";');const candidate=await f.prepare();
  const directory=path.join(f.root,'home/hooks');fs.mkdirSync(directory);const running=write(directory,'running','');
  // The installer briefly opens session records, and a call refuses to start below a process that holds one. Real hooks
  // are not children of the installer, so the shell exits and leaves the caller to init.
  assert.equal(spawnSync('sh',['-c','"$@" >/dev/null 2>&1 &','sh',process.execPath,'-e',hookCaller,f.entry,directory]).status,0);
  const windows=[];const phase=async()=>{};phase.observe=value=>{
    // Longer than the former limit plus the start of a call, and within the one-second publication budget.
    if(value.phase==='publication_acquired'){const acquired=Date.now();write(directory,'publication-'+windows.length,'');windows.push({acquired});while(Date.now()<acquired+750){}}
    if(value.phase==='publication_released')windows.at(-1).released=Date.now();
  };
  const outcomes=[];
  try{
    await until(()=>fs.existsSync(path.join(directory,'ran-3')),'first hook calls');
    for(const argv of [['--activate-compatible',candidate.releaseId],['--rollback']])
      outcomes.push(await outcome(()=>runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv,phaseRunner:phase})));
  }finally{fs.rmSync(running);await until(()=>fs.existsSync(path.join(directory,'calls.json')),'the hook caller to finish');}
  assert.deepEqual(outcomes,['DEPLOY_COMPATIBLE_ACTIVATED','DEPLOY_ROLLED_BACK']);assert.equal(windows.length,2);
  const calls=JSON.parse(fs.readFileSync(path.join(directory,'calls.json'),'utf8'));
  return {windows,calls,refused:calls.filter(call=>!call.ran||call.refusal!==null||call.code!==0)};
}
const hookEvents=['PostToolUse','PreToolUse','SessionEnd','UserPromptSubmit'];
test('hooks called throughout a compatible update and its rollback are never refused',async t=>{
  const {windows,calls,refused}=await updateWhileHooksRun(t);
  assert.deepEqual(refused,[]);
  // The empty list above proves nothing unless calls were waiting. These started more than half a second before the release.
  const waited=windows.map(({acquired,released})=>calls.filter(call=>call.started>=acquired&&released-call.started>500&&call.ended>released));
  for(const met of waited)assert.deepEqual([...new Set(met.map(call=>call.event))].sort(),hookEvents,JSON.stringify({windows,calls}));
  t.diagnostic(`${calls.length} hook calls, ${waited.map(met=>met.length).join(' and ')} of them started more than half a second before a publication ended and outlasted it`);
});
test('the former half-second limits refuse hooks during the same update',async t=>{
  const {calls,refused}=await updateWhileHooksRun(t,f=>{useHalfSecondWait(f,'runtime-entry.mjs','PUBLICATION_WAIT_NS');useHalfSecondWait(f,'runtime-store.mjs','BIND_INDEX_WAIT_NS');});
  assert.ok(refused.some(call=>call.refusal==='DEPLOY_MAINTENANCE'),JSON.stringify(calls));
  t.diagnostic(`${refused.length} of ${calls.length} hook calls refused`);
});
test('listing call records for a compatible update lets new calls register in between',async t=>{
  const f=await v2Fixture(t);
  // One owner makes every record and then dies: each separate registration would reclaim earlier completed records.
  const owner=spawnSync(process.execPath,['--input-type=module','-e',`import {acquireLease} from ${JSON.stringify(new URL('./runtime-safety.mjs',import.meta.url).href)};import {bindEntryPair} from ${JSON.stringify(new URL('./runtime-store.mjs',import.meta.url).href)};
    const [repositoryRoot,pair]=process.argv.slice(1);const admissionLease=acquireLease(repositoryRoot+'/.jhw-runtime/admission.lock',{shared:true});
    for(let index=0;index<48;index++)bindEntryPair({repositoryRoot,kind:'invocation',selectedPair:JSON.parse(pair),admissionLease});process.kill(process.pid,'SIGKILL');`,f.root,JSON.stringify(f.pairA)],{encoding:'utf8',timeout:30000});
  assert.equal(owner.signal,'SIGKILL',owner.stderr);
  assert.equal(fs.readdirSync(path.join(f.root,'.jhw-runtime/v2/invocations',f.pairA.bootstrapId)).length,48);
  const index=path.join(f.root,`.jhw-runtime/v2/invocation-index/${f.pairA.bootstrapId}.lock`);const log=path.join(f.root,'home/registrations');const stop=path.join(f.root,'home/stop');
  const source=`import fs from 'node:fs';import {acquireLease} from ${JSON.stringify(new URL('./runtime-safety.mjs',import.meta.url).href)};const [index,log,stop]=process.argv.slice(1);
    while(!fs.existsSync(stop)){try{acquireLease(index,{create:true}).close();fs.appendFileSync(log,Date.now()+'\\n');}catch(error){if(error.code!=='DEPLOY_LOCK_CONTENDED')throw error;}await new Promise(resolve=>setTimeout(resolve,5));}`;
  const child=spawn(process.execPath,['--input-type=module','-e',source,index,log,stop],{stdio:['ignore','ignore','pipe']});const done=once(child,'close');
  try{
    await until(()=>fs.existsSync(log),'registration loop ready');
    const during=yieldIndex=>{const started=Date.now();const rows=inspectSessionBindingsV2({repositoryRoot:f.root,yieldIndex});const ended=Date.now();
      assert.deepEqual(rows,[]);return fs.readFileSync(log,'utf8').trim().split('\n').map(Number).filter(time=>time>started&&time<ended).length;};
    // 48 records are read with five pauses; a listing that never pauses lets only a call at its very edge through.
    const registered=during(true);assert.ok(registered>=6,`${registered} calls registered while the list was read`);
  }finally{fs.writeFileSync(stop,'');await done;}
});
for(const [label,contract] of [
  ['removed tool',{tools:[]}],
  ['changed input schema',{tools:[{name:'fixture',inputSchema:{type:'object',required:['newArgument']}}]}],
  ['changed output schema',{tools:[{name:'fixture',inputSchema:{type:'object'},outputSchema:{type:'object'}}]}],
  ['changed capability',{capabilities:{tools:{listChanged:true}}}],
  ['changed protocol',{protocolVersion:'2099-01-01'}],
])test('compatible activation rejects '+label,async t=>{
  const f=await fixture(t);f.configureMcp(contract);
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');const candidate=await f.prepare();
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_COMPATIBILITY_MISMATCH'});
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,f.first.releaseId);
});
test('a partial tools list cannot pass the complete-contract check',async t=>{
  const f=await fixture(t);f.configureMcp({nextCursor:'remaining-page'});
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');const candidate=await f.prepare();
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_VALIDATION_FAILED'});
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,f.first.releaseId);
});
test('new tools can be added while existing contracts remain identical',async t=>{
  const f=await fixture(t);f.configureMcp({tools:[{name:'fixture',inputSchema:{type:'object'}},{name:'new-tool',inputSchema:{type:'object'}}]});
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');const candidate=await f.prepare();
  assert.equal((await compatible(f,candidate.releaseId)).code,'DEPLOY_COMPATIBLE_ACTIVATED');
});
test('a retry reconciles an actual process exit during prepublication verification',async t=>{
  const f=await fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation=2;');const candidate=await f.prepare();
  const moduleUrl=new URL('./runtime-deploy.mjs',import.meta.url).href;
  const source='import {runDeployment} from '+JSON.stringify(moduleUrl)+';await runDeployment({...JSON.parse(process.argv[1]),phaseRunner:async()=>process.exit(37)});';
  const result=spawnSync(process.execPath,['--input-type=module','-e',source,JSON.stringify({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate-compatible',candidate.releaseId]})],{encoding:'utf8',timeout:15000});
  assert.equal(result.status,37,result.stderr);
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,f.first.releaseId);
  const retried=await compatible(f,candidate.releaseId);
  assert.equal(retried.recovery.outcome,'interrupted_before_publish');
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,candidate.releaseId);
});
function interruptedJournal(f,candidate,{phase='candidate_validate',mutationStarted,destination,published=false,overrides={}}={}) {
  const previous=readActivation({repositoryRoot:f.root});
  const state={version:1,status:'pending',operation:'activate',compatible:true,candidateReleaseId:candidate.releaseId,
    compatibilityDigest:releaseCompatibility({repositoryRoot:f.root,releaseId:previous.releaseId}),phase,previous,variables:{},
    ...(mutationStarted===undefined?{}:{mutationStarted}),...(destination?{destination}:{})};
  if(phase==='pointer_intent') {
    const writer=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
    const publication=acquireLease(path.join(f.root,'.jhw-runtime/publication.lock'),{create:true});
    const stop=new DeploymentError('DEPLOY_FIXTURE_INTERRUPT');
    try {
      publishActivation({repositoryRoot:f.root,releaseId:candidate.releaseId,expectedCurrent:previous,onPointerIntent:value=>{
        state.destination=value;if(!published)throw stop;
      }});
    } catch(error) {if(error!==stop)throw error;}
    finally {publication.close();writer.close();}
  }
  Object.assign(state,overrides);
  const file=write(f.root,'.jhw-runtime/.deploy.'+'f'.repeat(32)+'/state.json',JSON.stringify(state)+'\n',0o600);
  fs.chmodSync(path.dirname(file),0o700);
  return {state,file};
}
for(const scenario of [
  {label:'candidate probe',phase:'candidate_validate'},
  {label:'mutation checkpoint',phase:'candidate_validate',mutationStarted:true},
  {label:'unpublished pointer intent',phase:'pointer_intent',mutationStarted:true},
  {label:'published pointer intent',phase:'pointer_intent',mutationStarted:true,published:true},
])test('reconciles an interrupted '+scenario.label+' without changing live session pins',async t=>{
  const f=await fixture(t);const a=startClient(t,f);await a.ready();snapshotConsumer(f,a.child.pid);
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');const candidate=await f.prepare();
  const journal=interruptedJournal(f,candidate,scenario);
  const result=await compatible(f,candidate.releaseId);
  assert.equal(result.recovery.outcome,scenario.published?'interrupted_after_publish':'interrupted_before_publish');
  assert.equal(JSON.parse(fs.readFileSync(journal.file,'utf8')).status,'complete');
  assertSample(await a.request('sample'),f.first.releaseId);
});
for(const [label,overrides] of [
  ['foreign maintenance',{compatible:false}],
  ['unknown phase',{phase:'unrecognized'}],
  ['changed contract digest',{compatibilityDigest:'0'.repeat(64)}],
  ['detached worker',{workerDetached:true}],
])test('recovery refuses '+label+' evidence',async t=>{
  const f=await fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation=2;');const candidate=await f.prepare();
  const journal=interruptedJournal(f,candidate,{overrides});
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_RECOVERY_REQUIRED'});
  assert.equal(JSON.parse(fs.readFileSync(journal.file,'utf8')).status,'pending');
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,f.first.releaseId);
});
test('recovery refuses a changed activation even when the release bytes are the same',async t=>{
  const f=await fixture(t);write(f.root,'mcp-server/src/index.ts','export const generation=2;');const candidate=await f.prepare();
  const journal=interruptedJournal(f,candidate);
  const writer=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  const publication=acquireLease(path.join(f.root,'.jhw-runtime/publication.lock'),{create:true});
  try {publishActivation({repositoryRoot:f.root,releaseId:f.first.releaseId,expectedCurrent:readActivation({repositoryRoot:f.root})});}
  finally {publication.close();writer.close();}
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_RECOVERY_REQUIRED'});
  assert.equal(JSON.parse(fs.readFileSync(journal.file,'utf8')).status,'pending');
});

for(const [label,override] of [
  ['boolean input schema',{inputSchema:true}],
  ['non-object schema type',{inputSchema:{type:'array'}}],
  ['non-object properties',{inputSchema:{type:'object',properties:'bad'}}],
  ['non-object property schema',{inputSchema:{type:'object',properties:{query:true}}}],
  ['non-string required name',{inputSchema:{type:'object',required:[42]}}],
  ['numeric title',{title:42}],
  ['null description',{description:null}],
  ['non-array icons',{icons:{src:'fixture.svg'}}],
  ['non-string icon source',{icons:[{src:42}]}],
  ['non-string icon size',{icons:[{src:'fixture.svg',sizes:[32]}]}],
  ['unknown icon theme',{icons:[{src:'fixture.svg',theme:'contrast'}]}],
  ['null output schema',{outputSchema:null}],
  ['non-boolean annotation',{annotations:{readOnlyHint:'yes'}}],
  ['null execution',{execution:null}],
  ['unknown task support',{execution:{taskSupport:'later'}}],
  ['non-object metadata',{_meta:[]}],
])test('MCP tool validation rejects '+label+' before publication',async t=>{
  const f=await fixture(t);
  const previous=readActivation({repositoryRoot:f.root});
  f.configureMcp({tools:[
    {name:'fixture',inputSchema:{type:'object'}},
    {name:'new-tool',inputSchema:{type:'object'},...override},
  ]});
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');
  const candidate=await f.prepare();
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_VALIDATION_FAILED'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),previous);
});
for(const [label,extension] of [
  ['execution mode',{execution:{taskSupport:'required'}}],
  ['metadata',{_meta:{'example.test/invocation':{requiresConsent:true}}}],
  ['unknown extension',{'x-invocation':{mode:'task'}}],
])test('MCP non-display contract rejects changed '+label+' before publication',async t=>{
  const f=await fixture(t);
  const previous=readActivation({repositoryRoot:f.root});
  f.configureMcp({tools:[{name:'fixture',inputSchema:{type:'object'},...extension}]});
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');
  const candidate=await f.prepare();
  await assert.rejects(compatible(f,candidate.releaseId),{code:'DEPLOY_COMPATIBILITY_MISMATCH'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}),previous);
});
// Annotations are hints about a tool. They change neither how it is called nor what it returns.
for(const [label,before,after] of [
  ['added',undefined,{readOnlyHint:true}],
  ['changed',{title:'Search',readOnlyHint:true},{title:'Find',readOnlyHint:false,destructiveHint:true}],
  ['removed',{readOnlyHint:true},undefined],
])test('v2 candidate with '+label+' annotations on an existing tool passes status and activation',async t=>{
  const f=await v2Fixture(t);
  const release=async(annotations,generation)=>{
    f.configureMcp({tools:[{name:'fixture',inputSchema:{type:'object'},...(annotations?{annotations}:{})}]});
    write(f.root,'mcp-server/src/index.ts','export const generation="'+generation+'";');
    return f.prepare();
  };
  if(before)await compatible(f,(await release(before,'annotations-before')).releaseId);
  const candidate=await release(after,'annotations-after');
  const status=await runDeployment({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--status',candidate.releaseId]});
  assert.deepEqual(status.candidate,{releaseId:candidate.releaseId,activationMode:'compatible',mcpContractVerified:true});
  assert.equal((await compatible(f,candidate.releaseId)).code,'DEPLOY_COMPATIBLE_ACTIVATED');
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,candidate.releaseId);
});
test('MCP rich tool addition preserves existing invocation contracts',async t=>{
  const f=await fixture(t);
  f.configureMcp({tools:[
    {name:'fixture',title:'Updated display title',description:'Updated display text',
      icons:[{src:'fixture.svg'}],inputSchema:{type:'object'}},
    {name:'new-tool',title:'Search records',description:'Read matching records',
      icons:[{src:'search.svg',mimeType:'image/svg+xml',sizes:['24x24','any'],theme:'light'}],
      inputSchema:{type:'object',properties:{query:{type:'string'},limit:{type:'integer',minimum:1}},required:['query'],additionalProperties:false},
      outputSchema:{type:'object',properties:{result:{type:'string'}},required:['result']},
      annotations:{title:'Record search',readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
      execution:{taskSupport:'optional'},_meta:{'example.test/ui':{view:'records'}},
      'x-invocation':{mode:'optional',options:['normal','task']}},
  ]});
  write(f.root,'mcp-server/src/index.ts','export const generation=2;');
  const candidate=await f.prepare();
  const result=await compatible(f,candidate.releaseId);
  assert.equal(result.code,'DEPLOY_COMPATIBLE_ACTIVATED');
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,candidate.releaseId);
});

const parallelManagedWorker = [
  "const {spawn} = await import('node:child_process');",
  "const entry=process.argv[1];",
  "const invoke=args=>new Promise(resolve=>{",
  " const started=performance.now();",
  " const child=spawn(process.execPath,[entry,...args],{stdio:['pipe','pipe','pipe']});",
  " let out='',err='';",
  " child.stdout.on('data',d=>{out+=d;});child.stderr.on('data',d=>{err+=d;});",
  " child.once('error',e=>resolve({code:-1,stdout:out,stderr:e.message,durationMs:performance.now()-started}));",
  " child.once('close',code=>resolve({code,stdout:out,stderr:err,durationMs:performance.now()-started}));",
  " child.stdin.end('{}');",
  "});",
  "const control=await Promise.all(Array.from({length:3},()=>invoke(['control'])));",
  "const hooks=await Promise.all(Array.from({length:3},()=>invoke(['hook','--adapter','codex','--event','PreToolUse'])));",
  "process.stdout.write(JSON.stringify({control,hooks})+'\\n');",
].join('\n');

test('three concurrent pinned control and PreToolUse hooks complete under the hook deadline',async t=>{
  const f=await fixture(t);
  const started=performance.now();
  const result=run(f,['session','--',process.execPath,'-e',parallelManagedWorker,f.entry],{
    timeout:8000,env:{PATH:process.env.PATH,LANG:'C'},
  });
  assert.equal(result.status,0,result.stderr);
  const response=JSON.parse(result.stdout.trim());
  assert.equal(response.control.length,3);
  assert.equal(response.hooks.length,3);
  for(const call of response.control){
    assert.equal(call.code,0,JSON.stringify(response.control));
    assert.deepEqual(JSON.parse(call.stdout),{release:f.first.releaseId});
    assert.equal(call.stderr,'');
  }
  for(const hook of response.hooks){
    assert.equal(hook.code,0,JSON.stringify(response.hooks));
    assert.equal(JSON.parse(hook.stdout).hookSpecificOutput.hookEventName,'PreToolUse');
    assert.equal(hook.stderr,'');
    assert.ok(hook.durationMs<8000,'PreToolUse exceeded hook timeout');
  }
  assert.ok(performance.now()-started<8000,'parallel harness deadline exceeded');
});

test('completed control and hook invocations do not retain public session records',async t=>{
  const f=await fixture(t);
  for(let iteration=0;iteration<4;iteration++){
    const control=run(f,['control']);assert.equal(control.status,0,control.stderr);
    const hook=run(f,['hook','--adapter','codex','--event','PreToolUse'],{input:'{}'});
    assert.equal(hook.status,0,hook.stderr);
    const sessions=path.join(f.root,'.jhw-runtime/sessions');
    const names=fs.existsSync(sessions)?fs.readdirSync(sessions):[];
    assert.deepEqual(names.filter(name=>name.startsWith('s-')),[],
      'finished invocations must retire in iteration '+iteration+': '+JSON.stringify(names));
  }
});

// #329: an approval that one release spent is completed by the next one, through the real hook and an isolated Registry.
function controlBundle(t,input,format,options=[]) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'jhw-coexist-bundle-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const output=path.join(directory,format==='esm'?'bundle.mjs':'bundle.cjs');
  const result=spawnSync(path.join(source,'../mcp-server/node_modules/.bin/rolldown'),[input,'--file',output,'--format',format,'--platform','node','--no-codeSplitting',
    '--logLevel','silent','--transform.define','__JHW_BUNDLED_CONTROL_TOOL_VERSION__:"1.0.0"',...options],{encoding:'utf8',timeout:12000});
  assert.equal(result.status,0,`run npm ci in mcp-server first: ${result.error?.message??result.stderr}`);
  return output;
}
const hookBundle=(t,sources)=>fs.readFileSync(controlBundle(t,path.join(sources,'control/hook-adapter.ts'),'cjs',
  ['--minify','--transform.define','__JHW_HOOK_BUNDLE__:true']),'utf8').replace(/^#![^\n]*\n/,'');
const currentSources=path.join(source,'../mcp-server/src');
// A Claude session whose Task may read the repository but not change it, so its first edit needs an approval.
async function claimWithoutModify(t,home) {
  const at=name=>path.join(home,name);const git=(cwd,...args)=>{const result=spawnSync('git',args,{cwd,encoding:'utf8'});assert.equal(result.status,0,result.stderr);};
  const modules=write(home,'control-modules.mjs',['registry-git','catalog','claim-service','worktree','task-service','process']
    .map(name=>`export * from ${JSON.stringify(path.join(currentSources,`control/${name}.ts`))};`).join('\n'));
  const {RegistryGit,Catalog,ClaimService,WorktreeManager,TaskService,ProcessRunner}=await import(pathToFileURL(controlBundle(t,modules,'esm')).href);
  for(const name of ['registry.git','registry','project','state','worktrees'])fs.mkdirSync(at(name),{mode:0o700});
  git(at('registry.git'),'init','-q','--bare','--initial-branch=main');
  for(const [name,origin] of [['registry',at('registry.git')],['project','https://github.com/fixture-owner/project.git']]){
    git(at(name),'init','-q','--initial-branch=main');git(at(name),'config','user.name','Fixture');git(at(name),'config','user.email','fixture@example.invalid');
    write(at(name),'README.md','fixture\n');git(at(name),'add','.');git(at(name),'commit','-qm','fixture');git(at(name),'remote','add','origin',origin);
  }
  git(at('registry'),'push','-q','-u','origin','main');
  const config={registryDir:at('registry'),registryRemote:'origin',registryBranch:'main',worktreeRoot:at('worktrees'),stateDir:at('state'),buildHost:'fixture-host',
    githubOwner:'fixture-owner',projectNumber:1,registryRepository:'fixture-owner/registry',preflightProjectItemId:'PVTI_fixture',preflightRegistryIssueNumber:1,guardMode:'enforce'};
  const runner=new ProcessRunner();const registry=new RegistryGit(config,runner,undefined,async()=>undefined);
  const catalog=new Catalog(config,registry,undefined,{assertKnownContract:async()=>undefined,assertKnownRequirement:async()=>undefined});
  const claims=new ClaimService(config,registry,catalog,{inspect:async()=>({process_exists:false,worktree_mapped:true,dirty:false,ahead:0})});
  await catalog.registerRepository({repo_id:'repo-fixture',github_node_id:'R_fixture',slug:'fixture-owner/project'});
  const task=await catalog.registerTemporaryTask({project_id:'prj-fixture',repo_id:'repo-fixture',alias:'fixture:approval',goal:'approve one edit',done_conditions:['edited'],
    expected_scope:['README.md'],grants:[{capability:'repo.inspect',resource:{kind:'repository',id:'repo-fixture'},coordination:'shared'}],dependencies:[]});
  const started=await new TaskService(config,claims,new WorktreeManager(config,runner),registry).start({task_id:task.id,task_alias:task.aliases[0],project_id:task.project_id,
    repo_id:task.repo_id,origin_adapter:'claude',session_id:'fixture-session',repository_path:at('project')});
  return {worktree:path.join(at('worktrees'),started.worktree_ref),requests:path.join(at('state'),'guard-requests.yaml'),environment:{PATH:process.env.PATH,LANG:'C',HOME:home,
    JHW_REGISTRY_DIR:at('registry'),JHW_REGISTRY_REMOTE:'origin',JHW_REGISTRY_BRANCH:'main',JHW_WORKTREE_ROOT:at('worktrees'),JHW_CONTROL_STATE_DIR:at('state'),
    JHW_BUILD_HOST:'fixture-host',JHW_GITHUB_OWNER:'fixture-owner',JHW_PROJECT_NUMBER:'1',JHW_REGISTRY_REPOSITORY:'fixture-owner/registry',
    JHW_PREFLIGHT_PROJECT_ITEM_ID:'PVTI_fixture',JHW_PREFLIGHT_REGISTRY_ISSUE_NUMBER:'1'}};
}
// Returns false for a change that is not a compatible update: every session ends before it is deployed, so no approval
// crosses it. That is settled first, because the older hook need not understand what the changed code writes.
async function completeApprovalAcrossUpdate(t,{adjust,change}) {
  const f=await v2Fixture(t,{adjust});change(f);const candidate=await f.prepare();
  if(releaseCompatibility({repositoryRoot:f.root,releaseId:candidate.releaseId})!==f.pairA.compatibilityDigest)return false;
  const guard=await claimWithoutModify(t,f.home);const trace=path.join(f.home,'hook-trace');
  const hook=(event,fields)=>{
    const result=run(f,['hook','--adapter','claude','--event',event],{cwd:guard.worktree,env:{...guard.environment,JHW_TEST_TRACE:trace},
      input:JSON.stringify({session_id:'fixture-session',cwd:guard.worktree,hook_event_name:event,...fields})});
    assert.equal(result.status,0,result.stderr);const last=JSON.parse(fs.readFileSync(trace,'utf8').trim().split('\n').at(-1));assert.equal(last.event,event);
    return {output:result.stdout,release:last.release};
  };
  const edit=tool_use_id=>({tool_name:'Edit',tool_use_id,tool_input:{file_path:path.join(guard.worktree,'README.md'),old_string:'fixture',new_string:'changed'}});
  const requests=()=>JSON.parse(fs.readFileSync(guard.requests,'utf8')).requests.map(({state,correlation_id})=>({state,correlation_id}));
  const asked=hook('PreToolUse',edit('call-asked'));const id=/PERMIT_REQUIRED.*?\/jhw:unlock (req-[0-9a-f-]{36})/.exec(asked.output)?.[1];assert.ok(id,asked.output);
  hook('UserPromptSubmit',{prompt:`/jhw:unlock ${id}`});
  const spent=hook('PreToolUse',edit('call-approved'));assert.equal(spent.release,f.pairA.releaseId);
  assert.deepEqual(requests(),[{state:'CONSUMED',correlation_id:'call-approved'}],spent.output);
  assert.equal(await outcome(()=>compatible(f,candidate.releaseId)),'DEPLOY_COMPATIBLE_ACTIVATED');
  const other=hook('PostToolUse',{...edit('call-other'),tool_response:{success:true}});assert.equal(other.release,candidate.releaseId);
  assert.deepEqual(requests(),[{state:'CONSUMED',correlation_id:'call-approved'}],other.output);
  const finished=hook('PostToolUse',{...edit('call-approved'),tool_response:{success:true}});assert.equal(finished.release,candidate.releaseId);
  assert.deepEqual(requests(),[{state:'COMPLETED',correlation_id:'call-approved'}],finished.output);
  return true;
}
test('an approval spent on one release is completed on the next one by its own call only',async t=>{
  const bundle=hookBundle(t,currentSources);
  assert.equal(await completeApprovalAcrossUpdate(t,{adjust:f=>f.useHook(bundle),change:f=>f.changeImplementation()}),true);
});
// Two builds of the same code cannot show that a change broke the handover, so the older release here runs the code that
// this change replaces: that of the commit where it left main, or of the previous commit on main itself, which uncommitted
// edits on main are compared with too.
test('an approval spent by the code before this change is completed by the changed code',async t=>{
  const repository=path.dirname(source);const git=(...args)=>spawnSync('git',args,{cwd:repository,maxBuffer:64*1024*1024});
  const revision=(...args)=>{const result=git(...args);return result.status===0?result.stdout.toString().trim():null;};
  const head=revision('rev-parse','HEAD');const before=[revision('merge-base','HEAD','origin/main'),revision('rev-parse','HEAD^1')].find(commit=>commit!==null&&commit!==head);
  if(before===undefined)return t.skip('there is no earlier commit to compare with');
  const diff=git('diff','--name-only','--no-renames',before,'--','mcp-server/src/control','mcp-server/package-lock.json');assert.equal(diff.status,0,diff.stderr.toString());
  const changed=diff.stdout.toString().split('\n').filter(name=>name!==''&&!/\/__(?:tests|fixtures)__\//.test(name));
  if(changed.length===0)return t.skip('this change leaves the control code alone');
  if(changed.includes('mcp-server/package-lock.json'))return t.skip('changed dependencies need a stopped update');
  const old=fs.mkdtempSync(path.join(os.tmpdir(),'jhw-coexist-before-'));t.after(()=>fs.rmSync(old,{recursive:true,force:true}));
  const archive=git('archive','--format=tar',before,'mcp-server');assert.equal(archive.status,0);
  assert.equal(spawnSync('tar',['-xf','-','-C',old],{input:archive.stdout}).status,0);
  fs.symlinkSync(path.join(repository,'mcp-server/node_modules'),path.join(old,'mcp-server/node_modules'));
  // Both releases carry the changed control files, so the product's own rule tells whether those are a compatible update.
  const carry=(f,from)=>{for(const name of changed){const file=path.join(from,name);if(fs.existsSync(file))write(f.root,name,fs.readFileSync(file));else fs.rmSync(path.join(f.root,name),{force:true});}};
  const [oldHook,newHook]=[path.join(old,'mcp-server/src'),currentSources].map(sources=>hookBundle(t,sources));
  const completed=await completeApprovalAcrossUpdate(t,{adjust:f=>{carry(f,old);f.useHook(oldHook);},change:f=>{carry(f,repository);f.useHook(newHook);}});
  if(!completed)return t.skip(`not a compatible update: ${changed.join(', ')}`);
  t.diagnostic(`completed across ${changed.join(', ')}`);
});
