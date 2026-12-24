import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {fileURLToPath, pathToFileURL} from 'node:url';
import test from './test-support/sharded-test.mjs';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {acquireLease} from './runtime-safety.mjs';
import {prepareRelease, readActivation} from './runtime-store.mjs';
import {readRuntimeJournalV2} from './runtime-prune.mjs';
import {removeRuntimeFixture} from './test-support/runtime-fixture-cleanup.mjs';
const deploy = await import('./runtime-deploy.mjs').catch(e => {if(e.code!=='ERR_MODULE_NOT_FOUND')throw e;return {};});
const source = path.dirname(fileURLToPath(import.meta.url));
function write(root,name,bytes,mode=0o644) {const p=path.join(root,name);fs.mkdirSync(path.dirname(p),{recursive:true,mode:0o755});fs.writeFileSync(p,bytes,{mode});fs.chmodSync(p,mode);return p;}
function fixture(t,{legacyRevision=null}={}) {
 const outer=fs.mkdtempSync(path.join(os.tmpdir(),'jhw-deploy-'));fs.chmodSync(outer,0o700);t.after(()=>{ if(t.passed===false) {for(const p of fs.readdirSync(outer,{recursive:true}).filter(p=>p.endsWith('.log'))) t.diagnostic(fs.readFileSync(path.join(outer,p),'utf8'));} removeRuntimeFixture(outer,{repositories:['repo']});});
 const root=path.join(outer,'repo'),home=path.join(outer,'home'),procRoot=path.join(outer,'proc');for(const p of [root,home,procRoot])fs.mkdirSync(p,{mode:0o700});
 for(const [p,b] of Object.entries({'.gitignore':'.jhw-runtime/\n','mcp-server/package.json':'{"type":"module"}','mcp-server/package-lock.json':'{"lockfileVersion":3}','mcp-server/tsconfig.json':'{}','mcp-server/src/index.ts':'export {};','scripts/sync-codex-skills.mjs':'','skills/claude/task.md':'fixture','skills/codex/jhw-task/SKILL.md':'fixture'}))write(root,p,b);
 for(const name of ['runtime-safety.mjs','runtime-store.mjs','runtime-entry.mjs','runtime-prune.mjs','runtime-guard.mjs','runtime-managed-scope.mjs','install-config.mjs','install-wiring.sh','jhw-runtime-entry','jhw-runtime-control','jhw-runtime-hook','jhw-control-hook'])write(root,`scripts/${name}`,fs.readFileSync(path.join(source,name)),name.startsWith('jhw-')?0o755:0o644);
 if(legacyRevision!==null){
  assert.match(legacyRevision,/^[a-f0-9]{40}$/);
  const verified=spawnSync('git',['merge-base','--is-ancestor',legacyRevision,'HEAD'],{cwd:path.dirname(source)});assert.equal(verified.status,0);
  const archive=spawnSync('git',['archive','--format=tar',legacyRevision,'scripts'],{cwd:path.dirname(source),maxBuffer:32*1024*1024});assert.equal(archive.status,0);
  const fixtureMask=process.umask(0o022);
  try{assert.equal(spawnSync('tar',['-xf','-','-C',root],{input:archive.stdout}).status,0);}finally{process.umask(fixtureMask);}
 }
 for(const args of [['init','-q'],['add','.'],['-c','user.name=Fixture','-c','user.email=f@example.invalid','commit','-qm','fixture']])assert.equal(spawnSync('git',args,{cwd:root}).status,0);
 let builds=0;
 const build=async ({stagingRoot})=>{builds++;const mcp="process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',c=>{b+=c;let n;while((n=b.indexOf('\\n'))>=0){const q=JSON.parse(b.slice(0,n));b=b.slice(n+1);if(q.id)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result:q.method==='tools/list'?{tools:[]}:{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'fixture',version:'1'}}})+'\\n');}});";const control="#!/usr/bin/env node\nconsole.log(JSON.stringify({error:{code:'INVALID_CONFIG'}}));process.exitCode=78;";const hook='#!/usr/bin/env node\nconsole.log("{}");';write(stagingRoot,'mcp-server/dist/index.js',mcp);write(stagingRoot,'mcp-server/dist/control/cli.js',control,0o755);write(stagingRoot,'mcp-server/dist/control/hook-adapter.js',hook,0o755);write(stagingRoot,'mcp-server/dist/runtime/mcp.cjs',mcp);write(stagingRoot,'mcp-server/dist/runtime/control.cjs',control,0o755);write(stagingRoot,'mcp-server/dist/runtime/hook.cjs',hook,0o755);fs.mkdirSync(path.join(stagingRoot,'mcp-server/node_modules'),{mode:0o755});};
 const options={repositoryRoot:root,home,procRoot,build};
 let useLegacy=legacyRevision!==null;
 return {root,home,procRoot,options,build,builds:()=>builds,
  useCurrentRuntime:()=>{for(const name of ['runtime-deploy.mjs','runtime-safety.mjs','runtime-store.mjs','runtime-entry.mjs','runtime-prune.mjs','runtime-guard.mjs','runtime-managed-scope.mjs','install-config.mjs','install-wiring.sh','jhw-runtime-entry','jhw-runtime-control','jhw-runtime-hook','jhw-control-hook'])write(root,`scripts/${name}`,fs.readFileSync(path.join(source,name)),name.startsWith('jhw-')?0o755:0o644);useLegacy=false;},
  run:async argv=>{const runner=useLegacy?await import(pathToFileURL(path.join(root,'scripts/runtime-deploy.mjs')).href):deploy;return runner.runDeployment({...options,argv});}};
}
function addConsumer(f,name='codex') {const p=path.join(f.procRoot,'100');fs.mkdirSync(p);write(p,'status',`Uid:\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\n`,0o600);write(p,'stat','100 (fixture) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n',0o600);write(p,'cmdline',`${name}\0`,0o600);fs.symlinkSync(f.root,path.join(p,'cwd'));}
function host(f,{version=5,repositoryRegister=false}={}) {const commands=['unlock','preflight','portfolio status','task start','task child-start','task contract','task completion-ready','task promote','task status','task handoff','task finish','task recover','task assert-owner','board status','board acquire','board with'];if(repositoryRegister)commands.push('repository register');const contract={commands,credential_policy:'secure-store-only',name:'jhw-control-host',version};write(f.home,'.local/bin/jhw-control-host',`#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(contract)}'\n`,0o755);}
function contentSnapshot(root){const rows=[];const visit=(directory,prefix='')=>{for(const name of fs.readdirSync(directory).sort()){const file=path.join(directory,name),relative=prefix?`${prefix}/${name}`:name,stat=fs.lstatSync(file);if(stat.isDirectory()){rows.push([relative,'d',stat.mode&0o7777]);visit(file,relative);}else if(stat.isSymbolicLink())rows.push([relative,'l',fs.readlinkSync(file)]);else rows.push([relative,'f',stat.mode&0o7777,createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);}};visit(root);return rows;}

test('strict public arguments reject before any store or HOME write',async t=>{const f=fixture(t);for(const argv of [['--force'],['--status','extra'],['--activate'],['--activate','../bad'],['--prepare','--rollback'],['--uninstall','extra'],['--refresh-bootstrap','extra'],['--prune','--force'],['--prune','--apply','extra']])await assert.rejects(f.run(argv),{code:'DEPLOY_ARGUMENTS_INVALID'});assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime')),false);assert.deepEqual(fs.readdirSync(f.home),[]);});
test('prepare permits active consumers and never invokes wiring or touches legacy builds',async t=>{const f=fixture(t);addConsumer(f);write(f.root,'mcp-server/dist/legacy','old');const r=await f.run(['--prepare']);assert.match(r.releaseId,/^r-/);assert.equal(f.builds(),1);assert.deepEqual(fs.readdirSync(f.home),[]);assert.equal(readActivation({repositoryRoot:f.root}),null);assert.equal(fs.readFileSync(path.join(f.root,'mcp-server/dist/legacy'),'utf8'),'old');});
test('prepare refuses ignored files under source inputs before any build',async t=>{const f=fixture(t);const runtime=path.join(f.root,'.jhw-runtime');fs.appendFileSync(path.join(f.root,'.git/info/exclude'),'.omc/\n');write(f.root,'skills/claude/.omc/stale.md','stale');await assert.rejects(f.run(['--prepare']),{code:'DEPLOY_SOURCE_INVALID',reason:'ignored_source_files'});assert.equal(f.builds(),0);assert.deepEqual(fs.readdirSync(path.join(runtime,'releases')),[]);assert.deepEqual(fs.readdirSync(runtime).filter(name=>name.startsWith('.stage.')),[]);assert.equal(fs.readFileSync(path.join(f.root,'skills/claude/.omc/stale.md'),'utf8'),'stale');fs.rmSync(path.join(f.root,'skills/claude/.omc'),{recursive:true});const r=await f.run(['--prepare']);assert.equal(f.builds(),1);assert.equal(fs.existsSync(path.join(runtime,'releases',r.releaseId,'skills/claude/.omc')),false);});
test('prepare refuses ignored files that appear under source inputs during the build',async t=>{const f=fixture(t);const runtime=path.join(f.root,'.jhw-runtime');fs.appendFileSync(path.join(f.root,'.git/info/exclude'),'.omc/\n');const build=async options=>{await f.build(options);write(f.root,'mcp-server/src/control/.omc/late.md','late');};await assert.rejects(deploy.runDeployment({...f.options,build,argv:['--prepare']}),{code:'DEPLOY_SOURCE_INVALID',reason:'ignored_source_files'});assert.equal(f.builds(),1);assert.deepEqual(fs.readdirSync(path.join(runtime,'releases')),[]);assert.deepEqual(fs.readdirSync(runtime).filter(name=>name.startsWith('.stage.')),[]);});
test('prepare is not refused by an ignored nested repository outside source inputs',async t=>{const f=fixture(t);fs.appendFileSync(path.join(f.root,'.git/info/exclude'),'.worktrees/\n');const nested=path.join(f.root,'.worktrees/x');write(nested,'skills/claude/task.md','nested');for(const args of [['init','-q'],['add','.'],['-c','user.name=Fixture','-c','user.email=f@example.invalid','commit','-qm','nested']])assert.equal(spawnSync('git',args,{cwd:nested}).status,0);const r=await f.run(['--prepare']);assert.equal(r.code,'DEPLOY_PREPARED');assert.equal(r.dirty,false);assert.equal(f.builds(),1);});
test('prepare is not refused by ignored excluded subtrees under source inputs and still copies untracked files',async t=>{const f=fixture(t);fs.appendFileSync(path.join(f.root,'.git/info/exclude'),'node_modules/\ndist/\n');write(f.root,'mcp-server/src/node_modules/.vite/results.json','cache');write(f.root,'skills/claude/dist/out.js','generated');write(f.root,'skills/claude/untracked.md','untracked');const r=await f.run(['--prepare']);assert.equal(r.dirty,true);assert.equal(f.builds(),1);const release=path.join(f.root,'.jhw-runtime/releases',r.releaseId);assert.equal(fs.existsSync(path.join(release,'mcp-server/src/node_modules')),false);assert.equal(fs.existsSync(path.join(release,'skills/claude/dist')),false);assert.equal(fs.readFileSync(path.join(release,'skills/claude/untracked.md'),'utf8'),'untracked');});
test('existing default install returns bounded explicit instructions without building',async t=>{const f=fixture(t);write(f.home,'.claude.json','{"mcpServers":{"jhw-notion":{"command":"node","args":["foreign"]}}}');const r=await f.run([]);assert.equal(r.code,'DEPLOY_EXPLICIT_ACTIVATION_REQUIRED');assert.equal(f.builds(),0);assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime')),false);});
test('active and uncertain inventory refuse activation and uninstall before shared mutation',async t=>{const f=fixture(t);const r=await f.run(['--prepare']);addConsumer(f);for(const argv of [['--activate',r.releaseId],['--uninstall'],['--rollback']])await assert.rejects(f.run(argv),{code:'DEPLOY_CONSUMERS_ACTIVE'});assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/admission.lock')),false);fs.unlinkSync(path.join(f.procRoot,'100/status'));await assert.rejects(f.run(['--activate',r.releaseId]),{code:'DEPLOY_INVENTORY_UNCERTAIN'});assert.deepEqual(fs.readdirSync(f.home),[]);});
test('admission shared holder refuses activation preserving current and wiring',async t=>{const f=fixture(t);const r=await f.run(['--prepare']);const lock=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true,create:true});try{await assert.rejects(f.run(['--activate',r.releaseId]),{code:'DEPLOY_LOCK_CONTENDED'});}finally{lock.close();}assert.equal(readActivation({repositoryRoot:f.root}),null);assert.deepEqual(fs.readdirSync(f.home),[]);});
test('first activation wires stable entries, next activation is pointer-only, rollback and reinstall retain releases',async t=>{const f=fixture(t);host(f);for(const p of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});const r=await f.run(['--prepare']);const a=await f.run(['--activate',r.releaseId]);assert.equal(a.releaseId,r.releaseId);const config=path.join(f.home,'.claude.json');assert.deepEqual(JSON.parse(fs.readFileSync(config)).mcpServers['jhw-notion'].args,[path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-entry'),'mcp']);assert.equal(fs.readlinkSync(path.join(f.home,'.local/bin/jhw-control-hook')),path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-hook'));assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home,'.config/opencode/opencode.json'))).mcp['jhw-notion'].command,['node',path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-entry'),'mcp']);const codex=fs.readFileSync(path.join(f.home,'.codex/config.toml'),'utf8');assert.match(codex,/"mcp"/);assert.match(codex,/^env_vars = \["JHW_RUNTIME_SESSION_BINDING"\]$/m);const before=fs.statSync(config,{bigint:true});write(f.root,'mcp-server/src/index.ts','export const version=2;');const r2=await f.run(['--prepare']);await f.run(['--activate',r2.releaseId]);assert.equal(fs.statSync(config,{bigint:true}).ino,before.ino);assert.equal(fs.statSync(config,{bigint:true}).mtimeNs,before.mtimeNs);await f.run(['--rollback']);assert.equal(readActivation({repositoryRoot:f.root}).releaseId,r.releaseId);await f.run(['--uninstall']);assert.equal(fs.existsSync(path.join(f.home,'.local/bin/jhw-control')),false);assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/releases',r2.releaseId)),true);await f.run(['--activate',r.releaseId]);assert.equal(fs.existsSync(path.join(f.home,'.local/bin/jhw-control')),true);});
test('first managed activation has no invented legacy predecessor',async t=>{const f=fixture(t);host(f);const r=await f.run(['--prepare']);await f.run(['--activate',r.releaseId]);await assert.rejects(f.run(['--rollback']),{code:'DEPLOY_PREDECESSOR_INVALID'});});

test('fresh generation2 installation publishes a v2 pair without a migration predecessor',async t=>{
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.codex'),{mode:0o700});
 write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);
 const current=readActivation({repositoryRoot:f.root});assert.equal(current.version,2);assert.equal(current.predecessorActivationId,null);assert.equal(current.migrationId,null);
 const manifest=JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime',current.observation.target,'manifest.json')));
 assert.equal(manifest.priorCurrent,null);assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime/bootstrap/manifest.json'))).version,2);
 const homeBefore=contentSnapshot(f.home);const routerBefore=contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap'));
 const refresh=await f.run(['--refresh-bootstrap']);assert.equal(refresh.unchanged,true);assert.deepEqual(readActivation({repositoryRoot:f.root}),current);
 assert.deepEqual(contentSnapshot(f.home),homeBefore);assert.deepEqual(contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap')),routerBefore);
 await assert.rejects(f.run(['--rollback']),{code:'DEPLOY_PREDECESSOR_INVALID'});
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});

for (const unprotected of [true, false]) test(`same v2 release activation restores wiring with unprotected=${unprotected} and preserves the pointer and user config`, async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 write(f.home,'.codex/config.toml','[mcp_servers.preserved_fixture]\ncommand = "/bin/true"\n',0o600);
 write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 if (!unprotected) f.options.build = guardObserveControlBuild(f, {runtimeMode:'enforce'});
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);
 const current=readActivation({repositoryRoot:f.root});assert.equal(current.version,2);
 await f.run(['--uninstall']);
 assert.equal(fs.existsSync(path.join(f.home,'.claude/commands/jhw')),false);
 assert.equal(fs.existsSync(path.join(f.home,'.local/bin/jhw-control-hook')),false);
 assert.doesNotMatch(fs.readFileSync(path.join(f.home,'.codex/config.toml'),'utf8'),/\[mcp_servers\.jhw-notion\]/);
 const restored=await f.run(['--activate',release.releaseId]);
 assert.equal(restored.unprotected,unprotected);assert.equal(restored.code,'DEPLOY_ACTIVATED');assert.deepEqual(readActivation({repositoryRoot:f.root}),current);
 assert.equal(fs.existsSync(path.join(f.home,'.claude/commands/jhw/task.md')),true);
 assert.equal(fs.readlinkSync(path.join(f.home,'.local/bin/jhw-control-hook')),path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-hook'));
 const codex=fs.readFileSync(path.join(f.home,'.codex/config.toml'),'utf8');
 assert.match(codex,/\[mcp_servers\.jhw-notion\]/);assert.match(codex,/\[mcp_servers\.preserved_fixture\]/);
 const home=contentSnapshot(f.home);const repeated=await f.run(['--activate',release.releaseId]);
 assert.equal(repeated.unchanged,true);assert.equal(Object.hasOwn(repeated,'unprotected'),false);assert.deepEqual(readActivation({repositoryRoot:f.root}),current);assert.deepEqual(contentSnapshot(f.home),home);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});

for(const failedPhase of ['wire','validate'])test(`same v2 release activation propagates ${failedPhase} failure without moving the pointer`, async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);const current=readActivation({repositoryRoot:f.root});await f.run(['--uninstall']);const home=contentSnapshot(f.home);
 const phases=[];const phaseRunner=async options=>{phases.push(options.phase);const result=await deploy.wiringPhase(options);if(options.phase===failedPhase)throw new Error(`fixture ${failedPhase} failure`);return result;};
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner}),{code:'DEPLOY_WIRING_FAILED'});
 assert.equal(phases.includes(failedPhase),true);assert.deepEqual(readActivation({repositoryRoot:f.root}),current);assert.deepEqual(contentSnapshot(f.home),home);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});

for(const interruptedPhase of ['reinstall_wired','reinstall_verified','reinstall_validated','reinstall_finalized','reinstall_installed'])test(`same v2 release activation resumes after ${interruptedPhase} interruption`, async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 write(f.home,'.codex/config.toml','[mcp_servers.preserved_fixture]\ncommand = "/bin/true"\n',0o600);
 write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const unprotected = interruptedPhase !== 'reinstall_validated';
 if (!unprotected) f.options.build = guardObserveControlBuild(f, {runtimeMode:'enforce'});
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);const current=readActivation({repositoryRoot:f.root});await f.run(['--uninstall']);
 const interrupted=interruptTransition(f,['--activate',release.releaseId],interruptedPhase);assert.equal(interrupted.status,73,interrupted.stderr);
 const restored=await f.run(['--activate',release.releaseId]);assert.equal(restored.unprotected,unprotected);assert.equal(restored.code,'DEPLOY_ACTIVATED');assert.deepEqual(readActivation({repositoryRoot:f.root}),current);
 assert.equal(fs.existsSync(path.join(f.home,'.claude/commands/jhw/task.md')),true);
 assert.equal(fs.readlinkSync(path.join(f.home,'.local/bin/jhw-control-hook')),path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-hook'));
 const codex=fs.readFileSync(path.join(f.home,'.codex/config.toml'),'utf8');assert.match(codex,/\[mcp_servers\.jhw-notion\]/);assert.match(codex,/\[mcp_servers\.preserved_fixture\]/);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});

test('v2 refresh rechecks pending pair after acquiring deploy lock',async t=>{
 const f=fixture(t);host(f);write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const first=await f.run(['--prepare']);await f.run(['--activate',first.releaseId]);const current=readActivation({repositoryRoot:f.root});
 write(f.root,'mcp-server/src/index.ts','export const competingDeployment=2;');const candidate=await f.run(['--prepare']);
 const runChild=`const {runDeployment}=await import(${JSON.stringify(pathToFileURL(path.join(source,'runtime-deploy.mjs')).href)});let reached=false;const phaseRunner=async()=>{};phaseRunner.observe=({phase})=>{if(phase==='pointer_intent'){reached=true;throw new Error('fixture-pending');}};try{await runDeployment({...${JSON.stringify({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate-compatible',candidate.releaseId]})},phaseRunner});process.exit(9);}catch(e){if(!reached||e.code!=='DEPLOY_ACTIVATION_INVALID')throw e;process.stdout.write('pending');}`;
 const open=fs.openSync;let armed=true;let injected=false;
 fs.openSync=function(file,...args){
  if(armed&&path.basename(String(file))==='deploy.lock'){
   armed=false;const child=spawnSync(process.execPath,['--input-type=module','-e',runChild],{encoding:'utf8',timeout:30000,env:{...process.env,HOME:f.home}});
   if(child.status!==0)t.diagnostic(child.stderr||String(child.error));
   assert.equal(child.status,0,child.stderr);assert.equal(child.stdout,'pending');injected=true;
  }
  return open.call(this,file,...args);
 };
 try{await assert.rejects(f.run(['--refresh-bootstrap']),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_journal_pending'});}
 finally{fs.openSync=open;}
 assert.equal(injected,true);assert.deepEqual(readActivation({repositoryRoot:f.root}),current);assert.equal((await f.run(['--status'])).recoveryPending,1);
});

test('fresh generation2 late wire failure restores HOME before publishing a pair',async t=>{
 const f=fixture(t);host(f);write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const release=await f.run(['--prepare']);const shape=homeShape(f.home);let wired=false;
 const phaseRunner=async options=>{const result=await deploy.wiringPhase(options);if(options.phase==='wire'){wired=true;throw new Error('fixture late wire failure');}return result;};
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner}),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});
 assert.equal(wired,true);assertFirstActivationRolledBack(f,shape);assert.equal((await f.run(['--status'])).recoveryPending,0);
 assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/bootstrap')),false);
 await f.run(['--activate',release.releaseId]);assert.equal(readActivation({repositoryRoot:f.root}).version,2);
});

function interruptTransition(f,argv,phase) {
 const program=`const m=await import(${JSON.stringify(pathToFileURL(path.join(source,'runtime-deploy.mjs')).href)});const phaseRunner=options=>m.wiringPhase(options);phaseRunner.observe=event=>{if(event.phase===${JSON.stringify(phase)})process.exit(73);};await m.runDeployment({repositoryRoot:${JSON.stringify(f.root)},home:${JSON.stringify(f.home)},procRoot:${JSON.stringify(f.procRoot)},argv:${JSON.stringify(argv)},phaseRunner});process.exit(74);`;
 return spawnSync(process.execPath,['--input-type=module','-e',program],{encoding:'utf8',env:{...process.env,HOME:f.home},timeout:45000});
}
test('initial preparation prerequisite failure permits a clean retry with no public pending owner',async t=>{
 const f=fixture(t);host(f);write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const release=await f.run(['--prepare']),before=homeShape(f.home);const original=childProcess.spawnSync;let called=false;
 childProcess.spawnSync=function(command,...args){if(command==='/usr/bin/python3'){called=true;return {status:0,signal:null,stdout:'{"ok":false,"errno":38}\n',stderr:''};}return original.call(this,command,...args);};syncBuiltinESMExports();
 try{await assert.rejects(f.run(['--activate',release.releaseId]),{code:'DEPLOY_ATOMIC_RENAME_UNSUPPORTED'});}finally{childProcess.spawnSync=original;syncBuiltinESMExports();}
 assert.equal(called,true);assert.equal(readActivation({repositoryRoot:f.root}),null);assert.deepEqual(homeShape(f.home),before);assert.equal((await f.run(['--status'])).recoveryPending,0);
 assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATED');
});
test('initial installation publishes exactly one owner containing its v1 wiring evidence',async t=>{
 const f=fixture(t);host(f);write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const release=await f.run(['--prepare']);assert.equal(interruptTransition(f,['--activate',release.releaseId],'initial_prepared').status,73);
 const runtime=path.join(f.root,'.jhw-runtime');assert.deepEqual(fs.readdirSync(runtime).filter(name=>/^\.deploy\./.test(name)),[]);
 const journals=path.join(runtime,'v2/journals'),names=fs.readdirSync(journals).filter(name=>/^d-/.test(name));assert.equal(names.length,1);
 const owner=path.join(journals,names[0]),parsed=readRuntimeJournalV2({repositoryRoot:f.root,journalDirectory:owner});
 assert.equal(parsed.state.wiring.name,'wiring');for(const name of ['state.json','before.json','listings.json'])assert.ok(fs.statSync(path.join(owner,'wiring',name)).isFile());
 assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATION_RESTORED');
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
test('initial nested wiring preserves preexisting config and inventories its restore scratch',async t=>{
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.claude'),{mode:0o700});write(f.home,'.claude.json','{"existing":"keep","mcpServers":{}}\n',0o640);
 write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const release=await f.run(['--prepare']),before=homeShape(f.home);
 assert.equal(interruptTransition(f,['--activate',release.releaseId],'initial_prepared').status,73);
 const root=path.join(f.root,'.jhw-runtime/v2/journals'),name=fs.readdirSync(root).find(name=>/^d-/.test(name));
 const scratch=path.join(root,name,'wiring/restore');fs.mkdirSync(scratch,{mode:0o700});
 write(scratch,'a'.repeat(16),fs.readFileSync(path.join(f.home,'.claude.json')),0o640);
 assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATION_RESTORED');assertFirstActivationRolledBack(f,before);
 const parsed=readRuntimeJournalV2({repositoryRoot:f.root,journalDirectory:path.join(root,name)});
 assert.ok([...parsed.files.keys()].some(name=>name.startsWith('wiring/restore/')));
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
for(const phase of ['prepare_start','capability_ready','generation_ready','router_ready','activation_ready','wiring_ready','candidate_ready'])test(`initial private preparation interruption permits fresh retry at ${phase}`,async t=>{
 const f=fixture(t);host(f);write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const release=await f.run(['--prepare']),before=homeShape(f.home);
 const interrupted=interruptTransition(f,['--activate',release.releaseId],`initial_${phase}`);assert.equal(interrupted.status,73,interrupted.stderr);
 assert.equal(readActivation({repositoryRoot:f.root}),null);assert.deepEqual(homeShape(f.home),before);assert.equal((await f.run(['--status'])).recoveryPending,0);
 const runtime=path.join(f.root,'.jhw-runtime');assert.equal(fs.existsSync(path.join(runtime,'bootstrap')),false);assert.deepEqual(fs.readdirSync(runtime).filter(name=>/^\.deploy\./.test(name)),[]);
 const journals=path.join(runtime,'v2/journals');const retained=fs.existsSync(journals)?fs.readdirSync(journals).filter(name=>/^\.candidate\./.test(name)).map(name=>({name,bytes:contentSnapshot(path.join(journals,name))})):[];
 assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATED');
 for(const item of retained)assert.deepEqual(contentSnapshot(path.join(journals,item.name)),item.bytes);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
for(const phase of ['backup-synced','backup-linked','config-synced'])test(`initial scratch inventory preserves real editor interruption at ${phase}`,async t=>{
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.codex'),{mode:0o700});
 write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');const release=await f.run(['--prepare']);
 assert.equal(interruptTransition(f,['--activate',release.releaseId],'initial_wired').status,73);
 const runtime=path.join(f.root,'.jhw-runtime'),journals=path.join(runtime,'v2/journals'),owner=path.join(journals,fs.readdirSync(journals).find(name=>/^d-/.test(name)));
 const scratch=path.join(owner,'wiring/restore');fs.mkdirSync(scratch,{mode:0o700});const copy=path.join(scratch,'a'.repeat(16));write(scratch,path.basename(copy),'[other]\nvalue = "keep"\n',0o600);
 const editor=path.join(runtime,'releases',release.releaseId,'scripts/install-config.mjs'),argv=[editor,'register-codex',copy,path.join(runtime,'bootstrap/jhw-runtime-entry'),f.root,'20000101000000'];
 const code=`import fs from 'node:fs';const phase=${JSON.stringify(phase)},sync=fs.fsyncSync,link=fs.linkSync;fs.fsyncSync=fd=>{const result=sync(fd);const name=fs.readlinkSync('/proc/self/fd/'+fd);if(name.endsWith('.tmp')&&(phase==='backup-synced'&&name.includes('.bak.jhw-notion.')||phase==='config-synced'&&!name.includes('.bak.jhw-notion.')))process.exit(73);return result;};fs.linkSync=(from,to,...rest)=>{const result=link(from,to,...rest);if(phase==='backup-linked'&&String(to).includes('.bak.jhw-notion.'))process.exit(73);return result;};process.argv=[process.execPath,...${JSON.stringify(argv)}];await import(${JSON.stringify(pathToFileURL(editor).href)});`;
 const interrupted=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',env:{...process.env,HOME:f.home},timeout:30000});assert.equal(interrupted.status,73,interrupted.stderr);
 const names=fs.readdirSync(scratch);assert.ok(names.some(name=>name.endsWith('.tmp')));if(phase==='backup-linked')assert.equal(names.filter(name=>fs.lstatSync(path.join(scratch,name)).nlink===2).length,2);
 const retained=contentSnapshot(scratch),identities=names.map(name=>({name,ino:fs.lstatSync(path.join(scratch,name)).ino,nlink:fs.lstatSync(path.join(scratch,name)).nlink}));assert.doesNotThrow(()=>readRuntimeJournalV2({repositoryRoot:f.root,journalDirectory:owner}));
 assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATION_RESTORED');
 const after=contentSnapshot(scratch);for(const row of retained)assert.deepEqual(after.find(item=>item[0]===row[0]),row);
 for(const item of identities){const stat=fs.lstatSync(path.join(scratch,item.name));assert.equal(stat.ino,item.ino);assert.equal(stat.nlink,item.nlink);}
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
for(const change of ['external-hardlink','unmatched-hardlinks','oversized'])test(`initial scratch inventory rejects unproven or unbounded data: ${change}`,async t=>{
 const f=fixture(t);host(f);write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');const release=await f.run(['--prepare']),home=homeShape(f.home);
 assert.equal(interruptTransition(f,['--activate',release.releaseId],'initial_prepared').status,73);
 const runtime=path.join(f.root,'.jhw-runtime'),journals=path.join(runtime,'v2/journals'),owner=path.join(journals,fs.readdirSync(journals).find(name=>/^d-/.test(name))),scratch=path.join(owner,'wiring/restore');fs.mkdirSync(scratch,{mode:0o700});
 const file=write(scratch,'a'.repeat(16),'preserve',0o600);
 if(change==='external-hardlink')fs.linkSync(file,path.join(runtime,'foreign-scratch-link'));
 if(change==='unmatched-hardlinks')fs.linkSync(file,path.join(scratch,'b'.repeat(16)));
 if(change==='oversized'){const fd=fs.openSync(file,'r+');try{fs.ftruncateSync(fd,32*1024*1024+1);}finally{fs.closeSync(fd);}}
 const before=fs.lstatSync(file);assert.throws(()=>readRuntimeJournalV2({repositoryRoot:f.root,journalDirectory:owner}));await assert.rejects(f.run(['--activate',release.releaseId]));
 const after=fs.lstatSync(file);for(const key of ['ino','size','nlink'])assert.equal(after[key],before[key]);assert.deepEqual(homeShape(f.home),home);assert.equal(readActivation({repositoryRoot:f.root}),null);
});
for(const change of ['before-bytes','listings-inode','directory-inode','unknown-child','log-symlink','restore-symlink','worker-key'])test(`initial owner rejects foreign nested wiring evidence: ${change}`,async t=>{
 const f=fixture(t);host(f);write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const release=await f.run(['--prepare']),home=homeShape(f.home);
 assert.equal(interruptTransition(f,['--activate',release.releaseId],'initial_prepared').status,73);
 const runtime=path.join(f.root,'.jhw-runtime'),journals=path.join(runtime,'v2/journals'),owner=path.join(journals,fs.readdirSync(journals).find(name=>/^d-/.test(name))),wiring=path.join(owner,'wiring');
 if(change==='before-bytes')fs.appendFileSync(path.join(wiring,'before.json'),'\n');
 if(change==='listings-inode'){const file=path.join(wiring,'listings.json'),bytes=fs.readFileSync(file);fs.renameSync(file,path.join(runtime,'saved-listings'));fs.writeFileSync(file,bytes,{mode:0o600});}
 if(change==='directory-inode'){fs.renameSync(wiring,path.join(runtime,'saved-wiring'));fs.cpSync(path.join(runtime,'saved-wiring'),wiring,{recursive:true});}
 if(change==='unknown-child')fs.writeFileSync(path.join(wiring,'foreign'),'retained',{mode:0o600});
 if(change==='log-symlink')fs.symlinkSync('before.json',path.join(wiring,`wire.${'f'.repeat(16)}.log`));
 if(change==='restore-symlink')fs.symlinkSync(wiring,path.join(wiring,'restore'));
 if(change==='worker-key'){const file=path.join(wiring,'state.json'),state=JSON.parse(fs.readFileSync(file));state.foreign=true;fs.writeFileSync(file,JSON.stringify(state)+'\n');}
 const evidence=contentSnapshot(owner);await assert.rejects(f.run(['--activate',release.releaseId]));
 assert.deepEqual(contentSnapshot(owner),evidence);assert.deepEqual(homeShape(f.home),home);assert.equal(readActivation({repositoryRoot:f.root}),null);assert.equal(fs.existsSync(path.join(runtime,'bootstrap')),false);
});
for(const phase of ['prepared','router_intent','router_renamed','wire_intent','wired','pointer_intent','before_atomic_pointer','after_atomic_pointer','published','validation','wiring_complete'])test(`initial installation recovers actual process exit at ${phase}`,async t=>{
 const f=fixture(t);host(f);write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const release=await f.run(['--prepare']);const before=homeShape(f.home);
 const interrupted=interruptTransition(f,['--activate',release.releaseId],`initial_${phase}`);assert.equal(interrupted.status,73,interrupted.stderr);
 assert.ok((await f.run(['--status'])).recoveryPending>0);
 await assert.rejects(f.run(['--activate-compatible',release.releaseId]),{code:'DEPLOY_RECOVERY_REQUIRED'});
 const published=['after_atomic_pointer','published','validation','wiring_complete'].includes(phase);
 const result=await f.run(['--activate',release.releaseId]);
 if(published){assert.equal(result.code,'DEPLOY_ACTIVATED');assert.equal(readActivation({repositoryRoot:f.root}).version,2);}
 else{assert.equal(result.code,'DEPLOY_ACTIVATION_RESTORED');assertFirstActivationRolledBack(f,before);assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/bootstrap')),false);}
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
async function migrationFixture(t){
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.codex'),{mode:0o700});
 const a=await f.run(['--prepare']);await f.run(['--activate',a.releaseId]);
 write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const b=await f.run(['--prepare']);await f.run(['--activate',b.releaseId]);
 await f.run(['--migrate-codex-config']);
 return {...f,a,b,current:readActivation({repositoryRoot:f.root}),bootstrap:contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap'))};
}

test('bootstrap migration keeps a completed pre-retention v1 journal', async t => {
 const f=await migrationFixture(t);
 const runtime=path.join(f.root,'.jhw-runtime');
 const latest=fs.readdirSync(runtime).filter(name=>/^\.deploy\.[a-f0-9]{32}$/.test(name))
   .map(name=>JSON.parse(fs.readFileSync(path.join(runtime,name,'state.json'),'utf8')))
   .find(state=>state.current?.activationId===f.current.activationId);
 assert.ok(latest);
 const {ENV_DROPPED_REPORTED, ...variables}=latest.variables;
 assert.equal(typeof ENV_DROPPED_REPORTED,'string');
 const oldest=path.join(runtime,'.deploy.'+'0'.repeat(32));
 fs.mkdirSync(oldest,{mode:0o700});
 const state=write(oldest,'state.json',JSON.stringify({...latest,variables})+'\n',0o600);
 const original=fs.readFileSync(state);
 const result=await f.run(['--refresh-bootstrap']);
 assert.equal(result.code,'DEPLOY_BOOTSTRAP_REFRESHED');
 assert.equal(readActivation({repositoryRoot:f.root}).version,2);
 assert.deepEqual(fs.readFileSync(state),original);
 assert.deepEqual(fs.readdirSync(oldest),['state.json']);
});
for(const phase of ['prepared','router_intent','original_moved','router_renamed','router_published','current_intent','before_atomic_pointer','after_atomic_pointer','pair_published','validation'])test(`bootstrap upgrade recovers actual process exit at ${phase}`,async t=>{
 const f=await migrationFixture(t);const interrupted=interruptTransition(f,['--refresh-bootstrap'],`migration_${phase}`);assert.equal(interrupted.status,73,interrupted.stderr);
 const result=await f.run(['--refresh-bootstrap']);
 if(['after_atomic_pointer','pair_published','validation'].includes(phase)){assert.equal(result.code,'DEPLOY_BOOTSTRAP_REFRESHED');assert.equal(readActivation({repositoryRoot:f.root}).version,2);}
 else{assert.equal(result.outcome,'restored');assert.deepEqual(readActivation({repositoryRoot:f.root}),f.current);assert.deepEqual(contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap')),f.bootstrap);}
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
for(const phase of ['prepared','router_intent','original_moved','router_renamed','router_published','current_intent','before_atomic_pointer','after_atomic_pointer','pair_published','validation'])test(`legacy rollback recovers actual process exit at ${phase}`,async t=>{
 const f=await migrationFixture(t);await f.run(['--refresh-bootstrap']);
 const interrupted=interruptTransition(f,['--rollback'],`migration_${phase}`);assert.equal(interrupted.status,73,interrupted.stderr);
 const result=await f.run(['--rollback']);assert.equal(result.releaseId,f.a.releaseId);assert.equal(readActivation({repositoryRoot:f.root}).version,undefined);
 assert.deepEqual(contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap')),f.bootstrap);assert.equal((await f.run(['--status'])).recoveryPending,0);
});

for(const target of ['bootstrap','current'])test(`bootstrap recovery preserves a foreign ${target}`,async t=>{
 const f=await migrationFixture(t);assert.equal(interruptTransition(f,['--refresh-bootstrap'],'migration_router_published').status,73);
 const runtime=path.join(f.root,'.jhw-runtime');const selected=path.join(runtime,target);fs.renameSync(selected,`${selected}.fixture-original`);
 if(target==='bootstrap')fs.mkdirSync(selected,{mode:0o700});else fs.symlinkSync(f.current.observation.target,selected);
 const identity=fs.lstatSync(selected);await assert.rejects(f.run(['--refresh-bootstrap']));
 assert.equal(fs.lstatSync(selected).ino,identity.ino);assert.ok(fs.lstatSync(`${selected}.fixture-original`));
});
test('bootstrap refresh requires explicit Codex binding migration before live mutation',async t=>{
 const f=await migrationFixture(t);const config=path.join(f.home,'.codex/config.toml');fs.writeFileSync(config,fs.readFileSync(config,'utf8').replace(/^env_vars = .*\n/m,''));
 await assert.rejects(f.run(['--refresh-bootstrap']),{code:'DEPLOY_ARGUMENTS_INVALID',reason:'codex_config_migration_required'});
 assert.deepEqual(readActivation({repositoryRoot:f.root}),f.current);assert.deepEqual(contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap')),f.bootstrap);
});
test('bootstrap upgrade refuses missing successful activate receipt before changing root',async t=>{
 const f=await migrationFixture(t);const runtime=path.join(f.root,'.jhw-runtime');
 for(const name of fs.readdirSync(runtime).filter(name=>/^\.deploy\./.test(name))){const state=JSON.parse(fs.readFileSync(path.join(runtime,name,'state.json')));if(state.current?.activationId===f.current.activationId)fs.unlinkSync(path.join(runtime,name,'retention.json'));}
 await assert.rejects(f.run(['--refresh-bootstrap']));assert.deepEqual(readActivation({repositoryRoot:f.root}),f.current);assert.deepEqual(contentSnapshot(path.join(runtime,'bootstrap')),f.bootstrap);
});
test('legacy migration rollback rejects an orphan generation lease before root mutation',async t=>{
 const f=await migrationFixture(t);await f.run(['--refresh-bootstrap']);const current=readActivation({repositoryRoot:f.root});
 const runtime=path.join(f.root,'.jhw-runtime');const root=contentSnapshot(path.join(runtime,'bootstrap'));
 const lease=acquireLease(path.join(runtime,'v2/bootstraps',current.bootstrapId,'lease'),{shared:true});
 try{await assert.rejects(f.run(['--rollback']),{code:'DEPLOY_CONSUMERS_ACTIVE',reason:'orphan_generation_lease'});}finally{lease.close();}
 assert.deepEqual(readActivation({repositoryRoot:f.root}),current);assert.deepEqual(contentSnapshot(path.join(runtime,'bootstrap')),root);
 assert.equal((await f.run(['--rollback'])).releaseId,f.a.releaseId);
});
test('migration validation leaves published transaction pending when a consumer arrives',async t=>{
 const f=await migrationFixture(t);const phaseRunner=async options=>{await deploy.wiringPhase(options);if(options.phase==='validate')addConsumer(f);};
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--refresh-bootstrap'],phaseRunner}),{code:'DEPLOY_CONSUMERS_ACTIVE'});
 const current=readActivation({repositoryRoot:f.root});assert.equal(current.version,2);assert.ok((await f.run(['--status'])).recoveryPending>0);
 fs.rmSync(path.join(f.procRoot,'100'),{recursive:true});await f.run(['--refresh-bootstrap']);assert.deepEqual(readActivation({repositoryRoot:f.root}),current);assert.equal((await f.run(['--status'])).recoveryPending,0);
});
test('re-upgrade creates a new anchor and first activation while retaining the old anchor',async t=>{
 const f=await migrationFixture(t);await f.run(['--refresh-bootstrap']);const first=readActivation({repositoryRoot:f.root});
 const old=path.join(f.root,'.jhw-runtime/v2/migrations',first.migrationId);const bytes=contentSnapshot(old);
 await f.run(['--rollback']);await f.run(['--activate',f.b.releaseId]);await f.run(['--refresh-bootstrap']);const next=readActivation({repositoryRoot:f.root});
 assert.notEqual(next.activationId,first.activationId);assert.notEqual(next.migrationId,first.migrationId);assert.deepEqual(contentSnapshot(old),bytes);
});

for(const change of ['anchor-bytes','anchor-inode','owner-missing','owner-duplicate','receipt-missing'])test(`legacy rollback requires the original completed migration seal: ${change}`,async t=>{
 const f=await migrationFixture(t);await f.run(['--refresh-bootstrap']);
 const current=readActivation({repositoryRoot:f.root}),runtime=path.join(f.root,'.jhw-runtime');
 const root=contentSnapshot(path.join(runtime,'bootstrap')),home=contentSnapshot(f.home);
 const journals=path.join(runtime,'v2/journals');
 const owner=fs.readdirSync(journals).filter(name=>/^d-/.test(name)).find(name=>{
  const state=JSON.parse(fs.readFileSync(path.join(journals,name,'state.json')));
  return state.kind==='bootstrap-migration'&&state.operation==='upgrade'&&state.migrationId===current.migrationId;
 });
 assert.ok(owner);
 const anchor=path.join(runtime,'v2/migrations',current.migrationId,'anchor.json');
 if(change==='anchor-bytes')fs.appendFileSync(anchor,'\n');
 if(change==='anchor-inode'){const bytes=fs.readFileSync(anchor);fs.renameSync(anchor,`${anchor}.saved`);fs.writeFileSync(anchor,bytes,{mode:0o600});fs.renameSync(`${anchor}.saved`,path.join(runtime,'saved-anchor'));}
 if(change==='owner-missing')fs.renameSync(path.join(journals,owner),path.join(journals,`.saved-${owner}`));
 if(change==='owner-duplicate'){
  const duplicate=`d-${'e'.repeat(32)}`;fs.cpSync(path.join(journals,owner),path.join(journals,duplicate),{recursive:true});
  const receiptFile=path.join(journals,duplicate,'retention.json');const receipt=JSON.parse(fs.readFileSync(receiptFile));receipt.journal=duplicate;fs.writeFileSync(receiptFile,JSON.stringify(receipt)+'\n');
 }
 if(change==='receipt-missing')fs.renameSync(path.join(journals,owner,'retention.json'),path.join(runtime,'saved-retention'));
 await assert.rejects(f.run(['--rollback']));
 assert.deepEqual(readActivation({repositoryRoot:f.root}),current);assert.deepEqual(contentSnapshot(path.join(runtime,'bootstrap')),root);assert.deepEqual(contentSnapshot(f.home),home);
});

test('legacy rollback refuses changed anchor target even when copied receipt coordinates agree',async t=>{
 const f=fixture(t);host(f);const x=await f.run(['--prepare']);await f.run(['--activate',x.releaseId]);const older=readActivation({repositoryRoot:f.root});
 write(f.root,'mcp-server/src/index.ts','export const middle=2;');const a=await f.run(['--prepare']);await f.run(['--activate',a.releaseId]);
 write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');const b=await f.run(['--prepare']);await f.run(['--activate',b.releaseId]);await f.run(['--refresh-bootstrap']);
 const current=readActivation({repositoryRoot:f.root}),runtime=path.join(f.root,'.jhw-runtime');const root=contentSnapshot(path.join(runtime,'bootstrap'));
 const file=path.join(runtime,'v2/migrations',current.migrationId,'anchor.json'),anchor=JSON.parse(fs.readFileSync(file));
 anchor.legacyRollbackTarget=older;anchor.preMigrationCurrent.predecessorActivationId=older.activationId;anchor.legacyReceipt.previous=older;anchor.legacyReceipt.current=anchor.preMigrationCurrent;
 fs.writeFileSync(file,JSON.stringify(anchor)+'\n');
 await assert.rejects(f.run(['--rollback']));assert.deepEqual(readActivation({repositoryRoot:f.root}),current);assert.deepEqual(contentSnapshot(path.join(runtime,'bootstrap')),root);
});

test('v1 bridge activates before explicit refresh and rolls back through its anchor',async t=>{
 const baseline='75a50711661b547d303f53000d699a683785fa4d';const f=fixture(t,{legacyRevision:baseline});host(f);for(const p of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 const original=await f.run(['--prepare']);await f.run(['--activate',original.releaseId]);const originalReleaseA=readActivation({repositoryRoot:f.root}).releaseId;
 const legacyRelease=path.join(f.root,'.jhw-runtime/releases',originalReleaseA);
 const legacyFiles=contentSnapshot(path.join(f.root,'.jhw-runtime/activations'));
 const retainedWorker=fs.readFileSync(path.join(legacyRelease,'scripts/install-wiring.sh'));
 assert.deepEqual(retainedWorker,spawnSync('git',['show',`${baseline}:scripts/install-wiring.sh`],{cwd:path.dirname(source),maxBuffer:4*1024*1024}).stdout);
 f.useCurrentRuntime();
 write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 write(f.root,'mcp-server/src/index.ts','export const migrationBridge=2;');const candidate=await f.run(['--prepare']);await f.run(['--activate',candidate.releaseId]);
 const intermediateCurrent=readActivation({repositoryRoot:f.root});assert.equal(intermediateCurrent.version,undefined);
 const originalBootstrap=contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap'));
 const entrySource=path.join(f.root,'scripts/runtime-entry.mjs');const entryBytes=fs.readFileSync(entrySource);
 fs.appendFileSync(entrySource,'\n// unmatched migration installer\n');
 await assert.rejects(f.run(['--refresh-bootstrap']),{code:'DEPLOY_ARGUMENTS_INVALID',reason:'refresh_installer_mismatch'});
 assert.deepEqual(readActivation({repositoryRoot:f.root}),intermediateCurrent);assert.deepEqual(contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap')),originalBootstrap);
 fs.writeFileSync(entrySource,entryBytes);
 const intermediateCall=spawnSync(path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-entry'),['hook','--adapter','claude','--event','SessionEnd'],{input:'{}',encoding:'utf8',env:{...process.env,HOME:f.home},timeout:12000});
 assert.equal(intermediateCall.status,0,intermediateCall.stderr);
 const codex=path.join(f.home,'.codex/config.toml');write(f.home,'.codex/config.toml',fs.readFileSync(codex,'utf8').replace(/^env_vars = .*\n/m,''),0o600);
 assert.equal((await f.run(['--migrate-codex-config'])).code,'DEPLOY_CODEX_CONFIG_MIGRATED');
 const migrated=await f.run(['--refresh-bootstrap']);assert.equal(migrated.code,'DEPLOY_BOOTSTRAP_REFRESHED');
 const firstV2=readActivation({repositoryRoot:f.root});const firstManifest=JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime',firstV2.observation.target,'manifest.json')));
 assert.equal(firstManifest.priorCurrent,null);assert.equal(firstV2.predecessorActivationId,null);assert.match(firstV2.migrationId,/^m-[a-f0-9]{32}$/);
 const oldReader=spawnSync(process.execPath,['--input-type=module','-e',`const m=await import(${JSON.stringify(pathToFileURL(path.join(legacyRelease,'scripts/runtime-store.mjs')).href)});try{m.readActivation({repositoryRoot:${JSON.stringify(f.root)}});process.exit(9);}catch(e){process.stdout.write(e.code+'\\n');process.exit(1);}`],{encoding:'utf8',timeout:12000});
 assert.equal(oldReader.status,1);assert.equal(oldReader.stdout,'DEPLOY_ACTIVATION_INVALID\n');
 assert.deepEqual(contentSnapshot(path.join(f.root,'.jhw-runtime/activations')).filter(row=>legacyFiles.some(old=>old[0]===row[0])),legacyFiles);
 const beforeRefresh=contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap'));const homeBefore=contentSnapshot(f.home);
 assert.equal((await f.run(['--refresh-bootstrap'])).unchanged,true);assert.deepEqual(readActivation({repositoryRoot:f.root}),firstV2);
 assert.deepEqual(contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap')),beforeRefresh);assert.deepEqual(contentSnapshot(f.home),homeBefore);
 write(f.root,'mcp-server/src/index.ts','export const migrationBridge=3;');const next=await f.run(['--prepare']);await f.run(['--activate-compatible',next.releaseId]);
 assert.equal((await f.run(['--rollback'])).releaseId,firstV2.releaseId);
 const returned=readActivation({repositoryRoot:f.root});assert.equal(returned.activationId,firstV2.activationId);assert.equal(returned.migrationId,firstV2.migrationId);assert.equal(returned.predecessorActivationId,null);
 const stoppedLegacyRollback=await f.run(['--rollback']);assert.equal(stoppedLegacyRollback.releaseId,originalReleaseA);assert.equal(readActivation({repositoryRoot:f.root}).version,undefined);
 assert.deepEqual(contentSnapshot(path.join(f.root,'.jhw-runtime/bootstrap')),originalBootstrap);
});

test('explicit Codex config migration uses the current editor and retains exact journal evidence',async t=>{
 const f=fixture(t);host(f);for(const p of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);
 const config=path.join(f.home,'.codex/config.toml');const legacy=fs.readFileSync(config,'utf8').replace(/^env_vars = .*\n/m,'');write(f.home,'.codex/config.toml',legacy,0o600);
 const oldFd=fs.openSync(config,'r+');t.after(()=>fs.closeSync(oldFd));
 const before=fs.statSync(config,{bigint:true});const result=await f.run(['--migrate-codex-config']);
 assert.equal(result.code,'DEPLOY_CODEX_CONFIG_MIGRATED');assert.equal(result.changed,true);assert.equal(result.inventory.before.clear,true);assert.equal(result.inventory.after.clear,true);
 assert.equal(spawnSync(process.execPath,[path.join(f.root,'.jhw-runtime/releases',release.releaseId,'scripts/install-config.mjs'),'verify-codex-binding',config,path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-entry'),f.root,release.releaseId]).status,0);
 const journals=fs.readdirSync(path.join(f.root,'.jhw-runtime/v2/journals'));assert.equal(journals.length,1);
 const journal=path.join(f.root,'.jhw-runtime/v2/journals',journals[0]);const state=readRuntimeJournalV2({repositoryRoot:f.root,journalDirectory:journal}).state;
 assert.equal(state.kind,'codex-config');assert.equal(state.status,'complete');assert.equal(state.phase,'complete');assert.equal(state.outcome,'migrated');
 for(const name of ['state.json','before','after-copy',`${state.captures.source.name}/object`,`${state.captures.control.name}/state.json`])assert.equal(fs.statSync(path.join(journal,name)).mode&0o7777,0o600);
 const after=fs.statSync(config,{bigint:true});assert.notEqual(after.ino,before.ino);const retry=await f.run(['--migrate-codex-config']);assert.equal(retry.changed,false);const byteIdenticalAfter=fs.statSync(config,{bigint:true});assert.deepEqual({ino:byteIdenticalAfter.ino,mtimeNs:byteIdenticalAfter.mtimeNs},{ino:after.ino,mtimeNs:after.mtimeNs});
 fs.writeSync(oldFd,'# completed old FD write\n',0,'utf8');fs.fsyncSync(oldFd);
 fs.appendFileSync(config,'# normal user edit after migration\n');
 assert.equal((await f.run(['--status'])).recoveryPending,0);
 assert.equal((await f.run(['--migrate-codex-config'])).changed,false);
 assert.equal((await f.run(['--prepare'])).code,'DEPLOY_PREPARED');
});

async function stopCodexEditorAt(child,phase) {
 let listener;
 await new Promise((resolve,reject)=>{
  const onExit=(code,signal)=>reject(new Error(`editor exited before ${phase}: ${code??signal}`));child.once('exit',onExit);
  listener=async message=>{
   try {
    let stopped=false;
    for(let attempt=0;attempt<1000;attempt++) {
     if(/^State:\s+T/m.test(fs.readFileSync(`/proc/${child.pid}/status`,'utf8'))){stopped=true;break;}
     await new Promise(done=>setTimeout(done,1));
    }
    if(!stopped)throw new Error('editor checkpoint did not stop');
    if(message.phase===phase){child.off('exit',onExit);resolve();}else process.kill(child.pid,'SIGCONT');
   }catch(error){reject(error);}
  };child.on('message',listener);
 });
 return ()=>child.off('message',listener);
}

for(const boundary of ['quarantine_moved','foreign_restore_intent','foreign_restore_linked']) {
 test(`public Codex retry restores foreign capture after ${boundary} without completing migration`,async t=>{
  const f=fixture(t);host(f);for(const name of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(f.home,name),{recursive:true,mode:0o700});
  const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);
  const config=path.join(f.home,'.codex/config.toml');const before=fs.readFileSync(config,'utf8').replace(/^env_vars = .*\n/m,'');write(f.home,'.codex/config.toml',before,0o600);
  const journals=path.join(f.root,'.jhw-runtime/v2/journals');fs.mkdirSync(journals,{recursive:true,mode:0o700});
  const evidence=path.join(journals,'d-00000000000000000000000000000000');fs.mkdirSync(evidence,{mode:0o700});
  const args=[path.join(f.root,'.jhw-runtime/releases',release.releaseId,'scripts/install-config.mjs'),'migrate-codex-binding-transaction',config,path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-entry'),f.root,release.releaseId,evidence];
  const children=new Set();t.after(async()=>{for(const child of children){if(child.exitCode===null&&child.signalCode===null){const closed=once(child,'exit');child.kill('SIGKILL');await closed;}}});
  const start=()=>{const child=spawn(process.execPath,args,{stdio:['ignore','ignore','ignore','ipc']});children.add(child);child.once('exit',()=>children.delete(child));return child;};
  const child=start();const detach=await stopCodexEditorAt(child,'quarantine_intent');
  const replacement=write(f.home,'foreign-config','foreign public recovery\n',0o600);const foreign=fs.statSync(replacement,{bigint:true});fs.renameSync(replacement,config);
  detach();const moved=stopCodexEditorAt(child,'quarantine_moved');process.kill(child.pid,'SIGCONT');await moved;
  process.kill(child.pid,'SIGKILL');await once(child,'exit');
  if(boundary!=='quarantine_moved') {const retry=start();await stopCodexEditorAt(retry,boundary);process.kill(retry.pid,'SIGKILL');await once(retry,'exit');}
  assert.equal((await f.run(['--status'])).recoveryPending,1);
  await assert.rejects(f.run(['--migrate-codex-config']),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'codex_config_migration_pending'});
  const restored=fs.statSync(config,{bigint:true});assert.equal(restored.dev,foreign.dev);assert.equal(restored.ino,foreign.ino);
  assert.equal(fs.readFileSync(config,'utf8'),'foreign public recovery\n');
  const state=readRuntimeJournalV2({repositoryRoot:f.root,journalDirectory:evidence}).state;assert.equal(state.status,'pending');assert.equal(state.phase,'ambiguous');
  assert.equal(fs.readFileSync(path.join(evidence,'before'),'utf8'),before);
 });
}

test('Codex migration rejects a mismatched shared journal reader before mutation',async t=>{
 const f=fixture(t);host(f);for(const name of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(f.home,name),{recursive:true,mode:0o700});
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);
 const config=path.join(f.home,'.codex/config.toml');const legacy=fs.readFileSync(config,'utf8').replace(/^env_vars = .*\n/m,'');write(f.home,'.codex/config.toml',legacy,0o600);
 fs.appendFileSync(path.join(f.root,'scripts/runtime-prune.mjs'),'\n// changed reader version\n');
 await assert.rejects(f.run(['--migrate-codex-config']),{code:'DEPLOY_ARGUMENTS_INVALID',reason:'codex_editor_mismatch'});
 assert.equal(fs.readFileSync(config,'utf8'),legacy);
 assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/v2/journals')),false);
});

test('Codex migration refuses missing or foreign config without creating a replacement',async t=>{
 const f=fixture(t);host(f);for(const p of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);const config=path.join(f.home,'.codex/config.toml');
 fs.unlinkSync(config);await assert.rejects(f.run(['--migrate-codex-config']),{code:'DEPLOY_WIRING_CONFLICT',reason:'codex_owned_vector_required'});assert.equal(fs.existsSync(config),false);
 write(f.home,'.codex/config.toml','[mcp_servers.jhw-notion]\ncommand = "python"\nargs = []\n',0o600);
 await assert.rejects(f.run(['--migrate-codex-config']),{code:'DEPLOY_WIRING_CONFLICT',reason:'codex_owned_vector_required'});
 assert.equal(fs.readFileSync(config,'utf8'),'[mcp_servers.jhw-notion]\ncommand = "python"\nargs = []\n');
 const journalRoot=path.join(f.root,'.jhw-runtime/v2/journals');assert.equal(fs.existsSync(journalRoot)?fs.readdirSync(journalRoot).length:0,0);
});

test('pending Codex migration preserves reoccupation and blocks every other mutation',async t=>{
 const f=fixture(t);host(f);for(const p of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);write(f.root,'mcp-server/src/index.ts','export const next=1;');const next=await f.run(['--prepare']);
 const config=path.join(f.home,'.codex/config.toml');write(f.home,'.codex/config.toml',fs.readFileSync(config,'utf8').replace(/^env_vars = .*\n/m,''),0o600);
 const journals=path.join(f.root,'.jhw-runtime/v2/journals');fs.mkdirSync(journals,{recursive:true,mode:0o700});fs.chmodSync(path.join(f.root,'.jhw-runtime/v2'),0o700);fs.chmodSync(journals,0o700);
 const evidence=path.join(journals,'d-00000000000000000000000000000000');fs.mkdirSync(evidence,{mode:0o700});
 const editor=path.join(f.root,'.jhw-runtime/releases',release.releaseId,'scripts/install-config.mjs');const child=spawn(process.execPath,[editor,'migrate-codex-binding-transaction',config,path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-entry'),f.root,release.releaseId,evidence],{stdio:['ignore','ignore','ignore','ipc']});
 await new Promise((resolve,reject)=>{child.once('exit',(code,signal)=>reject(new Error(`editor exited ${code??signal}`)));child.on('message',async message=>{for(let attempt=0;attempt<1000;attempt++){try{if(/^State:\s+T/m.test(fs.readFileSync(`/proc/${child.pid}/status`,'utf8')))break;}catch{return reject(new Error('editor exited before stop'));}await new Promise(done=>setTimeout(done,1));}if(message?.phase==='quarantined')resolve();else process.kill(child.pid,'SIGCONT');});});
 const foreign='model = "foreign-reoccupied"\n';write(f.home,'.codex/config.toml',foreign,0o600);process.kill(child.pid,'SIGCONT');await once(child,'exit');
 assert.equal(readRuntimeJournalV2({repositoryRoot:f.root,journalDirectory:evidence}).state.phase,'ambiguous');assert.equal(fs.readFileSync(config,'utf8'),foreign);
 assert.equal((await f.run(['--status'])).recoveryPending,1);
 await assert.rejects(f.run(['--migrate-codex-config']),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'codex_config_migration_pending'});
 await assert.rejects(f.run(['--activate',next.releaseId]),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_journal_pending'});
 await assert.rejects(f.run(['--activate-compatible',next.releaseId]),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_journal_pending'});
 await assert.rejects(f.run(['--rollback']),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_journal_pending'});
 await assert.rejects(f.run(['--prepare']),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_journal_pending'});
 await assert.rejects(f.run(['--prune']),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'pair_journal_pending'});
 assert.equal(fs.readFileSync(config,'utf8'),foreign);assert.equal(readActivation({repositoryRoot:f.root}).releaseId,release.releaseId);
});

test('successful deployment writes an additive retention receipt without changing state schema',async t=>{
 const f=fixture(t);host(f);const release=await f.run(['--prepare']);const result=await f.run(['--activate',release.releaseId]);assert.equal(result.warnings,undefined);
 const runtime=path.join(f.root,'.jhw-runtime');const journal=fs.readdirSync(runtime).find(name=>/^\.deploy\.[a-f0-9]{32}$/.test(name));
 const state=JSON.parse(fs.readFileSync(path.join(runtime,journal,'state.json')));assert.equal(state.status,'complete');assert.equal(state.phase,'complete');
 const receipt=JSON.parse(fs.readFileSync(path.join(runtime,journal,'retention.json')));assert.equal(receipt.version,1);assert.equal(receipt.sequence,1);assert.equal(receipt.journal,journal);assert.equal(receipt.previous,null);
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runtime,'.retention-sequence.v1.json'))),{version:1,sequence:1});
});

test('retention evidence failure is a bounded warning and does not reverse deployment success',async t=>{
 const f=fixture(t);host(f);const first=await f.run(['--prepare']);await f.run(['--activate',first.releaseId]);
 write(f.root,'mcp-server/src/index.ts','export const retentionWarning=1;');const second=await f.run(['--prepare']);write(f.root,'.jhw-runtime/.retention-sequence.v1.json','{"version":1,"sequence":"corrupt"}\n',0o600);
 const result=await f.run(['--activate',second.releaseId]);assert.equal(result.code,'DEPLOY_ACTIVATED');assert.deepEqual(result.warnings,['retention_receipt_unavailable']);assert.equal(readActivation({repositoryRoot:f.root}).releaseId,second.releaseId);
});

test('prune dry-run is lock-free while apply keeps inventory and both lease gates',async t=>{
 const f=fixture(t);await f.run(['--prepare']);const runtime=path.join(f.root,'.jhw-runtime');const before=fs.readdirSync(runtime).sort();addConsumer(f);
 const plan=await f.run(['--prune']);assert.equal(plan.code,'DEPLOY_PRUNE_PLAN');assert.equal(plan.dryRun,true);assert.deepEqual(fs.readdirSync(runtime).sort(),before);
 await assert.rejects(f.run(['--prune','--apply']),{code:'DEPLOY_CONSUMERS_ACTIVE'});
 fs.rmSync(path.join(f.procRoot,'100'),{recursive:true});const shared=acquireLease(path.join(runtime,'admission.lock'),{shared:true,create:true});
 try{await assert.rejects(f.run(['--prune','--apply']),{code:'DEPLOY_LOCK_CONTENDED'});}finally{shared.close();}
 const applied=await f.run(['--prune','--apply']);assert.equal(applied.code,'DEPLOY_PRUNED');assert.equal(applied.inventory.before.clear,true);assert.equal(applied.inventory.after.clear,true);
});


test('owned legacy MCP and exact launcher migrate; foreign hook launcher refuses and retains evidence',async t=>{
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.claude'),{mode:0o700});write(f.root,'mcp-server/dist/index.js','old');fs.symlinkSync(path.join(f.root,'scripts/jhw-control-hook'),path.join(f.home,'.local/bin/jhw-control-hook'));
 write(f.home,'.claude.json',JSON.stringify({foreign:{keep:true},mcpServers:{'jhw-notion':{command:'node',args:[path.join(f.root,'mcp-server/dist/index.js')]}}}),0o600);
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home,'.claude.json'))).foreign,{keep:true});assert.equal(fs.readlinkSync(path.join(f.home,'.local/bin/jhw-control-hook')),path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-hook'));
 const g=fixture(t);host(g);fs.symlinkSync('/foreign/launcher',path.join(g.home,'.local/bin/jhw-control-hook'));const r=await g.run(['--prepare']);await assert.rejects(g.run(['--activate',r.releaseId]),{code:'DEPLOY_WIRING_CONFLICT',reason:'hook_link'});assert.equal(fs.readlinkSync(path.join(g.home,'.local/bin/jhw-control-hook')),'/foreign/launcher');const status=await g.run(['--status']);assert.equal(status.recoveryPending,0);
});

// Every destination class install_wiring refuses must be refused by the
// read-only plan before any journal, bootstrap, pointer, or HOME mutation.
// Each occupant returns the single decoy path whose removal must suffice, or
// a function that undoes exactly the occupied state.
const foreignDestinations = [
 ['control_host', 'missing-host', (h,f)=>{fs.unlinkSync(path.join(h,'.local/bin/jhw-control-host'));return ()=>host(f);}],
 ['control_host', 'host-contract', (h,f)=>{host(f,{version:6});return ()=>host(f);}],
 ['tui_root', 'claude-root-link', h=>{const real=path.join(path.dirname(h),'claude-real');fs.mkdirSync(real,{mode:0o700});fs.symlinkSync(real,path.join(h,'.claude'));return '.claude';}],
 ['tui_root', 'codex-root-link', h=>{const real=path.join(path.dirname(h),'codex-real');fs.mkdirSync(real,{mode:0o700});fs.symlinkSync(real,path.join(h,'.codex'));return '.codex';}],
 ['pending_transaction', 'codex-hook-txn', h=>{fs.mkdirSync(path.join(h,'.codex/.hooks.json.jhw-txn.abc123'),{recursive:true,mode:0o700});return '.codex/.hooks.json.jhw-txn.abc123';}],
 ['pending_transaction', 'claude-hook-txn', h=>{fs.mkdirSync(path.join(h,'.claude/.settings.json.jhw-txn.abc123'),{recursive:true,mode:0o700});return '.claude/.settings.json.jhw-txn.abc123';}],
 ['pending_transaction', 'launcher-txn', h=>{fs.mkdirSync(path.join(h,'.local/bin/.jhw-control-hook-link-txn.abc123'),{mode:0o700});return '.local/bin/.jhw-control-hook-link-txn.abc123';}],
 ['pending_transaction', 'codex-legacy-txn', (h,f)=>{fs.mkdirSync(path.join(h,'.codex/commands/.jhw-control-hook-link-txn.abc123'),{recursive:true,mode:0o700});fs.symlinkSync(path.join(f.root,'.jhw-runtime/current/skills/claude'),path.join(h,'.codex/commands/jhw'));
  // Removing an owned legacy link resolves current/, which a first activation has not published yet.
  return ()=>{fs.rmdirSync(path.join(h,'.codex/commands/.jhw-control-hook-link-txn.abc123'));fs.unlinkSync(path.join(h,'.codex/commands/jhw'));};}],
 ['pending_transaction', 'codex-commands-txn-without-link', h=>{fs.mkdirSync(path.join(h,'.codex/commands/.jhw-control-hook-link-txn.abc123'),{recursive:true,mode:0o700});return '.codex/commands/.jhw-control-hook-link-txn.abc123';}],
 ['unsafe_parent', 'launcher-parent-link', (h,f)=>{const bin=path.join(h,'.local/bin'),real=path.join(path.dirname(h),'bin-real');fs.renameSync(bin,real);fs.symlinkSync(real,bin);fs.symlinkSync(path.join(f.root,'scripts/jhw-control-hook'),path.join(real,'jhw-control-hook'));return ()=>{fs.unlinkSync(bin);fs.renameSync(real,bin);};}],
 ['parent_unusable', 'codex-skills-file', h=>{write(h,'.codex/skills','foreign');return '.codex/skills';}],
 ['parent_unusable', 'claude-commands-file', h=>{write(h,'.claude/commands','foreign');return '.claude/commands';}],
 ['parent_unusable', 'codex-prompts-readonly', h=>{fs.mkdirSync(path.join(h,'.codex/prompts'),{recursive:true,mode:0o700});fs.chmodSync(path.join(h,'.codex/prompts'),0o555);return '.codex/prompts';}],
 ['plan_unverified', 'unreadable-mcp-config', h=>{fs.mkdirSync(path.join(h,'.claude'),{mode:0o700});write(h,'.claude.json','{}',0o600);fs.chmodSync(path.join(h,'.claude.json'),0);return ()=>fs.chmodSync(path.join(h,'.claude.json'),0o600);}],
 ['control_link', 'cli', h=>{fs.symlinkSync('/foreign/control',path.join(h,'.local/bin/jhw-control'));return '.local/bin/jhw-control';}],
 ['hook_link', 'hook', h=>{write(h,'.local/bin/jhw-control-hook','#!/bin/sh\n',0o755);return '.local/bin/jhw-control-hook';}],
 ['command_dir', 'claude', h=>{fs.mkdirSync(path.join(h,'.claude/commands/jhw'),{recursive:true,mode:0o700});write(h,'.claude/commands/jhw/marker','foreign');return '.claude/commands/jhw';}],
 ['command_dir', 'gemini', h=>{fs.mkdirSync(path.join(h,'.gemini/commands'),{recursive:true});fs.symlinkSync('/foreign/commands',path.join(h,'.gemini/commands/jhw'));return '.gemini/commands/jhw';}],
 ['command_dir', 'opencode', h=>{write(h,'.config/opencode/skills/jhw','foreign');return '.config/opencode/skills/jhw';}],
 ['command_dir', 'codex-legacy', h=>{fs.mkdirSync(path.join(h,'.codex'),{mode:0o700});write(h,'.codex/commands/jhw','foreign');return '.codex/commands/jhw';}],
 ['skill_link', 'codex-skill', h=>{fs.mkdirSync(path.join(h,'.codex'),{mode:0o700});fs.mkdirSync(path.join(h,'.codex/skills/jhw-task'),{recursive:true});return '.codex/skills/jhw-task';}],
 ['prompt_link', 'codex-prompt', h=>{fs.mkdirSync(path.join(h,'.codex/prompts'),{recursive:true,mode:0o700});fs.symlinkSync('/foreign/task.md',path.join(h,'.codex/prompts/task.md'));return '.codex/prompts/task.md';}],
 ['mcp_entry', 'claude-mcp', h=>{fs.mkdirSync(path.join(h,'.claude'),{mode:0o700});write(h,'.claude.json','{"mcpServers":{"jhw-notion":{"command":"node","args":["/foreign/index.js"]}}}',0o600);return '.claude.json';}],
 ['mcp_entry', 'gemini-mcp', h=>{write(h,'.gemini/settings.json','{"mcpServers":{"jhw-notion":{"command":"python","args":[]}}}',0o600);return '.gemini/settings.json';}],
 ['mcp_entry', 'opencode-mcp', h=>{write(h,'.config/opencode/opencode.json','{"mcp":{"jhw-notion":{"type":"remote"}}}',0o600);return '.config/opencode/opencode.json';}],
 ['mcp_entry', 'codex-mcp', h=>{fs.mkdirSync(path.join(h,'.codex'),{mode:0o700});write(h,'.codex/config.toml','[mcp_servers.jhw-notion]\ncommand = "python"\nargs = []\n',0o600);return '.codex/config.toml';}],
 ['hook_config', 'claude-hooks', h=>{fs.mkdirSync(path.join(h,'.claude'),{mode:0o700});fs.symlinkSync('/foreign/settings.json',path.join(h,'.claude/settings.json'));return '.claude/settings.json';}],
 ['hook_config', 'codex-hooks', h=>{fs.mkdirSync(path.join(h,'.codex/hooks.json'),{recursive:true,mode:0o700});return '.codex/hooks.json';}],
];
for (const [reason, label, occupy] of foreignDestinations) {
 test(`first activation plan refuses foreign ${label} destination with zero mutation`, async t => {
  const f=fixture(t);host(f);const decoy=occupy(f.home,f);
  const runtime=path.join(f.root,'.jhw-runtime');
  const release=await f.run(['--prepare']);
  const runtimeBefore=fs.readdirSync(runtime).sort();
  const home=homeObservation(f.home);const phases=[];
  await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:async ({phase})=>{phases.push(phase);}}),{code:'DEPLOY_WIRING_CONFLICT',reason});
  assert.deepEqual(phases,[]);
  assert.deepEqual(homeObservation(f.home),home);
  assert.deepEqual(fs.readdirSync(runtime).filter(name=>name.startsWith('.deploy.')),[]);
  assert.deepEqual(fs.readdirSync(runtime).filter(name=>!name.endsWith('.lock')).sort(),runtimeBefore.filter(name=>!name.endsWith('.lock')));
  for(const name of ['current','bootstrap','wiring.json'])assert.equal(fs.existsSync(path.join(runtime,name)),false,name);
  const status=await f.run(['--status']);assert.equal(status.releaseId,null);assert.equal(status.recoveryPending,0);
  // Removing only the decoy must suffice: the refusal left no residue.
  if(typeof decoy==='function')decoy();else fs.rmSync(path.join(f.home,decoy),{recursive:true,force:true});
  const activated=await f.run(['--activate',release.releaseId]);
  assert.equal(activated.code,'DEPLOY_ACTIVATED');assert.equal(activated.releaseId,release.releaseId);
 });
}
test('first activation plan timeout is unverified and leaves zero mutation', async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex'])fs.mkdirSync(path.join(f.home,p),{mode:0o700});
 const runtime=path.join(f.root,'.jhw-runtime');const release=await f.run(['--prepare']);const home=homeObservation(f.home);
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],planTimeoutMs:1}),{code:'DEPLOY_WIRING_CONFLICT',reason:'plan_unverified'});
 assert.deepEqual(homeObservation(f.home),home);
 assert.deepEqual(fs.readdirSync(runtime).filter(name=>name.startsWith('.deploy.')||['current','bootstrap','wiring.json'].includes(name)),[]);
 assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATED');
});
// Type, link target, bytes, and mode of every HOME entry; restore may change
// directory mtimes and inode numbers of restored entries, so those are omitted.
const homeShape = home => homeObservation(home).map(({name,mode,content})=>({name,mode,content}));
function assertFirstActivationRolledBack(f, shape) {
 const runtime=path.join(f.root,'.jhw-runtime');
 assert.equal(fs.existsSync(path.join(runtime,'current')),false);assert.equal(fs.existsSync(path.join(runtime,'wiring.json')),false);
 const journals=fs.readdirSync(runtime).filter(name=>name.startsWith('.deploy.')).map(name=>JSON.parse(fs.readFileSync(path.join(runtime,name,'state.json'))));
 const owners=path.join(runtime,'v2/journals');
 if(fs.existsSync(owners))for(const name of fs.readdirSync(owners).filter(name=>/^d-/.test(name))){
  const directory=path.join(owners,name),state=JSON.parse(fs.readFileSync(path.join(directory,'state.json')));
  if(state.kind==='initial-install')journals.push(JSON.parse(fs.readFileSync(path.join(directory,'wiring/state.json'))));
 }
 assert.deepEqual(journals.map(state=>[state.status,state.phase]),[['complete','wire_rolled_back']]);
 assert.deepEqual(homeShape(f.home),shape);
}
const lateWireFailures = [
 ['home-not-writable', h=>{fs.mkdirSync(path.join(h,'.claude'),{mode:0o700});fs.mkdirSync(path.join(h,'.codex'),{mode:0o700});fs.chmodSync(h,0o500);}, h=>fs.chmodSync(h,0o700)],
 ['gemini-not-writable', (h,f)=>{fs.mkdirSync(path.join(h,'.gemini/commands'),{recursive:true});fs.chmodSync(path.join(h,'.gemini/commands'),0o700);fs.symlinkSync(path.join(f.root,'.jhw-runtime/current/skills/claude'),path.join(h,'.gemini/commands/jhw'));fs.chmodSync(path.join(h,'.gemini'),0o555);}, h=>fs.chmodSync(path.join(h,'.gemini'),0o700)],
];
for (const [label, occupy, fix] of lateWireFailures) {
 test(`first activation late wire failure (${label}) restores HOME before any pointer`, async t => {
  const f=fixture(t);host(f);const release=await f.run(['--prepare']);occupy(f.home,f);
  try {
  const shape=homeShape(f.home);
  await assert.rejects(f.run(['--activate',release.releaseId]),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});
  assertFirstActivationRolledBack(f,shape);
  const status=await f.run(['--status']);assert.equal(status.releaseId,null);assert.equal(status.recoveryPending,0);
  // The inert bootstrap installed before wire is reused unchanged by the retry.
  const bootstrap=fs.statSync(path.join(f.root,'.jhw-runtime/bootstrap')).ino;
  fix(f.home);
  assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATED');
  assert.equal(fs.statSync(path.join(f.root,'.jhw-runtime/bootstrap')).ino,bootstrap);
  assert.deepEqual(fs.readdirSync(path.join(f.root,'.jhw-runtime')).filter(name=>name.startsWith('.bootstrap.')),[]);
  } finally {fix(f.home);}
 });
}
test('first activation refuses an unsearchable destination directory at preimage capture', async t => {
 const f=fixture(t);host(f);const release=await f.run(['--prepare']);
 fs.mkdirSync(path.join(f.home,'.codex/skills'),{recursive:true,mode:0o700});const shape=homeShape(f.home);fs.chmodSync(path.join(f.home,'.codex/skills'),0o600);
 try{await assert.rejects(f.run(['--activate',release.releaseId]),{code:'DEPLOY_FAILED'});}finally{fs.chmodSync(path.join(f.home,'.codex/skills'),0o700);}
 assert.deepEqual(homeShape(f.home),shape);assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/current')),false);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
test('first activation rolls back hooks, MCP, links, and launcher migration after a late wire failure', async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex','.gemini'])fs.mkdirSync(path.join(f.home,p),{mode:0o700});
 fs.symlinkSync(path.join(f.root,'scripts/jhw-control-hook'),path.join(f.home,'.local/bin/jhw-control-hook'));
 write(f.home,'.claude/settings.json','{"hooks":{}}\n',0o600);
 const release=await f.run(['--prepare']);const shape=homeShape(f.home);const hooks=path.join(f.home,'.codex/hooks.json');let wired=false;
 // A foreign Codex hooks object appears only while wire runs, so every earlier wire mutation must be undone.
 const phaseRunner=async options=>{
  if(options.phase!=='wire')return deploy.wiringPhase(options);
  fs.mkdirSync(hooks,{mode:0o700});
  try{return await deploy.wiringPhase(options);}finally{wired=fs.existsSync(path.join(f.home,'.claude.json'));fs.rmdirSync(hooks);}
 };
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner}),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});
 assert.equal(wired,true);
 assertFirstActivationRolledBack(f,shape);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
 assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATED');
 assert.equal(fs.readlinkSync(path.join(f.home,'.local/bin/jhw-control-hook')),path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-hook'));
});
// Wire with a foreign Codex hooks object present only while wire runs: every
// earlier wire mutation (links, MCP, Claude hooks) must then be undone.
const lateCodexHookFailure = (f, {beforeRestore}={}) => async options => {
 const hooks=path.join(f.home,'.codex/hooks.json');
 if(options.phase!=='wire')return deploy.wiringPhase(options);
 fs.mkdirSync(hooks,{mode:0o700});
 try{return await deploy.wiringPhase(options);}finally{fs.rmdirSync(hooks);beforeRestore?.();}
};
// A preimage under the 2 MiB bound whose registration pretty-prints past it
// must still be recognised as this deployment's output and restored.
for(const generation of [1,2])test(`first activation rollback restores an MCP config that registration grew past 2 MiB (generation ${generation})`, async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex'])fs.mkdirSync(path.join(f.home,p),{mode:0o700});
 if(generation===2)write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const compact=JSON.stringify({padding:Array.from({length:300000},()=>[1])});
 assert.ok(compact.length<2*1024*1024);
 write(f.home,'.claude.json',compact,0o600);
 const release=await f.run(['--prepare']);const shape=homeShape(f.home);let wiredSize;
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:lateCodexHookFailure(f,{beforeRestore:()=>{wiredSize=fs.statSync(path.join(f.home,'.claude.json')).size;}})}),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});
 assert.ok(wiredSize>2*1024*1024);
 assertFirstActivationRolledBack(f,shape);
 assert.equal(fs.readFileSync(path.join(f.home,'.claude.json'),'utf8'),compact);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// An entry already equal to its preimage needs no editor replay, so an
// unusable editor at restore time cannot fail an otherwise complete rollback.
test('first activation rollback does not replay the editor for entries already at their preimage', async t => {
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.claude'),{mode:0o700});write(f.home,'.claude.json','{"other":1}\n',0o600);
 const release=await f.run(['--prepare']);const shape=homeShape(f.home);
 const editor=path.join(f.root,'.jhw-runtime/releases',release.releaseId,'scripts/install-config.mjs');const mode=fs.statSync(editor).mode&0o7777;
 // Wire fails before any HOME write; the editor becomes untrusted before the restore.
 const phaseRunner=async ({phase})=>{if(phase==='wire')throw new Error('injected wire failure');if(phase==='rollback')fs.chmodSync(editor,0o666);};
 try {await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner}),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});}
 finally {fs.chmodSync(editor,mode);}
 assertFirstActivationRolledBack(f,shape);
});
test('first activation rollback restores Codex config and preserves every pre-existing editor backup', async t => {
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.codex'),{mode:0o700});
 const config=path.join(f.home,'.codex/config.toml');write(f.home,'.codex/config.toml','[other]\nkey = 1\n',0o600);
 const old=['20200101000000','20210101000000','20220101000000'].map((stamp,index)=>`config.toml.bak.jhw-notion.${stamp}.0000000${index}-0000-4000-8000-000000000000`);
 for(const name of old)write(f.home,`.codex/${name}`,`backup ${name}\n`,0o600);
 const release=await f.run(['--prepare']);const shape=homeShape(f.home);
 let wiredBackups;const countBackups=()=>{wiredBackups=fs.readdirSync(path.join(f.home,'.codex')).filter(name=>name.startsWith('config.toml.bak.')).length;};
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:lateCodexHookFailure(f,{beforeRestore:countBackups})}),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});
 assert.equal(wiredBackups,4);
 assertFirstActivationRolledBack(f,shape);
 assert.deepEqual(fs.readdirSync(path.join(f.home,'.codex')).filter(name=>name.startsWith('config.toml.bak.')).sort(),old);
 for(const name of old)assert.equal(fs.readFileSync(path.join(f.home,'.codex',name),'utf8'),`backup ${name}\n`);
 assert.equal(fs.readFileSync(config,'utf8'),'[other]\nkey = 1\n');
});
test('first activation removes an owned legacy Codex commands link before current is published', async t => {
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.codex/commands'),{recursive:true,mode:0o700});
 fs.symlinkSync(path.join(f.root,'.jhw-runtime/current/skills/claude'),path.join(f.home,'.codex/commands/jhw'));
 const release=await f.run(['--prepare']);
 assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATED');
 assert.deepEqual(fs.readdirSync(path.join(f.home,'.codex/commands')),[]);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
test('first activation rollback fails closed when a wire helper rollback step fails', async t => {
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.claude'),{mode:0o700});
 const release=await f.run(['--prepare']);const bin=path.join(f.home,'.local/bin');fs.chmodSync(f.home,0o500);
 try {
  // The launcher removal transaction cannot allocate while bin is read-only; the driver restore could.
  const phaseRunner=async options=>{
   if(options.phase!=='rollback')return deploy.wiringPhase(options);
   fs.chmodSync(bin,0o500);try{return await deploy.wiringPhase(options);}finally{fs.chmodSync(bin,0o700);}
  };
  await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'wire_rollback_failed'});
  assert.equal((await f.run(['--status'])).recoveryPending,1);
 } finally {fs.chmodSync(f.home,0o700);}
});
test('first activation rollback fails closed when a wire transaction artifact remains', async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex'])fs.mkdirSync(path.join(f.home,p),{mode:0o700});
 const release=await f.run(['--prepare']);const leftover=path.join(f.home,'.codex/commands/.jhw-control-hook-link-txn.abc123');
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:lateCodexHookFailure(f,{beforeRestore:()=>fs.mkdirSync(leftover,{recursive:true,mode:0o700})})}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'wire_rollback_failed'});
 assert.equal(fs.existsSync(leftover),true);assert.equal((await f.run(['--status'])).recoveryPending,1);
});
test('first activation restore never follows a symlink swapped in between inspection and read', async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex'])fs.mkdirSync(path.join(f.home,p),{mode:0o700});
 const release=await f.run(['--prepare']);const config=path.join(f.home,'.claude.json');const outside=path.join(path.dirname(f.home),'outside.json');
 // Swap the wired config for a symlink to identical bytes at the moment restore reads it.
 let armed=false;const realOpen=fs.openSync,realRead=fs.readFileSync;
 const swap=name=>{if(armed&&typeof name==='string'&&name.endsWith('/.claude.json')){armed=false;fs.renameSync(config,outside);fs.symlinkSync(outside,config);}};
 fs.openSync=function(name,...rest){swap(name);return realOpen.call(this,name,...rest);};
 fs.readFileSync=function(name,...rest){swap(name);return realRead.call(this,name,...rest);};
 try {
  await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:lateCodexHookFailure(f,{beforeRestore:()=>{armed=true;}})}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'wire_rollback_failed'});
 } finally {fs.openSync=realOpen;fs.readFileSync=realRead;}
 assert.equal(armed,false);assert.equal(fs.readlinkSync(config),outside);assert.equal(fs.existsSync(outside),true);
});
test('first activation restore never deletes an object swapped in before a destructive step', async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex'])fs.mkdirSync(path.join(f.home,p),{mode:0o700});
 const release=await f.run(['--prepare']);const control=path.join(f.home,'.local/bin/jhw-control');
 // Replace the verified wired link with a foreign one at the moment restore removes or moves it.
 let armed=false;const realUnlink=fs.unlinkSync,realRename=fs.renameSync,realSymlink=fs.symlinkSync;
 const swap=name=>{if(armed&&typeof name==='string'&&name.endsWith('/jhw-control')){armed=false;realUnlink(control);realSymlink('/foreign/control',control);}};
 fs.unlinkSync=function(name,...rest){swap(name);return realUnlink.call(this,name,...rest);};
 fs.renameSync=function(name,...rest){swap(name);return realRename.call(this,name,...rest);};
 try {
  await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:lateCodexHookFailure(f,{beforeRestore:()=>{armed=true;}})}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'wire_rollback_failed'});
 } finally {fs.unlinkSync=realUnlink;fs.renameSync=realRename;}
 assert.equal(armed,false);assert.equal(fs.readlinkSync(control),'/foreign/control');
 assert.equal((await f.run(['--status'])).recoveryPending,1);
});
test('owned-link removal accepts the unpublished managed skill root only for command directories', async t => {
 const f=fixture(t);const skills=path.join(f.root,'.jhw-runtime/current/skills/claude');
 const remove=relative=>{
  const link=path.join(f.home,relative);fs.mkdirSync(path.dirname(link),{recursive:true,mode:0o700});fs.chmodSync(path.dirname(link),0o700);fs.symlinkSync(skills,link);
  const transaction=path.join(path.dirname(link),'.jhw-control-hook-link-txn.test01');fs.mkdirSync(transaction,{mode:0o700});
  const result=spawnSync(process.execPath,[path.join(f.root,'scripts/install-config.mjs'),'remove-control-hook-link-transaction',link,skills,f.root,transaction],{env:{...process.env,HOME:f.home},stdio:'ignore'});
  return {status:result.status,link};
 };
 const command=remove('.codex/commands/jhw');assert.equal(command.status,0);assert.equal(fs.existsSync(command.link)||fs.lstatSync(path.dirname(command.link)).isDirectory()&&fs.readdirSync(path.dirname(command.link)).includes('jhw'),false);
 const control=remove('.local/bin/jhw-control');assert.notEqual(control.status,0);assert.equal(fs.readlinkSync(control.link),skills);
});
test('first activation keeps a pending journal when a wired destination is replaced by a foreign object', async t => {
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.claude'),{mode:0o700});
 const release=await f.run(['--prepare']);const control=path.join(f.home,'.local/bin/jhw-control');fs.chmodSync(f.home,0o500);
 try {
 const phaseRunner=async options=>{
  if(options.phase!=='wire')return deploy.wiringPhase(options);
  try{return await deploy.wiringPhase(options);}finally{fs.unlinkSync(control);fs.symlinkSync('/foreign/control',control);}
 };
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'wire_rollback_failed'});
 assert.equal(fs.readlinkSync(control),'/foreign/control');
 assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/current')),false);
 const runtime=path.join(f.root,'.jhw-runtime');
 const states=fs.readdirSync(runtime).filter(name=>name.startsWith('.deploy.')).map(name=>JSON.parse(fs.readFileSync(path.join(runtime,name,'state.json'))));
 assert.deepEqual(states.map(state=>[state.status,state.phase]),[['pending','wire_rollback_failed']]);
 assert.equal((await f.run(['--status'])).recoveryPending,1);
 await assert.rejects(f.run(['--activate',release.releaseId]),{code:'DEPLOY_RECOVERY_REQUIRED'});
 } finally {fs.chmodSync(f.home,0o700);}
});
test('first activation plan accepts destinations already exactly owned by this checkout', async t => {
 const f=fixture(t);host(f);for(const p of ['.claude/commands','.gemini','.codex/skills','.codex/prompts','.config/opencode'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 const runtime=path.join(f.root,'.jhw-runtime');
 fs.symlinkSync(path.join(runtime,'bootstrap/jhw-runtime-control'),path.join(f.home,'.local/bin/jhw-control'));
 fs.symlinkSync(path.join(f.root,'scripts/jhw-control-hook'),path.join(f.home,'.local/bin/jhw-control-hook'));
 fs.symlinkSync(path.join(runtime,'current/skills/claude'),path.join(f.home,'.claude/commands/jhw'));
 fs.symlinkSync(path.join(runtime,'current/skills/codex/jhw-task'),path.join(f.home,'.codex/skills/jhw-task'));
 fs.symlinkSync(path.join(runtime,'current/skills/claude/task.md'),path.join(f.home,'.codex/prompts/task.md'));
 write(f.root,'mcp-server/dist/index.js','old');
 write(f.home,'.claude.json',JSON.stringify({mcpServers:{'jhw-notion':{command:'node',args:[path.join(f.root,'mcp-server/dist/index.js')]}}}),0o600);
 const release=await f.run(['--prepare']);
 const activated=await f.run(['--activate',release.releaseId]);
 assert.equal(activated.code,'DEPLOY_ACTIVATED');
 assert.equal(fs.readlinkSync(path.join(f.home,'.local/bin/jhw-control-hook')),path.join(runtime,'bootstrap/jhw-runtime-hook'));
 assert.equal(fs.readlinkSync(path.join(f.home,'.codex/skills/jhw-task')),path.join(runtime,'current/skills/codex/jhw-task'));
});

test('second inventory runs after both real leases and refuses a racing consumer before publication',async t=>{
 const f=fixture(t);const release=await f.run(['--prepare']);const original=fs.openSync;let added=false;
 fs.openSync=function(name,...args){const fd=original.call(this,name,...args);if(!added&&String(name).endsWith('/admission.lock')){added=true;addConsumer(f);}return fd;};
 try{await assert.rejects(f.run(['--activate',release.releaseId]),{code:'DEPLOY_CONSUMERS_ACTIVE'});}finally{fs.openSync=original;}
 assert.equal(added,true);assert.equal(readActivation({repositoryRoot:f.root}),null);assert.deepEqual(fs.readdirSync(f.home),[]);
});
test('validation opens admission while deployment remains serialized; failed reacquisition preserves pending state',async t=>{
 const f=fixture(t);host(f);const release=await f.run(['--prepare']);let shared;const phases=[];
 try{await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:async options=>{
   phases.push(options.phase);
   assert.throws(()=>acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock')),{code:'DEPLOY_LOCK_CONTENDED'});
   if(options.phase==='validate'){const writer=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'));writer.close();shared=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true});}
   else assert.throws(()=>acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true}),{code:'DEPLOY_LOCK_CONTENDED'});
 }}),{code:'DEPLOY_RECOVERY_REQUIRED'});}finally{shared?.close();}
 assert.deepEqual(phases,['wire','validate']);assert.equal(readActivation({repositoryRoot:f.root}).releaseId,release.releaseId);assert.equal((await f.run(['--status'])).recoveryPending,1);
});
test('later validation failure retains evidence and explicit gated rollback restores only its predecessor', async t => {
  const f = fixture(t);
  host(f);
  const first = await f.run(['--prepare']);
  await f.run(['--activate', first.releaseId]);
  write(f.root, 'mcp-server/src/index.ts', 'export const changed=1;');
  const bootstrapBefore = fs.readFileSync(path.join(f.root, '.jhw-runtime/bootstrap/manifest.json'));
  fs.appendFileSync(path.join(f.root, 'scripts/runtime-safety.mjs'), '\n// next valid immutable helper generation\n');
  const second = await f.run(['--prepare']);
  await assert.rejects(deploy.runDeployment({
    ...f.options,
    argv:['--activate', second.releaseId],
    phaseRunner:async ({phase}) => {
      if (phase === 'validate') throw new Error('private diagnostic');
    },
  }), {code:'DEPLOY_VALIDATION_FAILED', reason:'validated_rollback_required'});
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId, second.releaseId);
  assert.equal((await f.run(['--status'])).recoveryPending, 1);
  await f.run(['--rollback']);
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId, first.releaseId);
  assert.equal((await f.run(['--status'])).recoveryPending, 0);
  assert.deepEqual(fs.readFileSync(path.join(f.root, '.jhw-runtime/bootstrap/manifest.json')), bootstrapBefore);
});

test('pointer replacement failure before readback retains a rollback destination', async t => {
  const f=fixture(t); host(f);
  const first=await f.run(['--prepare']); await f.run(['--activate',first.releaseId]);
  write(f.root,'mcp-server/src/index.ts','export const pointerFailure=1;');
  const second=await f.run(['--prepare']);
  const realRename=fs.renameSync; const realFsync=fs.fsyncSync; let replaced=false; let injected=false;
  fs.renameSync=function(source,destination,...rest) {
    const result=realRename.call(this,source,destination,...rest);
    if(path.basename(String(destination))==='current') replaced=true;
    return result;
  };
  fs.fsyncSync=function(fd,...rest) {
    let descriptor=''; try { descriptor=fs.readlinkSync(`/proc/self/fd/${fd}`); } catch {}
    if(replaced&&!injected&&descriptor===path.join(f.root,'.jhw-runtime')) { injected=true; throw new Error('injected pointer directory fsync failure'); }
    return realFsync.call(this,fd,...rest);
  };
  try { await assert.rejects(f.run(['--activate',second.releaseId])); }
  finally { fs.renameSync=realRename; fs.fsyncSync=realFsync; }
  assert.equal(injected,true);
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,second.releaseId);
  assert.equal((await f.run(['--status'])).recoveryPending,1);
  await f.run(['--rollback']);
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId,first.releaseId);
  assert.equal((await f.run(['--status'])).recoveryPending,0);
});
test('failed rollback validation requires manual recovery instead of another rollback', async t => {
  const f = fixture(t);
  host(f);
  const first = await f.run(['--prepare']);
  await f.run(['--activate', first.releaseId]);
  write(f.root, 'mcp-server/src/index.ts', 'export const changed=1;');
  const second = await f.run(['--prepare']);
  await f.run(['--activate', second.releaseId]);
  write(f.home, '.local/bin/jhw-control-host', '#!/bin/sh\nexit 23;\n', 0o755);

  await assert.rejects(f.run(['--rollback']), {
    code:'DEPLOY_VALIDATION_FAILED', reason:'rollback_recovery_required',
  });
  const current = readActivation({repositoryRoot:f.root});
  assert.equal(current.releaseId, first.releaseId);
  const runtime = path.join(f.root, '.jhw-runtime');
  const journals = fs.readdirSync(runtime).filter(name => /^\.deploy\./.test(name));
  const pending = journals
    .map(name => JSON.parse(fs.readFileSync(path.join(runtime, name, 'state.json'))))
    .filter(state => state.status === 'pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].operation, 'rollback');
  assert.equal(pending[0].phase, 'validation_failed');
  assert.equal(pending[0].previous.releaseId, second.releaseId);
  assert.deepEqual(pending[0].current, current);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runtime, 'wiring.json'))).installed, true);

  const retainedEvidence = homeObservation(runtime);
  const home = homeObservation(f.home);
  await assert.rejects(f.run(['--rollback']), {code:'DEPLOY_RECOVERY_REQUIRED'});
  assert.deepEqual(readActivation({repositoryRoot:f.root}), current);
  assert.deepEqual(homeObservation(runtime), retainedEvidence);
  assert.deepEqual(homeObservation(f.home), home);
  assert.equal((await f.run(['--status'])).recoveryPending, 1);
});

test('real mutation worker retains writer leases after its parent exits and never restores on EOF',async t=>{
 const f=fixture(t);host(f);const hostPath=path.join(f.home,'.local/bin/jhw-control-host');const original=fs.readFileSync(hostPath,'utf8');
 const ready=path.join(f.home,'worker-ready'),resume=path.join(f.home,'worker-resume');
 const planned=path.join(f.home,'plan-seen');
 // The read-only plan queries the host first; block only the mutation worker.
 fs.writeFileSync(hostPath,`#!/bin/sh\nif [ ! -f '${planned}' ]; then touch '${planned}'; else touch '${ready}'\nwhile [ ! -f '${resume}' ]; do /bin/sleep 0.01; done; fi\n${original.split('\n').slice(1).join('\n')}`);
 const release=await f.run(['--prepare']);
 const code=`import fs from 'node:fs';import {runDeployment} from ${JSON.stringify(new URL('./runtime-deploy.mjs',import.meta.url).href)};setInterval(()=>{if(fs.existsSync(${JSON.stringify(ready)}))process.exit(19);},5);await runDeployment(${JSON.stringify({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate',release.releaseId]})});`;
 const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','ignore','ignore']});await once(child,'exit');
 assert.equal(fs.existsSync(ready),true);
 for(const name of ['deploy.lock','admission.lock'])assert.throws(()=>acquireLease(path.join(f.root,'.jhw-runtime',name)),{code:'DEPLOY_LOCK_CONTENDED'});
 assert.equal((await f.run(['--status'])).recoveryPending,1);write(f.home,'worker-resume','go');
 const end=Date.now()+8000;while(true){try{const lock=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));lock.close();break;}catch(error){if(error.code!=='DEPLOY_LOCK_CONTENDED'||Date.now()>end)throw error;await new Promise(resolve=>setTimeout(resolve,20));}}
 assert.equal((await f.run(['--status'])).recoveryPending,1);
});


test('failed real MCP startup refuses success with retained recovery evidence', async t => {
  const f = fixture(t);
  host(f);
  const release = await deploy.runDeployment({
    ...f.options,
    argv:['--prepare'],
    build:async args => {
      await f.build(args);
      write(args.stagingRoot, 'mcp-server/dist/runtime/mcp.cjs', 'process.exit(23);');
    },
  });
  await assert.rejects(f.run(['--activate', release.releaseId]), {
    code:'DEPLOY_VALIDATION_FAILED', reason:'first_migration_recovery_required',
  });
  assert.equal((await f.run(['--status'])).recoveryPending, 1);
});

test('later foreign MCP replacement is preserved and refused before pointer change',async t=>{
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.claude'),{mode:0o700});const a=await f.run(['--prepare']);await f.run(['--activate',a.releaseId]);const prior=readActivation({repositoryRoot:f.root});write(f.root,'mcp-server/src/index.ts','export const b=2;');const b=await f.run(['--prepare']);const foreign='{"mcpServers":{"jhw-notion":{"command":"python","args":["foreign"]}}}';write(f.home,'.claude.json',foreign,0o600);await assert.rejects(f.run(['--activate',b.releaseId]),{code:'DEPLOY_WIRING_FAILED'});assert.deepEqual(readActivation({repositoryRoot:f.root}),prior);assert.equal(fs.readFileSync(path.join(f.home,'.claude.json'),'utf8'),foreign);
});


test('deployment journal parent substitution cannot redirect checkpoint writes',async t=>{
 const f=fixture(t);host(f);const release=await f.run(['--prepare']);const foreign=path.join(f.home,'foreign');fs.mkdirSync(foreign,{mode:0o700});const original=fs.openSync;let swapped=false;
 fs.openSync=function(name,...args){if(!swapped&&path.basename(String(name)).startsWith('.write.')){const runtime=path.join(f.root,'.jhw-runtime');const candidate=fs.readdirSync(runtime).find(n=>/^\.deploy\./.test(n));if(candidate){swapped=true;const dir=path.join(runtime,candidate);fs.renameSync(dir,dir+'.retained');fs.symlinkSync(foreign,dir);}}return original.call(this,name,...args);};
 try{await assert.rejects(f.run(['--activate',release.releaseId]));}finally{fs.openSync=original;}
 assert.equal(swapped,true);assert.deepEqual(fs.readdirSync(foreign),[]);assert.equal(readActivation({repositoryRoot:f.root}),null);
});


for (const refresh of ['helper', 'topology']) {
  test(`failed ${refresh} refresh after guarded uninstall requires manual recovery and preserves evidence on rollback refusal`, async t => {
    const f = fixture(t);
    host(f);
    fs.mkdirSync(path.join(f.home, '.codex'), {mode:0o700});
    const first = await f.run(['--prepare']);
    await f.run(['--activate', first.releaseId]);
    const runtime = path.join(f.root, '.jhw-runtime');
    const wiringFile = path.join(runtime, 'wiring.json');
    assert.equal(JSON.parse(fs.readFileSync(wiringFile)).installed, true);

    if (refresh === 'helper') {
      fs.appendFileSync(path.join(f.root, 'scripts/runtime-safety.mjs'), '\n// refreshed helper generation\n');
    } else {
      write(f.root, 'skills/codex/jhw-new/SKILL.md', 'new skill');
    }
    const second = await deploy.runDeployment({
      ...f.options,
      argv:['--prepare'],
      build:async args => {
        await f.build(args);
        write(args.stagingRoot, 'mcp-server/dist/runtime/mcp.cjs', 'process.exit(23);');
      },
    });
    await f.run(['--uninstall']);
    assert.equal(JSON.parse(fs.readFileSync(wiringFile)).installed, false);
    assert.equal(readActivation({repositoryRoot:f.root}).releaseId, first.releaseId);

    await assert.rejects(f.run(['--activate', second.releaseId]), {
      code:'DEPLOY_VALIDATION_FAILED', reason:'wiring_refresh_recovery_required',
    });
    const current = readActivation({repositoryRoot:f.root});
    assert.equal(current.releaseId, second.releaseId);
    assert.equal(JSON.parse(fs.readFileSync(wiringFile)).installed, false);
    const status = await f.run(['--status']);
    assert.equal(status.predecessorAvailable, true);
    assert.equal(status.recoveryPending, 1);
    const journals = fs.readdirSync(runtime).filter(name => /^\.deploy\./.test(name));
    const pending = journals.filter(name => {
      const state = JSON.parse(fs.readFileSync(path.join(runtime, name, 'state.json')));
      return state.status === 'pending';
    });
    assert.equal(pending.length, 1);
    const journal = path.join(runtime, pending[0]);
    const state = JSON.parse(fs.readFileSync(path.join(journal, 'state.json')));
    assert.equal(state.phase, 'validation_failed');
    assert.equal(state.previous.releaseId, first.releaseId);
    assert.deepEqual(state.current, current);
    assert.equal(fs.lstatSync(path.join(journal, 'before.json')).isFile(), true);
    if (refresh === 'helper') {
      assert.equal(JSON.parse(fs.readFileSync(path.join(runtime, 'bootstrap/manifest.json'))).sourceReleaseId, second.releaseId);
      assert.equal(fs.readdirSync(runtime).filter(name => /^\.bootstrap\.previous\.[a-f0-9]{32}$/.test(name)).length, 1);
    } else {
      assert.equal(fs.readFileSync(path.join(f.home, '.codex/skills/jhw-new/SKILL.md'), 'utf8'), 'new skill');
    }

    const retainedEvidence = homeObservation(runtime);
    const home = homeObservation(f.home);
    await assert.rejects(f.run(['--rollback']), {code:'DEPLOY_RECOVERY_REQUIRED'});
    assert.deepEqual(readActivation({repositoryRoot:f.root}), current);
    assert.deepEqual(homeObservation(runtime), retainedEvidence);
    assert.deepEqual(homeObservation(f.home), home);
    assert.equal(JSON.parse(fs.readFileSync(wiringFile)).installed, false);
    assert.equal((await f.run(['--status'])).recoveryPending, 1);
  });
}

test('guarded uninstall and reinstall refresh changed bootstrap while retaining previous helpers',async t=>{
 const f=fixture(t);host(f);const a=await f.run(['--prepare']);await f.run(['--activate',a.releaseId]);const old=fs.readFileSync(path.join(f.root,'.jhw-runtime/bootstrap/manifest.json'));fs.appendFileSync(path.join(f.root,'scripts/runtime-safety.mjs'),'\n// changed bootstrap implementation\n');const b=await f.run(['--prepare']);await f.run(['--activate',b.releaseId]);assert.deepEqual(fs.readFileSync(path.join(f.root,'.jhw-runtime/bootstrap/manifest.json')),old);await f.run(['--uninstall']);await f.run(['--activate',b.releaseId]);assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime/bootstrap/manifest.json'))).sourceReleaseId,b.releaseId);const previous=fs.readdirSync(path.join(f.root,'.jhw-runtime')).filter(n=>/^\.bootstrap\.previous\.[a-f0-9]{32}$/.test(n));assert.equal(previous.length,1);assert.deepEqual(fs.readFileSync(path.join(f.root,'.jhw-runtime',previous[0],'manifest.json')),old);
});
// Activates b after changing a helper, so current is b while the bootstrap still pins a.
async function changedHelperFixture(t,marker) {
 const f=fixture(t);host(f);const a=await f.run(['--prepare']);await f.run(['--activate',a.releaseId]);
 const bootstrap=path.join(f.root,'.jhw-runtime/bootstrap');const old=fs.readFileSync(path.join(bootstrap,'manifest.json'));const oldControl=fs.readFileSync(path.join(bootstrap,'jhw-runtime-control'));
 fs.appendFileSync(path.join(f.root,'scripts/jhw-runtime-control'),`\n// ${marker}\n`);const b=await f.run(['--prepare']);await f.run(['--activate',b.releaseId]);
 assert.deepEqual(fs.readFileSync(path.join(bootstrap,'manifest.json')),old);
 return {f,a,b,bootstrap,old,oldControl};
}
// Break caught: helper bytes reaching an activated root only through uninstall, or a refresh that moves the pointer or rewires HOME.
test('refresh-bootstrap installs changed helpers from current without moving the pointer or rewiring HOME',async t=>{
 const {f,a,b,bootstrap,old}=await changedHelperFixture(t,'changed selector');
 const link=path.join(f.home,'.local/bin/jhw-control');const wired=fs.lstatSync(link,{bigint:true});const target=fs.readlinkSync(link);const pointer=readActivation({repositoryRoot:f.root});
 const r=await f.run(['--refresh-bootstrap']);
 assert.equal(r.code,'DEPLOY_BOOTSTRAP_REFRESHED');assert.equal(r.releaseId,b.releaseId);assert.equal(r.bootstrap.from,a.releaseId);assert.equal(r.bootstrap.to,b.releaseId);assert.match(r.bootstrap.previousDirectory,/^\.bootstrap\.previous\.[a-f0-9]{32}$/);
 assert.equal(r.warnings,undefined);const runtime=path.join(f.root,'.jhw-runtime');const receipt=fs.readdirSync(runtime).filter(name=>/^\.deploy\.[a-f0-9]{32}$/.test(name)).map(name=>JSON.parse(fs.readFileSync(path.join(runtime,name,'retention.json')))).find(value=>value.previous?.name===r.bootstrap.previousDirectory);assert.equal(receipt.previous.name,r.bootstrap.previousDirectory);assert.match(receipt.previous.manifestSha256,/^[a-f0-9]{64}$/);
 assert.equal(JSON.parse(fs.readFileSync(path.join(bootstrap,'manifest.json'))).sourceReleaseId,b.releaseId);assert.match(fs.readFileSync(path.join(bootstrap,'jhw-runtime-control'),'utf8'),/changed selector/);
 assert.deepEqual(fs.readFileSync(path.join(f.root,'.jhw-runtime',r.bootstrap.previousDirectory,'manifest.json')),old);
 assert.deepEqual(readActivation({repositoryRoot:f.root}),pointer);const now=fs.lstatSync(link,{bigint:true});assert.equal(now.ino,wired.ino);assert.equal(now.mtimeNs,wired.mtimeNs);assert.equal(fs.readlinkSync(link),target);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
 const again=await f.run(['--refresh-bootstrap']);assert.equal(again.bootstrap.previousDirectory,null);
});
// Break caught: a refreshed helper set that fails live validation staying installed, or its journal blocking every later operation.
test('refresh-bootstrap validation failure reinstalls the prior helper set and leaves no pending journal',async t=>{
 const {f,b,bootstrap,old,oldControl}=await changedHelperFixture(t,'broken selector');const phases=[];
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--refresh-bootstrap'],phaseRunner:async options=>{phases.push(options.phase);if(options.phase==='validate')throw new Error('fixture validation failure');return deploy.wiringPhase(options);}}),{code:'DEPLOY_VALIDATION_FAILED',reason:'bootstrap_restored'});
 assert.deepEqual(phases,['verify','validate']);
 assert.deepEqual(fs.readFileSync(path.join(bootstrap,'manifest.json')),old);assert.deepEqual(fs.readFileSync(path.join(bootstrap,'jhw-runtime-control')),oldControl);
 assert.equal(readActivation({repositoryRoot:f.root}).releaseId,b.releaseId);assert.equal((await f.run(['--status'])).recoveryPending,0);
 assert.equal(fs.readdirSync(path.join(f.root,'.jhw-runtime')).filter(n=>/^\.bootstrap\.previous\.[a-f0-9]{32}$/.test(n)).length,2);
});
// Break caught: an interrupted refresh journal blocking recovery forever, or being superseded by an operation other than refresh.
test('an interrupted refresh-bootstrap blocks other operations until a retried refresh supersedes it',async t=>{
 const {f,a,b}=await changedHelperFixture(t,'changed selector');let shared;
 try{await assert.rejects(deploy.runDeployment({...f.options,argv:['--refresh-bootstrap'],phaseRunner:async options=>{if(options.phase==='validate')shared=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true});return deploy.wiringPhase(options);}}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'maintenance_reacquisition_failed'});}finally{shared?.close();}
 assert.equal((await f.run(['--status'])).recoveryPending,1);
 await assert.rejects(f.run(['--activate',a.releaseId]),{code:'DEPLOY_RECOVERY_REQUIRED'});await assert.rejects(f.run(['--rollback']),{code:'DEPLOY_RECOVERY_REQUIRED'});
 const r=await f.run(['--refresh-bootstrap']);assert.equal(r.code,'DEPLOY_BOOTSTRAP_REFRESHED');assert.equal(r.bootstrap.from,a.releaseId);assert.equal(r.bootstrap.to,b.releaseId);assert.equal((await f.run(['--status'])).recoveryPending,0);
 assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime/bootstrap/manifest.json'))).sourceReleaseId,b.releaseId);
});
// Break caught (A-R1-001): a retry restoring whatever the interrupted attempt left live, or a refused retry clearing the gate.
test('a retried refresh restores the set live before the first attempt and a refused retry keeps the gate',async t=>{
 const {f,b,bootstrap,old,oldControl}=await changedHelperFixture(t,'broken selector');let shared;
 const blocked=async options=>{if(options.phase==='validate'){shared=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true});throw new Error('fixture probe hang');}return deploy.wiringPhase(options);};
 try{await assert.rejects(deploy.runDeployment({...f.options,argv:['--refresh-bootstrap'],phaseRunner:blocked}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'maintenance_reacquisition_failed'});}finally{shared?.close();}
 assert.equal(JSON.parse(fs.readFileSync(path.join(bootstrap,'manifest.json'))).sourceReleaseId,b.releaseId);
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--refresh-bootstrap'],phaseRunner:async options=>{if(options.phase==='verify')throw new Error('fixture verify failure');return deploy.wiringPhase(options);}}));
 assert.equal((await f.run(['--status'])).recoveryPending,1);await assert.rejects(f.run(['--activate',b.releaseId]),{code:'DEPLOY_RECOVERY_REQUIRED'});
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--refresh-bootstrap'],phaseRunner:async options=>{if(options.phase==='validate')throw new Error('fixture validation failure');return deploy.wiringPhase(options);}}),{code:'DEPLOY_VALIDATION_FAILED',reason:'bootstrap_restored'});
 assert.deepEqual(fs.readFileSync(path.join(bootstrap,'manifest.json')),old);assert.deepEqual(fs.readFileSync(path.join(bootstrap,'jhw-runtime-control')),oldControl);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// Break caught (A-R1-002): a failed restore reporting recovery required while its journal no longer gates other operations.
test('a failed refresh restore keeps the journal pending until a later refresh proves the live set',async t=>{
 const {f,a,b,bootstrap}=await changedHelperFixture(t,'broken selector');const original=path.join(f.root,'.jhw-runtime/releases',a.releaseId,'scripts/jhw-runtime-control');
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--refresh-bootstrap'],phaseRunner:async options=>{if(options.phase==='validate'){fs.chmodSync(original,0o700);throw new Error('fixture validation failure');}return deploy.wiringPhase(options);}}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'bootstrap_restore_failed'});
 assert.equal((await f.run(['--status'])).recoveryPending,1);await assert.rejects(f.run(['--uninstall']),{code:'DEPLOY_RECOVERY_REQUIRED'});
 fs.chmodSync(original,0o755);
 const r=await f.run(['--refresh-bootstrap']);assert.equal(r.code,'DEPLOY_BOOTSTRAP_REFRESHED');assert.equal(r.bootstrap.from,a.releaseId);assert.equal(r.bootstrap.to,b.releaseId);
 assert.equal(JSON.parse(fs.readFileSync(path.join(bootstrap,'manifest.json'))).sourceReleaseId,b.releaseId);assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// Break caught (A-R1-003): reporting the current release as the new pin when unchanged helper bytes kept the old pin.
test('refresh-bootstrap reports the pin actually kept when helper bytes are unchanged',async t=>{
 const f=fixture(t);host(f);const a=await f.run(['--prepare']);await f.run(['--activate',a.releaseId]);
 fs.appendFileSync(path.join(f.root,'skills/claude/task.md'),'\nchanged skill text\n');const b=await f.run(['--prepare']);await f.run(['--activate',b.releaseId]);assert.notEqual(a.releaseId,b.releaseId);
 const r=await f.run(['--refresh-bootstrap']);assert.equal(r.releaseId,b.releaseId);assert.equal(r.bootstrap.from,a.releaseId);assert.equal(r.bootstrap.to,a.releaseId);assert.equal(r.bootstrap.previousDirectory,null);
 assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime/bootstrap/manifest.json'))).sourceReleaseId,a.releaseId);
});
// Runs --refresh-bootstrap in a child that SIGKILLs itself during validation
// ('validate') or right after the old bootstrap is renamed aside ('swap').
function killedRefresh(f,mode) {
 const script=`const deploy=await import(${JSON.stringify(pathToFileURL(path.join(source,'runtime-deploy.mjs')).href)});
const options=JSON.parse(process.argv.at(-1));
if(options.mode==='swap'){const fs=(await import('node:fs')).default;const rename=fs.renameSync;fs.renameSync=function(from,to){rename.call(this,from,to);if(String(to).includes('.bootstrap.previous.'))process.kill(process.pid,'SIGKILL');};}
await deploy.runDeployment({repositoryRoot:options.root,home:options.home,procRoot:options.procRoot,argv:['--refresh-bootstrap'],phaseRunner:async o=>{if(options.mode==='validate'&&o.phase==='validate')process.kill(process.pid,'SIGKILL');return deploy.wiringPhase(o);}});`;
 return spawnSync(process.execPath,['--input-type=module','-e',script,JSON.stringify({mode,root:f.root,home:f.home,procRoot:f.procRoot})],{encoding:'utf8',timeout:60000});
}
// Break caught: a refresh killed after the swap leaving an ungated root or no recovery path.
test('refresh-bootstrap killed during validation leaves a pending journal that a retry recovers',async t=>{
 const {f,a,b,bootstrap}=await changedHelperFixture(t,'changed selector');
 const killed=killedRefresh(f,'validate');assert.equal(killed.signal,'SIGKILL',killed.stderr);
 assert.equal(JSON.parse(fs.readFileSync(path.join(bootstrap,'manifest.json'))).sourceReleaseId,b.releaseId);
 assert.equal((await f.run(['--status'])).recoveryPending,1);await assert.rejects(f.run(['--activate',a.releaseId]),{code:'DEPLOY_RECOVERY_REQUIRED'});
 const r=await f.run(['--refresh-bootstrap']);assert.equal(r.code,'DEPLOY_BOOTSTRAP_REFRESHED');assert.equal(r.bootstrap.from,a.releaseId);assert.equal(r.bootstrap.to,b.releaseId);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// Break caught: a refresh killed between the two bootstrap renames leaving no bootstrap and no recovery path.
test('refresh-bootstrap killed between the bootstrap renames is reinstalled by a retry',async t=>{
 const {f,a,b,bootstrap,old}=await changedHelperFixture(t,'changed selector');
 const killed=killedRefresh(f,'swap');assert.equal(killed.signal,'SIGKILL',killed.stderr);
 assert.equal(fs.existsSync(bootstrap),false);
 const aside=fs.readdirSync(path.join(f.root,'.jhw-runtime')).filter(n=>/^\.bootstrap\.previous\.[a-f0-9]{32}$/.test(n));assert.equal(aside.length,1);
 assert.deepEqual(fs.readFileSync(path.join(f.root,'.jhw-runtime',aside[0],'manifest.json')),old);
 assert.equal((await f.run(['--status'])).recoveryPending,1);await assert.rejects(f.run(['--activate',a.releaseId]),{code:'DEPLOY_RECOVERY_REQUIRED'});
 const r=await f.run(['--refresh-bootstrap']);assert.equal(r.code,'DEPLOY_BOOTSTRAP_REFRESHED');assert.equal(r.bootstrap.from,a.releaseId);assert.equal(r.bootstrap.to,b.releaseId);assert.equal(r.bootstrap.previousDirectory,null);
 assert.equal(JSON.parse(fs.readFileSync(path.join(bootstrap,'manifest.json'))).sourceReleaseId,b.releaseId);assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// Break caught: refreshing an unmanaged root, or installing a helper set this checkout's installer does not define.
test('refresh-bootstrap refuses an unmanaged root and an installer that differs from current',async t=>{
 const f=fixture(t);host(f);await assert.rejects(f.run(['--refresh-bootstrap']),{code:'DEPLOY_ARGUMENTS_INVALID',reason:'refresh_requires_managed_activation'});
 const a=await f.run(['--prepare']);await f.run(['--activate',a.releaseId]);const manifest=fs.readFileSync(path.join(f.root,'.jhw-runtime/bootstrap/manifest.json'));
 fs.appendFileSync(path.join(f.root,'scripts/runtime-entry.mjs'),'\n// newer installer\n');
 await assert.rejects(f.run(['--refresh-bootstrap']),{code:'DEPLOY_ARGUMENTS_INVALID',reason:'refresh_installer_mismatch'});
 assert.deepEqual(fs.readFileSync(path.join(f.root,'.jhw-runtime/bootstrap/manifest.json')),manifest);assert.equal((await f.run(['--status'])).recoveryPending,0);
});
test('fresh default uses staging and gated activation without touching legacy build outputs',async t=>{const f=fixture(t);host(f);write(f.root,'mcp-server/dist/legacy','old');const result=await f.run([]);assert.equal(result.code,'DEPLOY_ACTIVATED');assert.equal(f.builds(),1);assert.equal(fs.readFileSync(path.join(f.root,'mcp-server/dist/legacy'),'utf8'),'old');});
test('fresh default accepts the exact v6 host contract through gated activation',async t=>{
 const f=fixture(t);host(f,{version:6,repositoryRegister:true});const result=await f.run([]);assert.equal(result.code,'DEPLOY_ACTIVATED');assert.equal(f.builds(),1);
 const activation=readActivation({repositoryRoot:f.root});assert.equal(activation.releaseId,result.releaseId);assert.equal(fs.readlinkSync(path.join(f.home,'.local/bin/jhw-control')),path.join(f.root,'.jhw-runtime/bootstrap/jhw-runtime-control'));
});
test('invalid v6 host contract is rejected before creating persistent activation state',async t=>{
 const f=fixture(t);host(f,{version:6});const homeBefore=contentSnapshot(f.home);
 await assert.rejects(f.run([]),{code:'DEPLOY_WIRING_CONFLICT',reason:'control_host'});assert.deepEqual(contentSnapshot(f.home),homeBefore);
 for(const name of ['current','bootstrap','wiring.json'])assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime',name)),false,name);
 const status=await f.run(['--status']);assert.equal(status.releaseId,null);assert.equal(status.recoveryPending,0);
});
test('public CLI inventories real sessions and rejects arguments with bounded no-write diagnostics',async t=>{
 const f=fixture(t);for(const name of ['runtime-deploy.mjs'])write(f.root,`scripts/${name}`,fs.readFileSync(path.join(source,name)));write(f.root,'install.sh',fs.readFileSync(path.join(source,'../install.sh')),0o755);
 const script=write(f.home,'codex',"process.stdout.write('ready');process.stdin.resume();",0o644);const child=spawn(process.execPath,[script],{stdio:['pipe','pipe','ignore']});const done=once(child,'exit');await once(child.stdout,'data');
 try {for(const args of [['--uninstall'],['--activate','bad'],['--status','extra']]){const r=spawnSync('/bin/bash',[path.join(f.root,'install.sh'),...args],{env:{HOME:f.home,PATH:`${path.dirname(process.execPath)}:/usr/bin:/bin`},encoding:'utf8'});assert.notEqual(r.status,0);const result=JSON.parse(r.stdout);assert.match(result.error.code,/^DEPLOY_(CONSUMERS_ACTIVE|INVENTORY_UNCERTAIN|ARGUMENTS_INVALID)$/);assert.equal(r.stderr,'');assert.equal(r.stdout.includes(f.root),false);assert.equal(r.stdout.includes(f.home),false);}assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime')),false);}finally{child.stdin.end();await done;}
 const old=spawnSync('/bin/bash',[path.join(f.root,'install.sh'),'--status'],{env:{HOME:f.home,PATH:'/usr/bin:/bin'},encoding:'utf8'});if(Number(spawnSync('/usr/bin/node',['-p','process.versions.node.split(".")[0]'],{encoding:'utf8'}).stdout)<22){assert.deepEqual(JSON.parse(old.stdout),{error:{code:'DEPLOY_NODE_UNSUPPORTED'}});assert.equal(old.stderr,'');}
});


test('bounded mutation worker timeout preserves evidence and leases until its own process exits',async t=>{
 const f=fixture(t);host(f);const hostPath=path.join(f.home,'.local/bin/jhw-control-host');fs.writeFileSync(hostPath,fs.readFileSync(hostPath,'utf8').replace('#!/bin/sh\n','#!/bin/sh\n/bin/sleep 1\n'));const release=await f.run(['--prepare']);await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseTimeoutMs:50}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'wire_rollback_failed'});assert.equal(readActivation({repositoryRoot:f.root}),null);assert.equal((await f.run(['--status'])).recoveryPending,1);assert.throws(()=>acquireLease(path.join(f.root,'.jhw-runtime/admission.lock')),{code:'DEPLOY_LOCK_CONTENDED'});const end=Date.now()+5000;while(true){try{const lock=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));lock.close();break;}catch(error){if(error.code!=='DEPLOY_LOCK_CONTENDED'||Date.now()>end)throw error;await new Promise(resolve=>setTimeout(resolve,20));}}
});


test('journal directory replacement cannot chmod a foreign symlink target',async t=>{
 const f=fixture(t);host(f);const release=await f.run(['--prepare']);const foreign=path.join(f.home,'foreign-mode');fs.mkdirSync(foreign,{mode:0o755});fs.chmodSync(foreign,0o755);const original=fs.mkdirSync;let swapped=false;
 fs.mkdirSync=function(name,...args){const result=original.call(this,name,...args);if(!swapped&&path.basename(String(name)).startsWith('.deploy.')){swapped=true;fs.renameSync(name,String(name)+'.retained');fs.symlinkSync(foreign,name);}return result;};
 try{await assert.rejects(f.run(['--activate',release.releaseId]));}finally{fs.mkdirSync=original;}
 assert.equal(swapped,true);assert.equal(fs.statSync(foreign).mode&0o777,0o755);assert.deepEqual(fs.readdirSync(foreign),[]);
});


test('first migration failure retains exact bounded configuration and launcher preimages',async t=>{
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.claude'),{mode:0o700});write(f.root,'mcp-server/dist/index.js','legacy');const original=JSON.stringify({mcpServers:{'jhw-notion':{command:'node',args:[path.join(f.root,'mcp-server/dist/index.js')]}},foreign:'private-preimage-marker'})+'\n';write(f.home,'.claude.json',original,0o640);const link=path.join(f.root,'scripts/jhw-control-hook');fs.symlinkSync(link,path.join(f.home,'.local/bin/jhw-control-hook'));
 const release=await deploy.runDeployment({...f.options,argv:['--prepare'],build:async args=>{await f.build(args);write(args.stagingRoot,'mcp-server/dist/runtime/mcp.cjs','process.exit(23);');}});await assert.rejects(f.run(['--activate',release.releaseId]),{code:'DEPLOY_VALIDATION_FAILED'});
 const runtime=path.join(f.root,'.jhw-runtime');const journal=fs.readdirSync(runtime).find(n=>/^\.deploy\./.test(n));const evidencePath=path.join(runtime,journal,'before.json');const evidence=JSON.parse(fs.readFileSync(evidencePath));const config=evidence.entries.find(e=>e.path==='.claude.json');assert.equal(Buffer.from(config.bytes,'base64').toString('utf8'),original);assert.equal(config.mode,0o640);assert.deepEqual(evidence.entries.find(e=>e.path==='.local/bin/jhw-control-hook').target,link);assert.equal(evidence.entries.find(e=>e.path==='.claude/settings.json').type,'absent');assert.equal(fs.statSync(evidencePath).mode&0o777,0o600);
});


function homeObservation(home) {
  const entries = [];
  const visit = directory => {
    for (const name of fs.readdirSync(path.join(home, directory)).sort()) {
      const relative = path.join(directory, name);
      const file = path.join(home, relative);
      const info = fs.lstatSync(file, {bigint:true});
      entries.push({
        name:relative, mode:String(info.mode), ino:String(info.ino), mtimeNs:String(info.mtimeNs),
        content:info.isSymbolicLink() ? fs.readlinkSync(file) : info.isFile() ? ((info.mode & 0o400n) ? fs.readFileSync(file).toString('base64') : 'unreadable') : null,
      });
      if (info.isDirectory()) visit(relative);
    }
  };
  visit('');
  return entries;
}

for (const surface of ['skill', 'prompt']) {
  for (const change of ['addition', 'removal']) {
    test(`Codex ${surface} ${change} refuses incompatible topology before publication`, async t => {
      const f = fixture(t);
      host(f);
      fs.mkdirSync(path.join(f.home, '.codex'), {mode:0o700});
      const changedPath = surface === 'skill' ? 'skills/codex/jhw-new/SKILL.md' : 'skills/claude/new.md';
      if (change === 'removal') write(f.root, changedPath, 'old command');
      const a = await f.run(['--prepare']);
      await f.run(['--activate', a.releaseId]);
      if (change === 'addition') write(f.root, changedPath, 'new command');
      else fs.rmSync(path.join(f.root, surface === 'skill' ? 'skills/codex/jhw-new' : changedPath), {recursive:true});
      const b = await f.run(['--prepare']);
      const current = readActivation({repositoryRoot:f.root});
      const home = homeObservation(f.home);
      await assert.rejects(f.run(['--activate', b.releaseId]), {
        code:'DEPLOY_WIRING_TOPOLOGY_CHANGED', reason:'guarded_uninstall_reinstall_required',
      });
      assert.deepEqual(readActivation({repositoryRoot:f.root}), current);
      assert.deepEqual(homeObservation(f.home), home);
      assert.equal((await f.run(['--status'])).recoveryPending, 0);
    });
  }
}

test('gated reinstall applies changed topology and rollback refuses the incompatible predecessor', async t => {
  const f = fixture(t);
  host(f);
  fs.mkdirSync(path.join(f.home, '.codex'), {mode:0o700});
  write(f.root, 'skills/codex/jhw-old/SKILL.md', 'old skill');
  write(f.root, 'skills/claude/old.md', 'old prompt');
  const a = await f.run(['--prepare']);
  await f.run(['--activate', a.releaseId]);
  fs.rmSync(path.join(f.root, 'skills/codex/jhw-old'), {recursive:true});
  fs.unlinkSync(path.join(f.root, 'skills/claude/old.md'));
  write(f.root, 'skills/codex/jhw-new/SKILL.md', 'new skill');
  write(f.root, 'skills/claude/new.md', 'new prompt');
  const b = await f.run(['--prepare']);
  await assert.rejects(f.run(['--activate', b.releaseId]), {code:'DEPLOY_WIRING_TOPOLOGY_CHANGED'});
  await f.run(['--uninstall']);
  await f.run(['--activate', b.releaseId]);
  for (const name of ['.codex/skills/jhw-old', '.codex/prompts/old.md']) {
    assert.throws(() => fs.lstatSync(path.join(f.home, name)), {code:'ENOENT'});
  }
  for (const [name, bytes] of [['.codex/skills/jhw-new/SKILL.md','new skill'],['.codex/prompts/new.md','new prompt']]) {
    assert.equal(fs.readFileSync(path.join(f.home, name), 'utf8'), bytes);
  }
  const current = readActivation({repositoryRoot:f.root});
  const home = homeObservation(f.home);
  await assert.rejects(f.run(['--rollback']), {
    code:'DEPLOY_WIRING_TOPOLOGY_CHANGED', reason:'guarded_uninstall_reinstall_required',
  });
  assert.deepEqual(readActivation({repositoryRoot:f.root}), current);
  assert.deepEqual(homeObservation(f.home), home);
  assert.equal((await f.run(['--status'])).recoveryPending, 0);
  await f.run(['--uninstall']);
  await f.run(['--activate', a.releaseId]);
  assert.equal(fs.readFileSync(path.join(f.home, '.codex/skills/jhw-old/SKILL.md'), 'utf8'), 'old skill');
  assert.equal(fs.readFileSync(path.join(f.home, '.codex/prompts/old.md'), 'utf8'), 'old prompt');
  assert.throws(() => fs.lstatSync(path.join(f.home, '.codex/skills/jhw-new')), {code:'ENOENT'});
  assert.throws(() => fs.lstatSync(path.join(f.home, '.codex/prompts/new.md')), {code:'ENOENT'});
});

test('whole-directory adapter wiring accepts skill additions without an installed Codex surface', async t => {
  const f = fixture(t);
  host(f);
  for (const name of ['.claude', '.gemini', '.config/opencode']) fs.mkdirSync(path.join(f.home, name), {recursive:true,mode:0o700});
  const a = await f.run(['--prepare']);
  await f.run(['--activate', a.releaseId]);
  write(f.root, 'skills/codex/jhw-new/SKILL.md', 'new skill');
  write(f.root, 'skills/claude/new.md', 'new prompt');
  const b = await f.run(['--prepare']);
  const home = homeObservation(f.home);
  await f.run(['--activate', b.releaseId]);
  assert.deepEqual(homeObservation(f.home), home);
  for (const root of ['.claude/commands/jhw', '.gemini/commands/jhw', '.config/opencode/skills/jhw']) {
    assert.equal(fs.readFileSync(path.join(f.home, root, 'new.md'), 'utf8'), 'new prompt');
  }
  await f.run(['--rollback']);
  assert.equal(readActivation({repositoryRoot:f.root}).releaseId, a.releaseId);
  assert.deepEqual(homeObservation(f.home), home);
});


test('rollback destination topology is checked after an explicitly reinstalled release', async t => {
  const f = fixture(t);
  host(f);
  fs.mkdirSync(path.join(f.home, '.codex'), {mode:0o700});
  const a = await f.run(['--prepare']);
  await f.run(['--activate', a.releaseId]);
  write(f.root, 'skills/claude/new.md', 'new prompt');
  const b = await f.run(['--prepare']);
  await f.run(['--uninstall']);
  await f.run(['--activate', b.releaseId]);
  const current = readActivation({repositoryRoot:f.root});
  const home = homeObservation(f.home);
  await assert.rejects(f.run(['--rollback']), {
    code:'DEPLOY_WIRING_TOPOLOGY_CHANGED', reason:'guarded_uninstall_reinstall_required',
  });
  assert.deepEqual(readActivation({repositoryRoot:f.root}), current);
  assert.deepEqual(homeObservation(f.home), home);
  assert.equal((await f.run(['--status'])).recoveryPending, 0);
});

// Publication failures after a completed first wire.
const armAfterWire = arm => async options => {
 const result=await deploy.wiringPhase(options);
 if(options.phase==='wire')arm();
 return result;
};
function firstWireFixture(t) {
 const f=fixture(t);host(f);for(const p of ['.claude','.codex'])fs.mkdirSync(path.join(f.home,p),{mode:0o700});return f;
}
for (const [label, isTarget] of [
 ['before the pointer switch', destination=>path.basename(String(destination))==='current'],
 ['while staging the activation record', destination=>/^a-[a-f0-9]{32}$/.test(path.basename(String(destination)))],
]) {
 test(`first activation publication failure ${label} restores HOME at the origin pointer`, async t => {
  const f=firstWireFixture(t);const release=await f.run(['--prepare']);const shape=homeShape(f.home);
  let armed=false;let injected=false;const realRename=fs.renameSync;
  fs.renameSync=function(source,destination,...rest){if(armed&&isTarget(destination)){armed=false;injected=true;throw new Error('injected publication failure');}return realRename.call(this,source,destination,...rest);};
  try {
   await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:armAfterWire(()=>{armed=true;})}),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});
  } finally {fs.renameSync=realRename;}
  assert.equal(injected,true);
  assertFirstActivationRolledBack(f,shape);
  assert.equal((await f.run(['--status'])).recoveryPending,0);
  assert.equal((await f.run(['--activate',release.releaseId])).code,'DEPLOY_ACTIVATED');
 });
}
function assertPublicationUncertain(f) {
 const runtime=path.join(f.root,'.jhw-runtime');
 assert.equal(fs.readlinkSync(path.join(f.home,'.claude/commands/jhw')),path.join(runtime,'current/skills/claude'));
 assert.equal(fs.readlinkSync(path.join(f.home,'.local/bin/jhw-control')),path.join(runtime,'bootstrap/jhw-runtime-control'));
 const states=fs.readdirSync(runtime).filter(name=>name.startsWith('.deploy.')).map(name=>JSON.parse(fs.readFileSync(path.join(runtime,name,'state.json'))));
 assert.deepEqual(states.map(state=>[state.status,state.phase]),[['pending','publication_uncertain']]);
}
test('first activation publication failure after the pointer moved keeps HOME wired and the journal pending', async t => {
 const f=firstWireFixture(t);const release=await f.run(['--prepare']);const runtime=path.join(f.root,'.jhw-runtime');
 let armed=false;let replaced=false;let injected=false;const realRename=fs.renameSync,realFsync=fs.fsyncSync;
 fs.renameSync=function(source,destination,...rest){const result=realRename.call(this,source,destination,...rest);if(armed&&path.basename(String(destination))==='current')replaced=true;return result;};
 fs.fsyncSync=function(fd,...rest){let descriptor='';try{descriptor=fs.readlinkSync(`/proc/self/fd/${fd}`);}catch{}if(replaced&&!injected&&descriptor===runtime){injected=true;throw new Error('injected pointer fsync failure');}return realFsync.call(this,fd,...rest);};
 try {
  await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:armAfterWire(()=>{armed=true;})}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'publication_uncertain'});
 } finally {fs.renameSync=realRename;fs.fsyncSync=realFsync;}
 assert.equal(injected,true);assert.equal(readActivation({repositoryRoot:f.root}).releaseId,release.releaseId);
 assertPublicationUncertain(f);assert.equal((await f.run(['--status'])).recoveryPending,1);
});
test('first activation publication failure with a foreign pointer never restores HOME', async t => {
 const f=firstWireFixture(t);const release=await f.run(['--prepare']);const pointer=path.join(f.root,'.jhw-runtime/current');
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],phaseRunner:armAfterWire(()=>fs.symlinkSync('activations/a-00000000000000000000000000000000',pointer))}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'publication_uncertain'});
 assert.equal(fs.readlinkSync(pointer),'activations/a-00000000000000000000000000000000');
 assertPublicationUncertain(f);
});
test('managed phases tolerate a retained release library that predates a worker key', async t => {
 const f=fixture(t);host(f);fs.mkdirSync(path.join(f.home,'.claude'),{mode:0o700});
 const library=path.join(f.root,'scripts/install-wiring.sh');const current=fs.readFileSync(library,'utf8');
 // R0 ships a library that never defines the newest worker key.
 assert.match(current,/^CODEX_BACKUP_PRUNE_FILE=""\n/m);
 fs.writeFileSync(library,current.replace(/^CODEX_BACKUP_PRUNE_FILE=""\n/m,''));
 const old=await f.run(['--prepare']);assert.equal((await f.run(['--activate',old.releaseId])).code,'DEPLOY_ACTIVATED');
 fs.writeFileSync(library,current);
 const head=await f.run(['--prepare']);
 assert.equal((await f.run(['--activate',head.releaseId])).code,'DEPLOY_ACTIVATED');
 assert.equal((await f.run(['--rollback'])).code,'DEPLOY_ROLLED_BACK');assert.equal(readActivation({repositoryRoot:f.root}).releaseId,old.releaseId);
 assert.equal((await f.run(['--uninstall'])).code,'DEPLOY_UNINSTALLED');
 assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'.jhw-runtime/wiring.json'))).installed,false);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// --adopt-from: a legacy install from sibling checkout P of the same repository.
function privateDirectory(root, relative) {
 let current=root;for(const part of relative.split('/')){current=path.join(current,part);if(!fs.existsSync(current))fs.mkdirSync(current);fs.chmodSync(current,0o700);}
 return current;
}
const hookGroups = adapter => JSON.stringify({hooks:{SessionEnd:[{hooks:[{type:'command',command:`"$HOME/.local/bin/jhw-control-hook" --adapter ${adapter} --event SessionEnd`,timeout:3}]}]}},null,2)+'\n';
function adoptFixture(t) {
 const f=fixture(t);host(f);const outer=path.dirname(f.root);const P=path.join(outer,'legacy');
 assert.equal(spawnSync('git',['-C',f.root,'worktree','add','-q','--detach',P]).status,0);
 write(P,'mcp-server/dist/index.js','legacy mcp');write(P,'mcp-server/dist/control/cli.js','#!/bin/sh\n',0o755);
 write(P,'skills/codex/jhw-old/SKILL.md','legacy only');write(P,'skills/claude/old.md','legacy only');
 const h=f.home;for(const d of ['.local/bin','.claude/commands','.gemini/commands','.config/opencode/skills','.codex/skills','.codex/prompts'])privateDirectory(h,d);
 const index=path.join(P,'mcp-server/dist/index.js');
 fs.symlinkSync(path.join(P,'mcp-server/dist/control/cli.js'),path.join(h,'.local/bin/jhw-control'));
 fs.symlinkSync(path.join(P,'scripts/jhw-control-hook'),path.join(h,'.local/bin/jhw-control-hook'));
 for(const d of ['.claude/commands/jhw','.gemini/commands/jhw','.config/opencode/skills/jhw'])fs.symlinkSync(path.join(P,'skills/claude'),path.join(h,d));
 for(const n of ['jhw-task','jhw-old'])fs.symlinkSync(path.join(P,'skills/codex',n),path.join(h,'.codex/skills',n));
 for(const n of ['task.md','old.md'])fs.symlinkSync(path.join(P,'skills/claude',n),path.join(h,'.codex/prompts',n));
 write(h,'.claude.json',JSON.stringify({projects:{keep:true},mcpServers:{'jhw-notion':{type:'stdio',command:'node',args:[index],env:{NOTION_API_KEY:'${NOTION_API_KEY}'}}}},null,2)+'\n',0o600);
 write(h,'.gemini/settings.json',JSON.stringify({mcpServers:{'jhw-notion':{command:'node',args:[index],env:{NOTION_API_KEY:'real-secret-value'}}}},null,2)+'\n',0o600);
 write(h,'.config/opencode/opencode.json',JSON.stringify({mcp:{'jhw-notion':{type:'local',command:['node',index],enabled:true,environment:{NOTION_API_KEY:'opencode-value'}}}},null,2)+'\n',0o600);
 write(h,'.codex/config.toml',`[other]\nkey = 1\n\n[mcp_servers.jhw-notion]\ncommand = "node"\nargs = ${JSON.stringify([index])}\nenv_vars = ["NOTION_API_KEY"]\n`,0o600);
 write(h,'.claude/settings.json',hookGroups('claude'),0o600);write(h,'.codex/hooks.json',hookGroups('codex'),0o600);
 const adopt=async (argv=[],options={})=>{const release=await f.run(['--prepare']);return deploy.runDeployment({...f.options,argv:['--activate',release.releaseId,'--adopt-from',argv[0]??P],...options});};
 return {f,P,index,adopt};
}
function treeDigest(root) {
 return fs.readdirSync(root,{recursive:true}).sort().map(name=>{const file=path.join(root,name);const info=fs.lstatSync(file);return [name,info.mode,info.isSymbolicLink()?fs.readlinkSync(file):info.isFile()?fs.readFileSync(file).toString('base64'):null];});
}
test('adopt-from takes over every legacy destination of sibling checkout P', async t => {
 const {f,P,adopt}=adoptFixture(t);const legacy=treeDigest(P);const h=f.home;const runtime=path.join(f.root,'.jhw-runtime');
 assert.equal((await adopt()).code,'DEPLOY_ACTIVATED');
 assert.equal(fs.readlinkSync(path.join(h,'.local/bin/jhw-control')),path.join(runtime,'bootstrap/jhw-runtime-control'));
 assert.equal(fs.readlinkSync(path.join(h,'.local/bin/jhw-control-hook')),path.join(runtime,'bootstrap/jhw-runtime-hook'));
 for(const d of ['.claude/commands/jhw','.gemini/commands/jhw','.config/opencode/skills/jhw'])assert.equal(fs.readlinkSync(path.join(h,d)),path.join(runtime,'current/skills/claude'));
 assert.deepEqual(fs.readdirSync(path.join(h,'.codex/skills')),['jhw-task']);assert.deepEqual(fs.readdirSync(path.join(h,'.codex/prompts')),['task.md']);
 assert.equal(fs.readlinkSync(path.join(h,'.codex/skills/jhw-task')),path.join(runtime,'current/skills/codex/jhw-task'));
 const entry=[path.join(runtime,'bootstrap/jhw-runtime-entry'),'mcp'];
 const claude=JSON.parse(fs.readFileSync(path.join(h,'.claude.json')));assert.deepEqual(claude.mcpServers['jhw-notion'].args,entry);assert.deepEqual(claude.mcpServers['jhw-notion'].env,{NOTION_API_KEY:'${NOTION_API_KEY}'});assert.deepEqual(claude.projects,{keep:true});
 const gemini=JSON.parse(fs.readFileSync(path.join(h,'.gemini/settings.json')));assert.deepEqual(gemini.mcpServers['jhw-notion'].args,entry);assert.deepEqual(gemini.mcpServers['jhw-notion'].env,{NOTION_API_KEY:'real-secret-value'});
 const opencode=JSON.parse(fs.readFileSync(path.join(h,'.config/opencode/opencode.json')));assert.deepEqual(opencode.mcp['jhw-notion'].command,['node',...entry]);assert.deepEqual(opencode.mcp['jhw-notion'].environment,{NOTION_API_KEY:'opencode-value'});
 const toml=fs.readFileSync(path.join(h,'.codex/config.toml'),'utf8');assert.match(toml,/env_vars = \["NOTION_API_KEY","JHW_RUNTIME_SESSION_BINDING"\]/);assert.match(toml,/"mcp"\]/);assert.doesNotMatch(toml,/legacy\/mcp-server/);
 assert.equal(fs.readFileSync(path.join(h,'.claude/settings.json'),'utf8'),hookGroups('claude'));
 assert.deepEqual(treeDigest(P),legacy);
});
const adoptDecoys = [
 ['third checkout link', {code:'DEPLOY_WIRING_CONFLICT',reason:'command_dir'}, ({f})=>{const Q=path.join(path.dirname(f.root),'third');assert.equal(spawnSync('git',['-C',f.root,'worktree','add','-q','--detach',Q]).status,0);const d=path.join(f.home,'.claude/commands/jhw');fs.unlinkSync(d);fs.symlinkSync(path.join(Q,'skills/claude'),d);}],
 ['prefix-sharing link', {code:'DEPLOY_WIRING_CONFLICT',reason:'command_dir'}, ({f,P})=>{fs.mkdirSync(`${P}-other/skills/claude`,{recursive:true});const d=path.join(f.home,'.claude/commands/jhw');fs.unlinkSync(d);fs.symlinkSync(`${P}-other/skills/claude`,d);}],
 ['relative link into P', {code:'DEPLOY_WIRING_CONFLICT',reason:'command_dir'}, ({f,P})=>{const d=path.join(f.home,'.claude/commands/jhw');fs.unlinkSync(d);fs.symlinkSync(path.relative(path.dirname(d),path.join(P,'skills/claude')),d);}],
 ['trailing-slash link', {code:'DEPLOY_WIRING_CONFLICT',reason:'skill_link'}, ({f,P})=>{const d=path.join(f.home,'.codex/skills/jhw-task');fs.unlinkSync(d);fs.symlinkSync(path.join(P,'skills/codex/jhw-task')+'/',d);}],
 ['P-only link with a non-exact target', {code:'DEPLOY_WIRING_CONFLICT',reason:'prompt_link'}, ({f,P})=>{fs.symlinkSync(path.join(P,'skills/codex/jhw-old/SKILL.md'),path.join(f.home,'.codex/prompts/stray.md'));}],
 ['MCP entry with extra args', {code:'DEPLOY_WIRING_CONFLICT',reason:'mcp_entry'}, ({f,index})=>{write(f.home,'.claude.json',JSON.stringify({mcpServers:{'jhw-notion':{command:'node',args:[index,'--debug']}}}),0o600);}],
 ['MCP entry with an unpreservable key', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_env_unpreservable'}, ({f,index})=>{write(f.home,'.gemini/settings.json',JSON.stringify({mcpServers:{'jhw-notion':{command:'node',args:[index],cwd:'/tmp'}}}),0o600);}],
 ['P through a symlink', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_source_invalid'}, ({f,P})=>{const alias=path.join(path.dirname(f.root),'alias');fs.symlinkSync(P,alias);return alias;}],
 ['P from another repository', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_source_invalid'}, ({f})=>{const other=path.join(path.dirname(f.root),'other');fs.mkdirSync(other);assert.equal(spawnSync('git',['init','-q',other]).status,0);return other;}],
 ['P equal to W', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_source_invalid'}, ({f})=>f.root],
 ['P ancestor of W', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_source_invalid'}, ({f})=>path.dirname(f.root)],
 ['P with a dot-dot segment', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_source_invalid'}, ({f,P})=>`${f.root}/../${path.basename(P)}`],
 ['newline-suffixed link into P', {code:'DEPLOY_WIRING_CONFLICT',reason:'command_dir'}, ({f,P})=>{const d=path.join(f.home,'.claude/commands/jhw');fs.unlinkSync(d);fs.symlinkSync(`${path.join(P,'skills/claude')}\n`,d);}],
 ['newline-suffixed P-only link', {code:'DEPLOY_WIRING_CONFLICT',reason:'skill_link'}, ({f,P})=>{const d=path.join(f.home,'.codex/skills/jhw-old');fs.unlinkSync(d);fs.symlinkSync(`${path.join(P,'skills/codex/jhw-old')}\n`,d);}],
 ['a sub-directory of a sibling checkout', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_source_invalid'}, ({P})=>path.join(P,'skills')],
 ['the repository git directory', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_source_invalid'}, ({f})=>path.join(f.root,'.git')],
 ['a checkout that already runs managed wiring', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_source_invalid'}, ({P})=>{privateDirectory(P,'.jhw-runtime');write(P,'.jhw-runtime/wiring.json','{"version":1,"installed":true}\n',0o600);}],
 ['Codex entry with an unpreservable key', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_env_unpreservable'}, ({f,index})=>{write(f.home,'.codex/config.toml',`[mcp_servers.jhw-notion]\ncommand = "node"\nargs = ${JSON.stringify([index])}\ncwd = "/tmp"\n`,0o600);}],
 ['NODE_OPTIONS in a JSON env', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_env_unpreservable'}, ({f,index})=>{write(f.home,'.gemini/settings.json',JSON.stringify({mcpServers:{'jhw-notion':{command:'node',args:[index],env:{NOTION_API_KEY:'x',NODE_OPTIONS:'--require=/tmp/inject.js'}}}}),0o600);}],
 ['a loader variable in an OpenCode environment', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_env_unpreservable'}, ({f,index})=>{write(f.home,'.config/opencode/opencode.json',JSON.stringify({mcp:{'jhw-notion':{type:'local',command:['node',index],enabled:true,environment:{LD_PRELOAD:'/tmp/inject.so'}}}}),0o600);}],
 ['NODE_OPTIONS in Codex env_vars', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_env_unpreservable'}, ({f,index})=>{write(f.home,'.codex/config.toml',`[mcp_servers.jhw-notion]\ncommand = "node"\nargs = ${JSON.stringify([index])}\nenv_vars = ["NOTION_API_KEY", "NODE_OPTIONS"]\n`,0o600);}],
 ['NODE_OPTIONS in a Codex env table', {code:'DEPLOY_WIRING_CONFLICT',reason:'adopt_env_unpreservable'}, ({f,index})=>{write(f.home,'.codex/config.toml',`[mcp_servers.jhw-notion]\ncommand = "node"\nargs = ${JSON.stringify([index])}\n\n[mcp_servers.jhw-notion.env]\nNODE_OPTIONS = "--require=/tmp/inject.js"\n`,0o600);}],
 ['a real directory at a Codex skill name', {code:'DEPLOY_WIRING_CONFLICT',reason:'skill_link'}, ({f})=>{const d=path.join(f.home,'.codex/skills/jhw-task');fs.unlinkSync(d);fs.mkdirSync(d,{mode:0o700});}],
];
for (const [label, expected, decoy] of adoptDecoys) {
 test(`adopt-from refuses ${label} with zero mutation`, async t => {
  const fixture=adoptFixture(t);const {f,P,adopt}=fixture;const source=decoy(fixture)??P;
  const shape=homeShape(f.home);const legacy=treeDigest(P);const phases=[];
  await assert.rejects(adopt([source],{phaseRunner:async ({phase})=>{phases.push(phase);}}),expected);
  assert.deepEqual(phases,[]);assert.deepEqual(homeShape(f.home),shape);assert.deepEqual(treeDigest(P),legacy);
  const runtime=path.join(f.root,'.jhw-runtime');
  assert.deepEqual(fs.readdirSync(runtime).filter(name=>name.startsWith('.deploy.')||['current','bootstrap','wiring.json'].includes(name)),[]);
 });
}
test('adopt-from is refused for an already managed installation', async t => {
 const {f,P}=adoptFixture(t);const release=await f.run(['--prepare']);
 for(const p of ['.local/bin/jhw-control','.local/bin/jhw-control-hook','.claude/commands/jhw','.gemini/commands/jhw','.config/opencode/skills/jhw','.codex/skills/jhw-task','.codex/skills/jhw-old','.codex/prompts/task.md','.codex/prompts/old.md','.claude.json','.gemini/settings.json','.config/opencode/opencode.json','.codex/config.toml'])fs.rmSync(path.join(f.home,p),{force:true});
 await f.run(['--activate',release.releaseId]);const shape=homeShape(f.home);
 await assert.rejects(f.run(['--activate',release.releaseId,'--adopt-from',P]),{code:'DEPLOY_ARGUMENTS_INVALID',reason:'adopt_requires_first_activation'});
 assert.deepEqual(homeShape(f.home),shape);
 for(const argv of [['--rollback','--adopt-from',P],['--uninstall','--adopt-from',P],['--prepare','--adopt-from',P],['--adopt-from',P]])await assert.rejects(f.run(argv),{code:'DEPLOY_ARGUMENTS_INVALID'});
});
for (const script of ['mcp-server/dist/index.js','mcp-server/dist/control/cli.js']) {
 test(`adopt-from refuses while node runs ${script} of P`, async t => {
  const {f,P,adopt}=adoptFixture(t);const shape=homeShape(f.home);
  // Only an inventory rooted at P classifies this process; W's cannot.
  const p=path.join(f.procRoot,'200');fs.mkdirSync(p);write(p,'status',`Uid:\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\n`,0o600);write(p,'stat','200 (fixture) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n',0o600);write(p,'cmdline',`node\0${path.join(P,script)}\0`,0o600);fs.symlinkSync('/',path.join(p,'cwd'));
  await assert.rejects(adopt(),{code:'DEPLOY_CONSUMERS_ACTIVE'});
  assert.deepEqual(homeShape(f.home),shape);assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/current')),false);
  const status=await f.run(['--status']);assert.equal(status.inventory.clear,true);
 });
}
test('adopt-from wire failure restores every legacy link and entry of P exactly', async t => {
 const {f,P,adopt}=adoptFixture(t);const shape=homeShape(f.home);const legacy=treeDigest(P);
 const hooks=path.join(f.home,'.codex/hooks.json');const aside=path.join(path.dirname(f.root),'hooks-aside');let adopted;
 // Codex hooks become foreign only while wire runs: every adopted destination precedes them.
 const phaseRunner=async options=>{
  if(options.phase!=='wire')return deploy.wiringPhase(options);
  fs.renameSync(hooks,aside);fs.mkdirSync(hooks,{mode:0o700});
  try{return await deploy.wiringPhase(options);}finally{adopted=fs.readlinkSync(path.join(f.home,'.claude/commands/jhw'));fs.rmdirSync(hooks);fs.renameSync(aside,hooks);}
 };
 await assert.rejects(adopt([],{phaseRunner}),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});
 assert.equal(adopted,path.join(f.root,'.jhw-runtime/current/skills/claude'));
 assertFirstActivationRolledBack(f,shape);assert.deepEqual(treeDigest(P),legacy);
 assert.equal(fs.readlinkSync(path.join(f.home,'.codex/skills/jhw-old')),path.join(P,'skills/codex/jhw-old'));
});
test('an inherited JHW_ADOPT_FROM never enables adoption without --adopt-from', async t => {
 const {f,P}=adoptFixture(t);const release=await f.run(['--prepare']);const shape=homeShape(f.home);
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],environment:{...process.env,JHW_ADOPT_FROM:P}}),{code:'DEPLOY_WIRING_CONFLICT',reason:'control_link'});
 assert.deepEqual(homeShape(f.home),shape);
});
test('a newline-suffixed link is never treated as this checkout\'s exact link', async t => {
 const f=fixture(t);host(f);privateDirectory(f.home,'.claude/commands');
 const link=path.join(f.home,'.claude/commands/jhw');const target=`${path.join(f.root,'.jhw-runtime/current/skills/claude')}\n`;fs.symlinkSync(target,link);
 const release=await f.run(['--prepare']);
 await assert.rejects(f.run(['--activate',release.releaseId]),{code:'DEPLOY_WIRING_CONFLICT',reason:'command_dir'});
 assert.equal(fs.readlinkSync(link),target);
});
test('adopt-from preserves a Codex env child table', async t => {
 const {f,index,adopt}=adoptFixture(t);
 write(f.home,'.codex/config.toml',`[mcp_servers.jhw-notion]\ncommand = "node"\nargs = ${JSON.stringify([index])}\nenv_vars = ["NOTION_API_KEY"]\n\n[mcp_servers.jhw-notion.env]\nNOTION_VERSION = "2022-06-28"\n\n[other]\nkey = 1\n`,0o600);
 assert.equal((await adopt()).code,'DEPLOY_ACTIVATED');
 const toml=fs.readFileSync(path.join(f.home,'.codex/config.toml'),'utf8');
 assert.match(toml,/\[mcp_servers\.jhw-notion\]\ncommand = "node"\nargs = \[[^\n]*"mcp"\]\nstartup_timeout_sec = 60\.0\nenv_vars = \["NOTION_API_KEY","JHW_RUNTIME_SESSION_BINDING"\]\n\n?\[mcp_servers\.jhw-notion\.env\]\nNOTION_VERSION = "2022-06-28"\n\n\[other\]\nkey = 1\n$/);
});
test('adopt-from rolls back when P disappears between plan and wire', async t => {
 const {f,P,adopt}=adoptFixture(t);const shape=homeShape(f.home);const aside=`${P}-moved`;
 const phaseRunner=async options=>{
  if(options.phase!=='wire')return deploy.wiringPhase(options);
  fs.renameSync(P,aside);try{return await deploy.wiringPhase(options);}finally{fs.renameSync(aside,P);}
 };
 await assert.rejects(adopt([],{phaseRunner}),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});
 assertFirstActivationRolledBack(f,shape);
});
test('an inherited JHW_ADOPT_FROM is ignored by wire and rollback', async t => {
 const f=fixture(t);host(f);privateDirectory(f.home,'.claude/commands');const P=path.join(path.dirname(f.root),'legacy');
 assert.equal(spawnSync('git',['-C',f.root,'worktree','add','-q','--detach',P]).status,0);
 const release=await f.run(['--prepare']);const link=path.join(f.home,'.claude/commands/jhw');
 // An exact legacy link appears only while wire runs; wire must not adopt it from the environment.
 const phaseRunner=async options=>{
  if(options.phase==='wire')fs.symlinkSync(path.join(P,'skills/claude'),link);
  return deploy.wiringPhase(options);
 };
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId],environment:{...process.env,JHW_ADOPT_FROM:P},phaseRunner}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'wire_rollback_failed'});
 assert.equal(fs.readlinkSync(link),path.join(P,'skills/claude'));
});
test('adopt-from publication failure at the origin pointer restores every legacy destination of P', async t => {
 const {f,P,adopt}=adoptFixture(t);const shape=homeShape(f.home);const legacy=treeDigest(P);
 let armed=false;let injected=false;const realRename=fs.renameSync;
 fs.renameSync=function(source,destination,...rest){if(armed&&path.basename(String(destination))==='current'){armed=false;injected=true;throw new Error('injected publication failure');}return realRename.call(this,source,destination,...rest);};
 try {
  await assert.rejects(adopt([],{phaseRunner:armAfterWire(()=>{armed=true;})}),{code:'DEPLOY_WIRING_FAILED',reason:'first_activation_rolled_back'});
 } finally {fs.renameSync=realRename;}
 assert.equal(injected,true);assertFirstActivationRolledBack(f,shape);assert.deepEqual(treeDigest(P),legacy);
 assert.equal(fs.readlinkSync(path.join(f.home,'.codex/skills/jhw-old')),path.join(P,'skills/codex/jhw-old'));
});
// Uninstall drops owned MCP entries whole: adopted non-default env is reported by adapter, never by value.
function journalTextWithout(root, excluded) {
 const runtime=path.join(root,'.jhw-runtime');
 return fs.readdirSync(runtime,{recursive:true}).map(name=>path.join(runtime,name)).filter(file=>path.basename(file)!==excluded&&fs.lstatSync(file).isFile()).map(file=>fs.readFileSync(file,'latin1')).join('\n');
}
test('uninstall after adoption reports which adapters lost non-default env without values', async t => {
 const {f,adopt}=adoptFixture(t);assert.equal((await adopt()).code,'DEPLOY_ACTIVATED');
 const result=await f.run(['--uninstall']);
 assert.equal(result.code,'DEPLOY_UNINSTALLED');assert.deepEqual(result.envDropped,['codex','gemini','opencode']);
 const text=JSON.stringify(result)+journalTextWithout(f.root,'before.json');
 for(const secret of ['real-secret-value','opencode-value'])assert.equal(text.includes(secret),false,secret);
});
test('uninstall of a default installation reports no dropped env', async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 const release=await f.run(['--prepare']);await f.run(['--activate',release.releaseId]);
 const result=await f.run(['--uninstall']);assert.equal(result.code,'DEPLOY_UNINSTALLED');assert.deepEqual(result.envDropped,[]);
});
test('uninstall through a release library that predates env-drop reporting does not claim no env was dropped', async t => {
 const f=fixture(t);host(f);for(const p of ['.claude','.gemini','.codex','.config/opencode'])fs.mkdirSync(path.join(f.home,p),{recursive:true,mode:0o700});
 const library=path.join(f.root,'scripts/install-wiring.sh');const current=fs.readFileSync(library,'utf8');
 // The selected release ships a library from before ENV_DROPPED existed.
 assert.match(current,/^ENV_DROPPED=""\n/m);
 fs.writeFileSync(library,current.replace(/^ENV_DROPPED=""\n/m,''));
 const old=await f.run(['--prepare']);assert.equal((await f.run(['--activate',old.releaseId])).code,'DEPLOY_ACTIVATED');
 fs.writeFileSync(library,current);
 const result=await f.run(['--uninstall']);assert.equal(result.code,'DEPLOY_UNINSTALLED');assert.equal(result.envDropped,null);
});
// #206: the reacquisition after validation is a single sample of the whole host's /proc.
function pendingJournal(f) {const runtime=path.join(f.root,'.jhw-runtime');const states=fs.readdirSync(runtime).filter(n=>/^\.deploy\.[a-f0-9]{32}$/.test(n)).map(n=>JSON.parse(fs.readFileSync(path.join(runtime,n,'state.json'),'utf8'))).filter(s=>s.status==='pending');assert.equal(states.length,1);return states[0];}
async function secondReleaseFixture(t) {const f=fixture(t);host(f);const a=await f.run(['--prepare']);await f.run(['--activate',a.releaseId]);write(f.root,'mcp-server/src/index.ts','export const changed=1;');const b=await f.run(['--prepare']);return {f,a,b};}
// A /proc entry without a readable status makes the inventory uncertain until it is removed.
function uncertainEntry(f,removeAfterMs) {const p=path.join(f.procRoot,'300');fs.mkdirSync(p);if(removeAfterMs!==undefined)setTimeout(()=>fs.rmSync(p,{recursive:true,force:true}),removeAfterMs);return p;}
const afterValidate=hook=>async options=>{const result=await deploy.wiringPhase(options);if(options.phase==='validate')hook();return result;};
// Break caught (#206): one uncertain sample right after validation leaving a validated activation recovery_blocked.
test('activate samples the reacquisition inventory again when a transient process made it uncertain',async t=>{
 const {f,b}=await secondReleaseFixture(t);
 const r=await deploy.runDeployment({...f.options,argv:['--activate',b.releaseId],phaseRunner:afterValidate(()=>uncertainEntry(f,50))});
 assert.equal(r.code,'DEPLOY_ACTIVATED');assert.equal(readActivation({repositoryRoot:f.root}).releaseId,b.releaseId);assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// Break caught (#206): the refresh path keeping its own single-sample reacquisition.
test('refresh-bootstrap samples the reacquisition inventory again when a transient process made it uncertain',async t=>{
 const {f,b,bootstrap}=await changedHelperFixture(t,'changed selector');
 const r=await deploy.runDeployment({...f.options,argv:['--refresh-bootstrap'],phaseRunner:afterValidate(()=>uncertainEntry(f,50))});
 assert.equal(r.code,'DEPLOY_BOOTSTRAP_REFRESHED');assert.equal(JSON.parse(fs.readFileSync(path.join(bootstrap,'manifest.json'))).sourceReleaseId,b.releaseId);assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// Break caught (#206): a probe that releases its shared admission lease just after validation returns.
test('activate acquires the admission lease again when validation left it briefly contended',async t=>{
 const {f,b}=await secondReleaseFixture(t);let shared;
 try{const r=await deploy.runDeployment({...f.options,argv:['--activate',b.releaseId],phaseRunner:afterValidate(()=>{shared=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true});setTimeout(()=>shared.close(),50);})});assert.equal(r.code,'DEPLOY_ACTIVATED');}finally{shared?.close();}
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// Break caught (#206): a lasting refusal leaving no trace of why reacquisition failed, or the trace breaking recovery.
test('a reacquisition that stays uncertain blocks recovery, records its code and inventory, and still rolls back',async t=>{
 const {f,a,b}=await secondReleaseFixture(t);let entry;
 try{await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',b.releaseId],phaseRunner:afterValidate(()=>{entry=uncertainEntry(f);})}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'maintenance_reacquisition_failed'});}finally{if(entry)fs.rmSync(entry,{recursive:true,force:true});}
 const journal=pendingJournal(f);assert.equal(journal.phase,'recovery_blocked');
 assert.deepEqual(journal.reacquisition,{code:'DEPLOY_INVENTORY_UNCERTAIN',attempts:5,inventory:{clear:false,counts:{tui:0,app_server:0,legacy:0,managed:0},uncertain:1}});
 const r=await f.run(['--rollback']);assert.equal(r.code,'DEPLOY_ROLLED_BACK');assert.equal(readActivation({repositoryRoot:f.root}).releaseId,a.releaseId);assert.equal((await f.run(['--status'])).recoveryPending,0);
});
// Break caught (#206): a lease held through every attempt recorded as something other than contention.
test('a reacquisition that stays contended records the lock code without an inventory',async t=>{
 const {f,b}=await secondReleaseFixture(t);let shared;
 try{await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',b.releaseId],phaseRunner:afterValidate(()=>{shared=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true});})}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'maintenance_reacquisition_failed'});}finally{shared?.close();}
 assert.deepEqual(pendingJournal(f).reacquisition,{code:'DEPLOY_LOCK_CONTENDED',attempts:5,inventory:null});
});
// Break caught (#206): an active consumer being waited out instead of refused on the first sample.
test('a reacquisition that finds an active consumer is refused without another sample',async t=>{
 const {f,b}=await secondReleaseFixture(t);
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',b.releaseId],phaseRunner:afterValidate(()=>{addConsumer(f);setTimeout(()=>fs.rmSync(path.join(f.procRoot,'100'),{recursive:true,force:true}),50);})}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'maintenance_reacquisition_failed'});
 assert.deepEqual(pendingJournal(f).reacquisition,{code:'DEPLOY_CONSUMERS_ACTIVE',attempts:1,inventory:{clear:false,counts:{tui:1,app_server:0,legacy:0,managed:0},uncertain:0}});
});
// Break caught (#206 review): a sample that saw a consumer being sampled again because the same sample was also uncertain.
test('a reacquisition sample that saw a consumer is refused without another sample even when it was also uncertain',async t=>{
 const {f,b}=await secondReleaseFixture(t);
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',b.releaseId],phaseRunner:afterValidate(()=>{addConsumer(f);const entry=uncertainEntry(f);setTimeout(()=>{fs.rmSync(path.join(f.procRoot,'100'),{recursive:true,force:true});fs.rmSync(entry,{recursive:true,force:true});},50);})}),{code:'DEPLOY_RECOVERY_REQUIRED',reason:'maintenance_reacquisition_failed'});
 assert.deepEqual(pendingJournal(f).reacquisition,{code:'DEPLOY_INVENTORY_UNCERTAIN',attempts:1,inventory:{clear:false,counts:{tui:1,app_server:0,legacy:0,managed:0},uncertain:1}});
});


// Guard opt-in is an explicit managed transition, independent of bootstrap refresh.
test('guard observe activation refuses a first installation before wiring', async t => {
 const f=fixture(t);host(f);
 const release=await f.run(['--prepare']);const shape=homeShape(f.home);const phases=[];
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',release.releaseId,'--guard-observe'],phaseRunner:async ({phase})=>{phases.push(phase);}}),
  {code:'DEPLOY_ARGUMENTS_INVALID',reason:'guard_requires_managed_activation'});
 assert.deepEqual(phases,[]);assert.deepEqual(homeShape(f.home),shape);
 assert.equal(readActivation({repositoryRoot:f.root}),null);
 assert.deepEqual(fs.readdirSync(path.join(f.root,'.jhw-runtime')).filter(n=>n.startsWith('.deploy.')),[]);
});
function guardCoordinates(home) {
 return {
  JHW_REGISTRY_DIR:path.join(home,'registry'),JHW_REGISTRY_REMOTE:'origin',JHW_REGISTRY_BRANCH:'main',
  JHW_WORKTREE_ROOT:path.join(home,'worktrees'),JHW_CONTROL_STATE_DIR:path.join(home,'state'),
  JHW_BUILD_HOST:'fixture-host',JHW_GITHUB_OWNER:'fixture-owner',JHW_PROJECT_NUMBER:'1',
  JHW_REGISTRY_REPOSITORY:'fixture-owner/registry',JHW_PREFLIGHT_PROJECT_ITEM_ID:'PVTI_fixture',
  JHW_PREFLIGHT_REGISTRY_ISSUE_NUMBER:'1',
 };
}
function guardObserveControlBuild(f,{productionHook=false,runtimeMode='observe'}={}) {
 return async options=>{
  await f.build(options);
  // Use the real safe reader and value validator in the candidate, independent
  // of the checkout path passed to the wiring worker.
  for(const name of ['private-control-config','config','errors'])write(options.stagingRoot,
   `mcp-server/dist/control/${name}.js`,fs.readFileSync(path.join(source,`../mcp-server/dist/control/${name}.js`)));
  if(productionHook) {
   const mcpRoot=path.join(source,'../mcp-server');
   const version=JSON.parse(fs.readFileSync(path.join(mcpRoot,'package.json'))).version;
   const bundled=spawnSync(path.join(mcpRoot,'node_modules/.bin/rolldown'),[
    'dist/control/hook-adapter.js','--file',path.join(options.stagingRoot,'mcp-server/dist/runtime/hook.cjs'),
    '--format','cjs','--platform','node','--no-codeSplitting','--logLevel','silent',
    '--transform.define',`__JHW_BUNDLED_CONTROL_TOOL_VERSION__:${JSON.stringify(version)}`,
   ],{cwd:mcpRoot,encoding:'utf8'});
   assert.equal(bundled.status,0,bundled.stderr);fs.chmodSync(path.join(options.stagingRoot,'mcp-server/dist/runtime/hook.cjs'),0o755);
  }
  const counts={PENDING:0,APPROVED:0,CONSUMED:0,COMPLETED:0,FAILED:0,EXPIRED:0,total:0};
  const coverage={prompt_origin:'ok',pre_tool_block:'ok',post_tool_correlation:'ok',execution_recheck:'pending',enforced:false};
  const unsupported={prompt_origin:'unsupported',pre_tool_block:'unsupported',post_tool_correlation:'unsupported',execution_recheck:'pending',enforced:false};
  const diagnostic={command:'guard preflight',result:{status:'NO-GO',code:'GUARD_UNAVAILABLE',diagnostics:{protocol_version:1,runtime_mode:runtimeMode,request_state:{safety:'not_initialized',counts},digest_key:{safety:'not_initialized'},registry_claims:{availability:'unavailable'},adapter_coverage:{claude:coverage,codex:coverage,gemini:unsupported,opencode:unsupported}}}};
  const control=`#!/usr/bin/env node\nconsole.error(${JSON.stringify(JSON.stringify(diagnostic))});process.exitCode=78;`;
  for(const file of ['mcp-server/dist/control/cli.js','mcp-server/dist/runtime/control.cjs'])write(options.stagingRoot,file,control,0o755);
 };
}
async function guardTransitionFixture(t,{provisioned=false,generation2=false,...buildOptions}={}) {
 const f=fixture(t);host(f);
 for(const directory of ['.claude','.codex','.config/jhw-control'])fs.mkdirSync(path.join(f.home,directory),{recursive:true,mode:0o700});
 // Freeze the actual pre-feature retained helpers, not the new helper with a label.
 for(const name of ['install-wiring.sh','install-config.mjs']) {
  const retained=spawnSync('git',['show',`50c9fe70c30ad7d9859bd2b9f31c84144d4dd140:scripts/${name}`],{cwd:path.dirname(source)});
  assert.equal(retained.status,0);write(f.root,`scripts/${name}`,retained.stdout);
 }
 const original={'.claude/settings.json':'{"hooks":{},"fixture":"claude foreign"}\n','.codex/hooks.json':'{"hooks":{},"fixture":"codex foreign"}\n'};
 for(const [file,bytes] of Object.entries(original))write(f.home,file,bytes,0o600);
 const coordinates=guardCoordinates(f.home);
 const old=provisioned?await deploy.runDeployment({...f.options,build:guardObserveControlBuild(f,{runtimeMode:'enforce'}),argv:['--prepare']}):await f.run(['--prepare']);
 await deploy.runDeployment({...f.options,environment:provisioned?{...process.env,...coordinates}:process.env,argv:['--activate',old.releaseId]});
 const baseline=Object.fromEntries(Object.keys(original).map(file=>[file,fs.readFileSync(path.join(f.home,file))]));
 if(buildOptions.productionHook) {
  fs.mkdirSync(coordinates.JHW_REGISTRY_DIR,{mode:0o700});
  const environment={HOME:f.home,PATH:'/usr/bin:/bin',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
  for(const args of [['init','-q','--initial-branch=main'],['config','user.name','Guard fixture'],
   ['config','user.email','guard@example.invalid'],['commit','--allow-empty','-qm','fixture']]) {
   const result=spawnSync('/usr/bin/git',args,{cwd:coordinates.JHW_REGISTRY_DIR,env:environment,encoding:'utf8'});
   assert.equal(result.status,0,result.stderr);
  }
 }
 const controlEnv=write(f.home,'.config/jhw-control/control.env',Object.entries(coordinates).map(([key,value])=>`${key}=${value}\n`).join(''),0o600);
 for(const name of ['install-wiring.sh','install-config.mjs'])write(f.root,`scripts/${name}`,fs.readFileSync(path.join(source,name)));
 write(f.root,'skills/claude/task.md','new guard transition fixture');
 if(generation2)write(f.root,'mcp-server/src/control/runtime-compatibility.json','{"version":1,"generation":2,"guardFloor":1}\n');
 const candidate=await deploy.runDeployment({...f.options,build:guardObserveControlBuild(f,buildOptions),argv:['--prepare']});
 return {f,old,candidate,baseline,original,coordinates,controlEnv,policy:path.join(f.home,'.config/jhw-control/guard-policy.json')};
}
function invokeFreshGuardHooks(f,coordinates) {
 const environment={...process.env,HOME:f.home,PATH:[path.dirname(process.execPath),'/usr/bin','/bin'].join(':')};
 for(const key of [...Object.keys(coordinates),'JHW_GUARD_MODE','JHW_GUARD_ALLOW_OBSERVE','NODE_OPTIONS','NODE_PATH'])delete environment[key];
 return ['claude','codex'].map(adapter=>{
  const file=path.join(f.home,adapter==='claude'?'.claude/settings.json':'.codex/hooks.json');
  const command=JSON.parse(fs.readFileSync(file)).hooks.PreToolUse[0].hooks[0].command;
  const payload={session_id:'fresh-install-session',cwd:f.root,hook_event_name:'PreToolUse',
   tool_name:'Read',tool_input:{file_path:'skills/claude/task.md'},tool_use_id:'fixture-read',
   ...(adapter==='codex'?{model:'fixture-model',permission_mode:'default',transcript_path:null,turn_id:'fixture-turn'}:{})};
  const result=spawnSync('/bin/bash',['-c',command],{env:environment,input:JSON.stringify(payload),encoding:'utf8',timeout:15000});
  assert.equal(result.status,0,result.stderr);return {adapter,output:JSON.parse(result.stdout)};
 });
}
test('guard observe refuses missing private coordinates despite inherited coordinates before managed activation mutates wiring',async t=>{
 const {f,candidate,coordinates,controlEnv,policy}=await guardTransitionFixture(t,{productionHook:true,provisioned:true});
 fs.unlinkSync(controlEnv);
 const before=homeShape(f.home),pointer=readActivation({repositoryRoot:f.root});const phases=[];
 let failure;
 try {await deploy.runDeployment({...f.options,environment:{...process.env,...coordinates},
  argv:['--activate',candidate.releaseId,'--guard-observe'],phaseRunner:async options=>{phases.push(options.phase);return deploy.wiringPhase(options);}});}
 catch(cause){failure=cause;}
 if(!failure)for(const {adapter,output} of invokeFreshGuardHooks(f,coordinates))
  t.diagnostic(`${adapter} fresh hook after incorrectly accepted activation: ${JSON.stringify(output)}`);
 assert.equal(failure?.code,'DEPLOY_WIRING_CONFLICT','missing private coordinates must refuse activation');
 assert.deepEqual(phases,['verify']);assert.deepEqual(homeShape(f.home),before);
 assert.deepEqual(readActivation({repositoryRoot:f.root}),pointer);assert.equal(fs.existsSync(policy),false);
 assert.equal(fs.existsSync(controlEnv),false,'inherited coordinates never provision the private file');
});
test('guard observe activation supplies both generated hooks in fresh processes without explicit coordinates',async t=>{
 const {f,candidate,coordinates,controlEnv}=await guardTransitionFixture(t,{productionHook:true,provisioned:true});
 const identity=()=>{const info=fs.statSync(controlEnv,{bigint:true});return [info.dev,info.ino,info.uid,info.gid,info.mode,info.nlink,info.size,info.ctimeNs,info.mtimeNs];};
 const before=fs.readFileSync(controlEnv),originalIdentity=identity();
 const result=await deploy.runDeployment({...f.options,environment:{...process.env,...coordinates},argv:['--activate',candidate.releaseId,'--guard-observe']});
 assert.equal(result.code,'DEPLOY_ACTIVATED');
 for(const {output} of invokeFreshGuardHooks(f,coordinates))assert.deepEqual(output,{hookSpecificOutput:{hookEventName:'PreToolUse'}});
 assert.deepEqual(fs.readFileSync(controlEnv),before);assert.deepEqual(identity(),originalIdentity);
 assert.equal(fs.existsSync(path.join(f.home,'state/guard-digest.key')),true,'real hook composition selected the private state directory');
});
test('guard observe managed activation preserves evidence and restores old retained wiring on rollback', async t => {
 const {f,old,candidate,baseline,original,policy}=await guardTransitionFixture(t);
 const phases=[];
 const result=await deploy.runDeployment({...f.options,argv:['--activate',candidate.releaseId,'--guard-observe'],phaseRunner:async options=>{phases.push(options.phase);return deploy.wiringPhase(options);}});
 assert.equal(result.code,'DEPLOY_ACTIVATED');assert.equal(result.unprotected,false);
 assert.equal(result.runtime_mode,'observe');assert.equal(result.enforced,false);
 assert.equal(phases[0],'verify');assert.ok(phases.includes('wire'));
 assert.deepEqual(JSON.parse(fs.readFileSync(policy)),{version:1,mode:'observe'});assert.equal(fs.statSync(policy).mode&0o7777,0o600);
 for(const file of Object.keys(original))for(const event of ['UserPromptSubmit','PreToolUse','PostToolUse','SessionEnd'])
  assert.ok(JSON.parse(fs.readFileSync(path.join(f.home,file))).hooks[event].some(group=>group.hooks.some(handler=>handler.command?.includes('jhw-control-hook'))));
 const journals=fs.readdirSync(path.join(f.root,'.jhw-runtime')).filter(n=>n.startsWith('.deploy.')).map(name=>path.join(f.root,'.jhw-runtime',name));
 const transitions=journals.filter(directory=>{try{return JSON.parse(fs.readFileSync(path.join(directory,'before.json'))).kind==='guard-observe-transition';}catch{return false;}});
 assert.equal(transitions.length,1);assert.equal(JSON.parse(fs.readFileSync(path.join(transitions[0],'before.json'))).status,'finalized');
 const rollback=await f.run(['--rollback']);assert.equal(rollback.releaseId,old.releaseId);
 assert.equal(fs.existsSync(policy),false);
 for(const [file,bytes] of Object.entries(baseline))assert.deepEqual(fs.readFileSync(path.join(f.home,file)),bytes);
 assert.equal(JSON.parse(fs.readFileSync(path.join(transitions[0],'before.json'))).status,'finalized','forward audit evidence is immutable during reverse restore');
});

test('guard observe explicit rollback resumes a reverse journal after ready sync interruption', async t => {
 const {f,old,candidate,baseline,policy}=await guardTransitionFixture(t);
 await f.run(['--activate',candidate.releaseId,'--guard-observe']);
 const sync=fs.fsyncSync;let interrupted=false;
 fs.fsyncSync=function(fd){
  const target=fs.readlinkSync(`/proc/self/fd/${fd}`);
  if(!interrupted&&path.basename(target).startsWith('.jhw-guard-ready.')){
   interrupted=true;throw Error('bounded ready data sync interruption');
  }
  return sync.apply(this,arguments);
 };
 try{await assert.rejects(f.run(['--rollback']),{code:'DEPLOY_FAILED'});}
 finally{fs.fsyncSync=sync;}
 assert.equal(interrupted,true);
 assert.equal((await f.run(['--status'])).recoveryPending,1);
 const runtime=path.join(f.root,'.jhw-runtime');
 const journals=fs.readdirSync(runtime).filter(name=>name.startsWith('.deploy.')).sort();
 const unlink=fs.unlinkSync;let interruptedAgain=false;
 fs.unlinkSync=function(file){
  const result=unlink.apply(this,arguments);
  if(!interruptedAgain&&path.basename(String(file)).startsWith('.jhw-guard-restore.')){
   interruptedAgain=true;throw Error('bounded capture cleanup interruption');
  }
  return result;
 };
 try{await assert.rejects(f.run(['--rollback']),{code:'DEPLOY_FAILED'});}
 finally{fs.unlinkSync=unlink;}
 assert.equal(interruptedAgain,true);
 assert.equal((await f.run(['--status'])).recoveryPending,1);
 assert.deepEqual(fs.readdirSync(runtime).filter(name=>name.startsWith('.deploy.')).sort(),journals,
  'repeated explicit retries keep one exact reverse intent instead of accumulating pending journals');
 const resumed=await f.run(['--rollback']);
 assert.equal(resumed.code,'DEPLOY_ROLLED_BACK');assert.equal(resumed.releaseId,old.releaseId);
 assert.equal(fs.existsSync(policy),false);assert.equal((await f.run(['--status'])).recoveryPending,0);
 for(const [file,bytes] of Object.entries(baseline))assert.deepEqual(fs.readFileSync(path.join(f.home,file)),bytes);
});


test('guard observe failed validation requires explicit rollback of policy and both hook configs', async t => {
 const {f,old,candidate,baseline,policy}=await guardTransitionFixture(t);
 await assert.rejects(deploy.runDeployment({...f.options,argv:['--activate',candidate.releaseId,'--guard-observe'],phaseRunner:async options=>{
  if(options.phase==='validate')throw new Error('bounded guard validation fault');
  return deploy.wiringPhase(options);
 }}),{code:'DEPLOY_VALIDATION_FAILED'});
 assert.equal(readActivation({repositoryRoot:f.root}).releaseId,candidate.releaseId);
 assert.equal((await f.run(['--status'])).recoveryPending,1);assert.equal(fs.existsSync(policy),true);
 const result=await f.run(['--rollback']);assert.equal(result.releaseId,old.releaseId);
 assert.equal(fs.existsSync(policy),false);assert.equal((await f.run(['--status'])).recoveryPending,0);
 for(const [file,bytes] of Object.entries(baseline))assert.deepEqual(fs.readFileSync(path.join(f.home,file)),bytes);
});

test('guard observe pointer-intent crash at origin cannot complete without restoring the files', async t => {
 const {f,old,candidate,baseline,policy}=await guardTransitionFixture(t);
 const modulePath=path.join(source,'runtime-deploy.mjs');
 const childCode=`import fs from 'node:fs';import path from 'node:path';import {runDeployment} from ${JSON.stringify(pathToFileURL(modulePath).href)};
 const options=${JSON.stringify({repositoryRoot:f.root,home:f.home,procRoot:f.procRoot,argv:['--activate',candidate.releaseId,'--guard-observe']})};
 const rename=fs.renameSync;fs.renameSync=function(from,to){if(path.basename(String(to))==='current'&&fs.realpathSync(path.dirname(String(to)))===options.repositoryRoot+'/.jhw-runtime')process.exit(86);return rename.apply(this,arguments);};
 await runDeployment(options);process.exit(87);`;
 const result=spawnSync(process.execPath,['--input-type=module','-'],{input:childCode,env:{HOME:f.home,PATH:[path.dirname(process.execPath),'/usr/bin','/bin'].join(':'),LANG:'C',LC_ALL:'C'},encoding:'utf8',timeout:30000});
 assert.equal(result.status,86,result.stderr);
 assert.equal(readActivation({repositoryRoot:f.root}).releaseId,old.releaseId);
 assert.equal(fs.existsSync(policy),true,'wire is published while the pointer remains at origin');
 assert.equal((await f.run(['--status'])).recoveryPending,1);
 const rollback=await f.run(['--rollback']);assert.equal(rollback.releaseId,old.releaseId);
 assert.equal(fs.existsSync(policy),false);assert.equal((await f.run(['--status'])).recoveryPending,0);
 for(const [file,bytes] of Object.entries(baseline))assert.deepEqual(fs.readFileSync(path.join(f.home,file)),bytes);
});

for(const interrupted of [false,true])test(`guard observe legacy migration rollback restores A hooks and policy${interrupted?' after interruption':''}`,async t=>{
 const {f,old,candidate,baseline,policy}=await guardTransitionFixture(t,{generation2:true});
 await f.run(['--activate',candidate.releaseId,'--guard-observe']);await f.run(['--migrate-codex-config']);await f.run(['--refresh-bootstrap']);
 assert.equal(readActivation({repositoryRoot:f.root}).version,2);assert.equal(fs.existsSync(policy),true);
 if(interrupted){const result=interruptTransition(f,['--rollback'],'migration_guard_restored');assert.equal(result.status,73,result.stderr);}
 const result=await f.run(['--rollback']);assert.equal(result.releaseId,old.releaseId);assert.equal(fs.existsSync(policy),false);
 for(const [file,bytes] of Object.entries(baseline))assert.deepEqual(fs.readFileSync(path.join(f.home,file)),bytes);
 assert.equal((await f.run(['--status'])).recoveryPending,0);
});

for(const change of ['journal-moved','evidence-missing','evidence-inode','evidence-bytes'])test(`legacy rollback requires sealed guard evidence before mutation: ${change}`,async t=>{
 const {f,candidate}=await guardTransitionFixture(t,{generation2:true});
 await f.run(['--activate',candidate.releaseId,'--guard-observe']);await f.run(['--migrate-codex-config']);await f.run(['--refresh-bootstrap']);
 const runtime=path.join(f.root,'.jhw-runtime'),current=readActivation({repositoryRoot:f.root});
 const root=contentSnapshot(path.join(runtime,'bootstrap')),home=contentSnapshot(f.home);
 const anchor=JSON.parse(fs.readFileSync(path.join(runtime,'v2/migrations',current.migrationId,'anchor.json')));
 const journal=path.join(runtime,anchor.legacyReceipt.journal),evidence=path.join(journal,'before.json');
 if(change==='journal-moved')fs.renameSync(journal,`${journal}.saved`);
 if(change==='evidence-missing')fs.renameSync(evidence,path.join(runtime,'saved-before'));
 if(change==='evidence-inode'){const bytes=fs.readFileSync(evidence);fs.renameSync(evidence,path.join(runtime,'saved-before'));fs.writeFileSync(evidence,bytes,{mode:0o600});}
 if(change==='evidence-bytes')fs.appendFileSync(evidence,'\n');
 await assert.rejects(f.run(['--rollback']));
 assert.deepEqual(readActivation({repositoryRoot:f.root}),current);assert.deepEqual(contentSnapshot(path.join(runtime,'bootstrap')),root);assert.deepEqual(contentSnapshot(f.home),home);
});

test('guard observe survives normal activation refresh and an intermediate rollback', async t => {
 const {f,old,candidate,baseline,policy}=await guardTransitionFixture(t);
 await f.run(['--activate',candidate.releaseId,'--guard-observe']);
 const observed=fs.readFileSync(policy);
 write(f.root,'skills/claude/task.md','third policy-aware fixture');
 const next=await deploy.runDeployment({...f.options,build:guardObserveControlBuild(f),argv:['--prepare']});
 const activated=await f.run(['--activate',next.releaseId]);assert.equal(activated.runtime_mode,'observe');assert.equal(activated.enforced,false);
 await f.run(['--refresh-bootstrap']);assert.deepEqual(fs.readFileSync(policy),observed);
 const intermediate=await f.run(['--rollback']);assert.equal(intermediate.releaseId,candidate.releaseId);assert.deepEqual(fs.readFileSync(policy),observed);
 const restored=await f.run(['--rollback']);assert.equal(restored.releaseId,old.releaseId);assert.equal(fs.existsSync(policy),false);
 for(const [file,bytes] of Object.entries(baseline))assert.deepEqual(fs.readFileSync(path.join(f.home,file)),bytes);
});

test('guard observe rollback preserves a later foreign hook edit and keeps recovery pending', async t => {
 const {f,candidate,policy}=await guardTransitionFixture(t);
 await f.run(['--activate',candidate.releaseId,'--guard-observe']);
 const file=path.join(f.home,'.claude/settings.json');const current=JSON.parse(fs.readFileSync(file));
 current.foreign_after_transition='preserve this later edit';fs.writeFileSync(file,JSON.stringify(current)+'\n');
 const edited=fs.readFileSync(file);const observed=fs.readFileSync(policy);const pointer=readActivation({repositoryRoot:f.root});
 await assert.rejects(f.run(['--rollback']),{code:'DEPLOY_RECOVERY_REQUIRED'});
 assert.deepEqual(fs.readFileSync(file),edited);assert.deepEqual(fs.readFileSync(policy),observed);
 assert.deepEqual(readActivation({repositoryRoot:f.root}),pointer);assert.equal((await f.run(['--status'])).recoveryPending,1);
});
