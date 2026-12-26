import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { acquireLease } from './runtime-safety.mjs';
import { prepareRelease, publishActivation } from './runtime-store.mjs';
import {removeRuntimeFixture} from './test-support/runtime-fixture-cleanup.mjs';

const entry = await import('./runtime-entry.mjs').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});
const source = path.dirname(fileURLToPath(import.meta.url));
const helpers = ['runtime-entry.mjs', 'runtime-safety.mjs', 'runtime-store.mjs', 'jhw-runtime-entry', 'jhw-runtime-control', 'jhw-runtime-hook'];
function write(root, name, bytes, mode = 0o644) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  fs.writeFileSync(file, bytes, { mode });
  fs.chmodSync(file, mode);
  return file;
}
function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}
async function fixture(t, body = "process.stdin.pipe(process.stdout); process.stderr.write('fixture-stderr\\n'); process.stdin.on('end', () => { process.exitCode = 23; });", hookBody = "process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse'}})+'\\n');", helperEdits = {}, runtimeOptions = {}) {
  assert.equal(typeof entry.installBootstrap, 'function', 'complete validated bootstrap installation must exist');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jhw-entry-test-'));
  fs.chmodSync(root, 0o700);
  t.after(() => removeRuntimeFixture(root));
  for (const [name, bytes] of Object.entries({ '.gitignore':'.jhw-runtime/\n', 'mcp-server/package.json':'{"type":"module"}', 'mcp-server/package-lock.json':'{"lockfileVersion":3}', 'mcp-server/tsconfig.json':'{}', 'mcp-server/src/index.ts':'export {};', 'mcp-server/scripts/clean-dist.mjs':'', 'scripts/sync-codex-skills.mjs':'', 'skills/claude/task.md':'fixture' })) write(root, name, bytes);
  for (const name of [...helpers, 'runtime-prune.mjs', 'jhw-control-hook']) {
    const original=fs.readFileSync(path.join(source,name));
    write(root,`scripts/${name}`,helperEdits[name] ? helperEdits[name](original.toString(),root) : original,name.startsWith('jhw-') ? 0o755 : 0o644);
  }
  git(root, ['init', '-q']); git(root, ['add', '.']);
  git(root, ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']);
  const prepare = () => prepareRelease({ repositoryRoot: root, build: async ({stagingRoot}) => {
    const targetBody=typeof body==='function' ? body(root) : body;
    const resolvedHookBody=typeof hookBody==='function' ? hookBody(root) : hookBody;
    const bundleBody=typeof runtimeOptions.bundleBody==='function' ? runtimeOptions.bundleBody(root) : runtimeOptions.bundleBody ?? targetBody;
    const hookBundleBody=typeof runtimeOptions.hookBundleBody==='function' ? runtimeOptions.hookBundleBody(root) : runtimeOptions.hookBundleBody ?? resolvedHookBody;
    write(stagingRoot, 'mcp-server/dist/index.js', targetBody);
    write(stagingRoot, 'mcp-server/dist/control/cli.js', '#!/usr/bin/env node\n'+targetBody, 0o755);
    write(stagingRoot, 'mcp-server/dist/control/hook-adapter.js', '#!/usr/bin/env node\n'+resolvedHookBody, 0o755);
    write(stagingRoot, 'mcp-server/dist/runtime/mcp.cjs', bundleBody);
    write(stagingRoot, 'mcp-server/dist/runtime/control.cjs', '#!/usr/bin/env node\n'+bundleBody, 0o755);
    write(stagingRoot, 'mcp-server/dist/runtime/hook.cjs', '#!/usr/bin/env node\n'+hookBundleBody, 0o755);
    runtimeOptions.extraBuild?.(stagingRoot,root);
    fs.mkdirSync(path.join(stagingRoot, 'mcp-server/node_modules'), { recursive: true, mode: 0o755 });
  }});
  const release = await prepare();
  const deploy = acquireLease(path.join(root,'.jhw-runtime/deploy.lock'));
  const lease = acquireLease(path.join(root,'.jhw-runtime/admission.lock'), { create:true });
  let activation;
  try {
    await entry.installBootstrap({ repositoryRoot:root, releaseId:release.releaseId });
    activation = publishActivation({ repositoryRoot:root, releaseId:release.releaseId, expectedCurrent:null });
  } finally { lease.close(); deploy.close(); }
  return { root, release, activation, prepare, bootstrap:path.join(root,'.jhw-runtime/bootstrap'), lock:path.join(root,'.jhw-runtime/admission.lock') };
}
// The single stderr line jhw-control-host accepts with a nonzero control exit.
const controlError = code => `${JSON.stringify({ error:{ code } })}\n`;
function run(f, name = 'jhw-runtime-entry', args = ['mcp'], input = '', options = {}) {
  return spawnSync(path.join(f.bootstrap,name), args, {
    input, encoding:'utf8', timeout:12000,
    ...(options.cwd ? { cwd:options.cwd } : {}),
    ...(options.env ? { env:options.env } : {}),
  });
}
function start(f, name = 'jhw-runtime-entry', args = ['mcp'], options = {}) {
  const child = spawn(path.join(f.bootstrap,name), args, {
    stdio:['pipe','pipe','pipe'],
    ...(options.cwd ? { cwd:options.cwd } : {}),
    ...(options.env ? { env:options.env } : {}),
  });
  let out = ''; let err = '';
  child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { err += chunk; });
  return { child, output:() => out, error:() => err, done:once(child,'close') };
}
async function until(check, text='condition') {
  const stop = Date.now()+8000;
  while (!check()) {
    if (Date.now()>stop) assert.fail(`timed out: ${text}`);
    await new Promise(resolve => setTimeout(resolve,10));
  }
}
function contended(file) { assert.throws(() => acquireLease(file), error => error.code === 'DEPLOY_LOCK_CONTENDED'); }
function hookFailure(event, code) {
  if (event === 'SessionEnd') return {};
  if (event === 'PostToolUse') return {systemMessage:code};
  if (event === 'UserPromptSubmit') return {hookSpecificOutput:{hookEventName:event,additionalContext:code},systemMessage:code};
  return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:code},systemMessage:code};
}

function bundledControlVersion(t, version) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'jhw-version-bundle-'));
  fs.chmodSync(root,0o700); t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const input=path.join(root,'entry.mjs'); const output=path.join(root,'control.cjs');
  const versionModule=pathToFileURL(path.join(source,'../mcp-server/src/control/version.ts')).href;
  fs.writeFileSync(input,`import { CONTROL_TOOL_VERSION } from ${JSON.stringify(versionModule)}; process.stdout.write(CONTROL_TOOL_VERSION);\n`,{mode:0o600});
  const bundler=path.join(source,'../mcp-server/node_modules/.bin/rolldown');
  const result=spawnSync(bundler,[input,'--file',output,'--format','cjs','--platform','node','--no-codeSplitting',
    '--minify','--logLevel','silent','--transform.define',`__JHW_BUNDLED_CONTROL_TOOL_VERSION__:${JSON.stringify(version)}`],
    {encoding:'utf8',timeout:12000});
  assert.equal(result.status,0,result.stderr);
  const bytes=fs.readFileSync(output,'utf8');
  assert.equal(bytes.includes('package.json'),false,'managed version bundle must not retain the metadata pathname');
  return bytes;
}

function bundledEntry(t, name, input) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),`jhw-${name}-bundle-`));
  fs.chmodSync(root,0o700); t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const output=path.join(root,`${name}.cjs`);
  const bundler=path.join(source,'../mcp-server/node_modules/.bin/rolldown');
  const result=spawnSync(bundler,[input,'--file',output,'--format','cjs','--platform','node','--no-codeSplitting',
    '--minify','--logLevel','silent','--transform.define','__JHW_BUNDLED_CONTROL_TOOL_VERSION__:"1.0.0"'],
    {encoding:'utf8',timeout:12000});
  assert.equal(result.status,0,result.stderr);
  return fs.readFileSync(output,'utf8').replace(/^#![^\n]*\n/,'');
}

function bundledCredentialProbe(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'jhw-credential-probe-source-'));
  fs.chmodSync(root,0o700); t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const input=path.join(root,'credential-probe.mjs');
  const envModule=pathToFileURL(path.join(source,'../mcp-server/src/env.ts')).href;
  const clientModule=pathToFileURL(path.join(source,'../mcp-server/src/notion-client.ts')).href;
  fs.writeFileSync(input,`import {loadNotionEnv} from ${JSON.stringify(envModule)}; import {getNotionClient} from ${JSON.stringify(clientModule)}; loadNotionEnv(); getNotionClient(); process.stdout.write(process.env.NOTION_API_KEY ?? 'credential-missing');\n`,{mode:0o600});
  return bundledEntry(t,'credential-probe',input);
}

// Break caught: bootstrap publication with missing/unverified helpers, or prepare replacing live bootstrap.
test('complete validated bootstrap is stable across preparation and identical installation', async t => {
  const f = await fixture(t);
  const before = fs.readFileSync(path.join(f.bootstrap,'manifest.json'));
  const manifest = entry.validateBootstrap({repositoryRoot:f.root});
  assert.equal(manifest.sourceReleaseId, f.release.releaseId);
  assert.equal(manifest.files.length,6);
  await f.prepare();
  const result = await entry.installBootstrap({repositoryRoot:f.root,releaseId:f.release.releaseId});
  assert.equal(result.previousDirectory,null);
  assert.deepEqual(fs.readFileSync(path.join(f.bootstrap,'manifest.json')),before);
  for (const file of manifest.files) assert.equal(fs.lstatSync(path.join(f.bootstrap,file.name)).mode & 0o777, file.name.startsWith('jhw-') ? 0o755 : 0o644);
});

test('legacy bootstrap remains executable beside the v2 router path', async t => {
  const f = await fixture(t, "process.stdin.pipe(process.stdout);");
  const legacyResult = run(f, 'jhw-runtime-entry', ['mcp'], 'legacy\n');
  assert.equal(legacyResult.status, 0);
  assert.equal(legacyResult.stdout, 'legacy\n');
});

// Break caught: accepting arbitrary selectors or printing deployment metadata to MCP transport.
test('closed selectors preserve stdio and status for MCP and bound control launcher', async t => {
  const f = await fixture(t);
  for (const [name,args] of [['jhw-runtime-entry',['mcp']],['jhw-runtime-control',[]]]) {
    const result = run(f,name,args,'input bytes\n');
    assert.equal(result.status,23,result.stderr); assert.equal(result.stdout,'input bytes\n'); assert.equal(result.stderr,'fixture-stderr\n');
  }
  for (const selector of ['../mcp','/bin/sh','hook-core','constructor','']) {
    const result = run(f,'jhw-runtime-entry',[selector]);
    assert.equal(result.status,75); assert.equal(result.stdout,''); assert.equal(result.stderr,'DEPLOY_SELECTOR_INVALID\n');
  }
});

// Break caught: a control selector that jhw-control-host cannot run as `node <link>`,
// or one that falls back to the PATH interpreter under the launcher's fixed PATH.
test('control selector runs under the invoking node the way jhw-control-host calls it', async t => {
  const f = await fixture(t); const bin = path.join(f.root,'bin'); fs.mkdirSync(bin,{mode:0o700});
  fs.symlinkSync('/usr/bin/false',path.join(bin,'node'));
  fs.symlinkSync(path.join(f.bootstrap,'jhw-runtime-control'),path.join(bin,'jhw-control'));
  for (const selector of [fs.realpathSync(path.join(f.bootstrap,'jhw-runtime-control')),path.join(bin,'jhw-control')]) {
    const result = spawnSync(process.execPath,[selector],{input:'input bytes\n',encoding:'utf8',timeout:12000,env:{...process.env,PATH:bin}});
    assert.equal(result.status,23,result.stderr); assert.equal(result.stdout,'input bytes\n'); assert.equal(result.stderr,'fixture-stderr\n');
  }
});

// Break caught: the control selector loading a missing, symlinked or non-executable entry.
test('control selector refuses an invalid sibling entry under both launch forms', async t => {
  const f = await fixture(t);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'jhw-control-selector-')); t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const selector = path.join(directory,'jhw-runtime-control'); const sibling = path.join(directory,'jhw-runtime-entry');
  fs.copyFileSync(path.join(f.bootstrap,'jhw-runtime-control'),selector); fs.chmodSync(selector,0o755);
  for (const arrange of [()=>{}, ()=>fs.symlinkSync(path.join(f.bootstrap,'jhw-runtime-entry'),sibling), ()=>fs.writeFileSync(sibling,'',{mode:0o644})]) {
    fs.rmSync(sibling,{force:true}); arrange();
    for (const [file,args] of [[process.execPath,[selector]],[selector,[]]]) {
      const result = spawnSync(file,args,{encoding:'utf8',timeout:12000});
      assert.equal(result.status,75,result.stderr); assert.equal(result.stdout,''); assert.equal(result.stderr,controlError('DEPLOY_BOOTSTRAP_INVALID'));
    }
  }
});

// Break caught: reading current before lock acquisition or starting a child under maintenance.
test('exclusive admission denies before reading corrupt current or executing any child', async t => {
  const f = await fixture(t);
  fs.unlinkSync(path.join(f.root,'.jhw-runtime/current'));
  fs.symlinkSync('invalid',path.join(f.root,'.jhw-runtime/current'));
  const lock = acquireLease(f.lock);
  try {
    const result = run(f); assert.equal(result.status,75); assert.equal(result.stdout,''); assert.equal(result.stderr,'DEPLOY_MAINTENANCE\n');
    // Break caught: a control entry failure that jhw-control-host can only report as CONTROL_OUTPUT_INVALID.
    const control = run(f,'jhw-runtime-control',[]); assert.equal(control.status,75); assert.equal(control.stdout,''); assert.equal(control.stderr,controlError('DEPLOY_MAINTENANCE'));
  } finally { lock.close(); }
  const result = run(f); assert.equal(result.status,75); assert.equal(result.stdout,''); assert.match(result.stderr,/^DEPLOY_[A-Z_]+\n$/);
  const control = run(f,'jhw-runtime-control',[]); assert.equal(control.status,75); assert.equal(control.stdout,''); assert.match(control.stderr,/^\{"error":\{"code":"DEPLOY_[A-Z_]+"\}\}\n$/);
});

// Break caught: closing the lease when spawn returns rather than when the child exits.
test('real running child excludes writers for its entire lifetime', async t => {
  const f = await fixture(t,"process.stdout.write('READY\\n'); process.stdin.resume(); process.stdin.on('end',()=>process.exit(7));");
  const p = start(f); await until(()=>p.output().includes('READY'));
  contended(f.lock); p.child.stdin.end(); const [status] = await p.done; assert.equal(status,7);
  const lock = acquireLease(f.lock); lock.close();
});

// Break caught: explicit LOCK_UN, or omission of the inherited child descriptor.
test('child retains admission after its fixture supervisor is killed', async t => {
  const f = await fixture(t,root=>`import fs from 'node:fs'; process.stdout.write('READY\\n'); const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(path.join(root,'child-go'))})) {clearInterval(timer); process.exit(0);}},10);`,undefined,{}, {
    bundleBody:root=>`const fs=require('node:fs'); process.stdout.write('READY\\n'); const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(path.join(root,'child-go'))})) {clearInterval(timer); process.exit(0);}},10);`,
  });
  const p = start(f); await until(()=>p.output().includes('READY'));
  const exited = once(p.child,'exit'); p.child.kill('SIGKILL'); await exited;
  contended(f.lock); fs.writeFileSync(path.join(f.root,'child-go'),'go'); await p.done;
  const lock = acquireLease(f.lock); lock.close();
});

for (const event of ['PreToolUse','UserPromptSubmit','PostToolUse','SessionEnd']) {
  // Break caught: hook contention falling open or using the wrong event response shape.
  test(`hook ${event} maintenance failure is bounded and adapter-compatible`, async t => {
    const f = await fixture(t); const lock = acquireLease(f.lock);
    try { for (const adapter of ['claude','codex']) {
      const result = run(f,'jhw-runtime-hook',['--adapter',adapter,'--event',event],'{}');
      assert.equal(result.status,0,result.stderr); assert.equal(result.stderr,'');
      assert.deepEqual(JSON.parse(result.stdout),hookFailure(event,'DEPLOY_MAINTENANCE')); assert.ok(result.stdout.length<512);
    }} finally { lock.close(); }
  });
}

// Break caught: bypassing the release's bounded hook protocol wrapper.
test('hook admission executes the pinned validation runner and rejects malformed core output', async t => {
  const f = await fixture(t,undefined,"process.stdout.write('not-json');");
  const result = run(f,'jhw-runtime-hook',['--adapter','claude','--event','PreToolUse'],'{}');
  assert.equal(result.status,0,result.stderr); assert.deepEqual(JSON.parse(result.stdout),hookFailure('PreToolUse','GUARD_UNAVAILABLE'));
});

// Break caught: importing a tampered helper before checking its digest.
test('tampered bootstrap helper never executes and hook still denies', async t => {
  const f = await fixture(t);
  const sentinel = path.join(f.root,'executed');
  fs.appendFileSync(path.join(f.bootstrap,'runtime-safety.mjs'), `\nfs.writeFileSync(${JSON.stringify(sentinel)},'bad');\n`);
  const result = run(f,'jhw-runtime-hook',['--adapter','claude','--event','PreToolUse'],'{}');
  assert.equal(result.status,0); assert.deepEqual(JSON.parse(result.stdout),hookFailure('PreToolUse','DEPLOY_BOOTSTRAP_INVALID'));
  assert.equal(fs.existsSync(sentinel),false);
});

for (const variant of ['extra-key','missing-file','extra-file','unsafe-mode','symlink','hardlink']) {
  // Break caught: trusting malformed manifest or unsafe bootstrap filesystem records.
  test(`bootstrap refuses ${variant}`, async t => {
    const f = await fixture(t); const file = path.join(f.bootstrap,'runtime-store.mjs');
    if (variant === 'extra-key') { const p = path.join(f.bootstrap,'manifest.json'); const m=JSON.parse(fs.readFileSync(p)); m.untrusted=true; fs.writeFileSync(p,JSON.stringify(m)); }
    if (variant === 'missing-file') fs.unlinkSync(file);
    if (variant === 'extra-file') write(f.bootstrap,'extra.mjs','');
    if (variant === 'unsafe-mode') fs.chmodSync(file,0o664);
    if (variant === 'symlink') { fs.unlinkSync(file); fs.symlinkSync(path.join(f.root,'scripts/runtime-store.mjs'),file); }
    if (variant === 'hardlink') fs.linkSync(file,path.join(f.root,'alias'));
    const result=run(f); assert.equal(result.status,75); assert.equal(result.stdout,''); assert.equal(result.stderr,'DEPLOY_BOOTSTRAP_INVALID\n');
    const control=run(f,'jhw-runtime-control',[]); assert.equal(control.status,75); assert.equal(control.stdout,''); assert.equal(control.stderr,controlError('DEPLOY_BOOTSTRAP_INVALID'));
  });
}

// Break caught: blessing new helper bytes solely because an attacker rewrote the bootstrap checksum.
test('bootstrap checksums remain bound to the source release manifest', async t => {
  const f=await fixture(t); const sentinel=path.join(f.root,'executed');
  const file=path.join(f.bootstrap,'runtime-entry.mjs');
  fs.appendFileSync(file,`\nfs.writeFileSync(${JSON.stringify(sentinel)},'bad');\n`);
  const manifestPath=path.join(f.bootstrap,'manifest.json'); const manifest=JSON.parse(fs.readFileSync(manifestPath));
  manifest.files.find(file=>file.name==='runtime-entry.mjs').sha256=createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(manifestPath,JSON.stringify(manifest));
  const result=run(f); assert.equal(result.status,75); assert.equal(fs.existsSync(sentinel),false);
});

// Break caught: a trust result derived from a physical pathname without its manifest digest.
test('managed hook trust relation binds physical wrapper and core to the retained release', async t => {
  const f=await fixture(t); const releaseRoot=path.join(f.root,'.jhw-runtime/releases',f.release.releaseId);
  const relation=entry.managedHookRelationship({repositoryRoot:f.root,releaseRoot});
  assert.deepEqual(relation,{sourceReleaseId:f.release.releaseId,releaseId:f.release.releaseId,launcherPath:path.join(f.bootstrap,'jhw-runtime-hook'),wrapperPath:path.join(releaseRoot,'scripts/jhw-control-hook'),corePath:path.join(releaseRoot,'mcp-server/dist/runtime/hook.cjs')});
  assert.throws(()=>entry.managedHookRelationship({repositoryRoot:f.root,releaseRoot:path.join(f.root,'.jhw-runtime/current')}));
  fs.appendFileSync(relation.corePath,'\n// corrupted');
  assert.throws(()=>entry.managedHookRelationship({repositoryRoot:f.root,releaseRoot}));
});

// Break caught: a shell pipeline/timeout closing inherited fd 3 after supervisor death.
test('hook runner and core retain admission after the fixture supervisor exits', async t => {
  const f=await fixture(t,undefined,root=>`import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(root,'hook-core-ready'))},'ready'); const timer=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(path.join(root,'hook-core-go'))})) { clearInterval(timer); process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse'}})+'\\n'); } },10);`,{}, {
    hookBundleBody:root=>`const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(path.join(root,'hook-core-ready'))},'ready'); const timer=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(path.join(root,'hook-core-go'))})) { clearInterval(timer); process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse'}})+'\\n'); } },10);`,
  });
  const core=path.join(f.root,'.jhw-runtime/releases',f.release.releaseId,'mcp-server/dist/runtime/hook.cjs');
  const p=start(f,'jhw-runtime-hook',['--adapter','claude','--event','PreToolUse']); p.child.stdin.end('{}');
  await until(()=>fs.existsSync(path.join(f.root,'hook-core-ready'))); const exited=once(p.child,'exit'); p.child.kill('SIGKILL'); await exited;
  contended(f.lock); fs.writeFileSync(path.join(f.root,'hook-core-go'),'go'); await p.done;
  const lease=acquireLease(f.lock); lease.close(); assert.equal(JSON.parse(p.output()).hookSpecificOutput.hookEventName,'PreToolUse');
});

// Break caught: non-SessionEnd hook cores that consume SIGTERM forever must
// still release their inherited admission lease within a fixed grace period.
test('every hook event escalates an ignored SIGTERM to SIGKILL', async t => {
  // The core must outlive the limit below: if it ended first, a runner that never sends SIGKILL would pass too.
  const hookBody="process.on('SIGTERM',()=>{}); setTimeout(()=>process.exit(0),30000); setInterval(()=>{},1000);";
  const f=await fixture(t,undefined,hookBody,{
    'runtime-entry.mjs':bytes=>bytes.replace("event==='SessionEnd' ? 2000 : 8000","event==='SessionEnd' ? 100 : 100"),
  });
  for (const event of ['PreToolUse','UserPromptSubmit','PostToolUse','SessionEnd']) {
    const result=spawnSync(path.join(f.bootstrap,'jhw-runtime-hook'),['--adapter','claude','--event',event],{
      input:'{}',encoding:'utf8',timeout:5000,
    });
    assert.equal(result.error,undefined,String(result.error));
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),hookFailure(event,'GUARD_HOOK_TIMEOUT'));
    const lease=acquireLease(f.lock); lease.close();
  }
});

// Preservation: a core that dies is not a watchdog timeout, and the runner still emits exactly one line.
test('a hook core that throws keeps GUARD_UNAVAILABLE in exactly one line', async t => {
  const f=await fixture(t,undefined,"throw new Error('boom');");
  for (const event of ['PreToolUse','UserPromptSubmit','PostToolUse','SessionEnd']) {
    const result=run(f,'jhw-runtime-hook',['--adapter','claude','--event',event],'{}');
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout.split('\n').filter(Boolean).length,1);
    assert.deepEqual(JSON.parse(result.stdout),hookFailure(event,'GUARD_UNAVAILABLE'));
  }
});

// Preservation (mixed version): a newer core's GUARD_DEADLINE_EXCEEDED deny line passes the unchanged runner verbatim.
test('the hook runner passes a core GUARD_DEADLINE_EXCEEDED deny line through verbatim', async t => {
  const line=JSON.stringify(hookFailure('PreToolUse','GUARD_DEADLINE_EXCEEDED'))+'\n';
  const f=await fixture(t,undefined,`process.stdout.write(${JSON.stringify(line)});`);
  const result=run(f,'jhw-runtime-hook',['--adapter','claude','--event','PreToolUse'],'{}');
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,line);
});

// Break caught: Claude observe mode repeats "Observe mode does not complete permits" after every tool call.
test('the hook runner hides a claude PostToolUse whose status line is NO_STATE_CHANGE', async t => {
  const inert=JSON.stringify({systemMessage:'NO_STATE_CHANGE\nObserve mode does not complete permits'})+'\n';
  const f=await fixture(t,undefined,`process.stdout.write(${JSON.stringify(inert)});`);
  const claude=run(f,'jhw-runtime-hook',['--adapter','claude','--event','PostToolUse'],'{}');
  assert.equal(claude.status,0,claude.stderr);
  assert.equal(claude.stdout,'{}\n');
  // Preservation: Codex acceptance of an empty PostToolUse output is unverified, so its line passes unchanged.
  const codex=run(f,'jhw-runtime-hook',['--adapter','codex','--event','PostToolUse'],'{}');
  assert.equal(codex.status,0,codex.stderr);
  assert.equal(codex.stdout,inert);
});

// Preservation: completion, failure, and deny notices still reach the screen, and a core cannot skip
// the runner's PostToolUse shape check by printing an empty object itself.
test('the hook runner keeps claude PostToolUse notices and still rejects an empty core object', async t => {
  for (const systemMessage of ['Guarded tool completed','Guarded tool failed\nGUARD_JOURNAL_UNAVAILABLE','GUARD_PERMIT_MISMATCH','NO_STATE_CHANGED\nnot a status line']) {
    const line=JSON.stringify({systemMessage})+'\n';
    const f=await fixture(t,undefined,`process.stdout.write(${JSON.stringify(line)});`);
    const result=run(f,'jhw-runtime-hook',['--adapter','claude','--event','PostToolUse'],'{}');
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout,line);
  }
  const f=await fixture(t,undefined,"process.stdout.write('{}\\n');");
  const result=run(f,'jhw-runtime-hook',['--adapter','claude','--event','PostToolUse'],'{}');
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),hookFailure('PostToolUse','GUARD_UNAVAILABLE'));
});

// Break caught: a control core that dies while loading or running leaving no single-line error for jhw-control-host.
test('a control bundle that throws exits 1 with exactly one JSON error line', async t => {
  const external=await fixture(t,undefined,undefined,{},{
    bundleBody:"require('../external.cjs');",
    extraBuild:(stagingRoot,root)=>write(stagingRoot,'mcp-server/dist/external.cjs',`require('node:fs').writeFileSync(${JSON.stringify(path.join(root,'external-module-executed'))},'bad');`),
  });
  const forbidden=run(external,'jhw-runtime-control',[]);
  assert.equal(forbidden.status,1,forbidden.stderr); assert.equal(forbidden.stdout,'');
  assert.equal(forbidden.stderr,controlError('DEPLOY_EXTERNAL_MODULE_FORBIDDEN'));
  assert.equal(fs.existsSync(path.join(external.root,'external-module-executed')),false);
  const boom=await fixture(t,undefined,undefined,{},{bundleBody:"throw new Error('boom');"});
  const thrown=run(boom,'jhw-runtime-control',[]);
  assert.equal(thrown.status,1,thrown.stderr); assert.equal(thrown.stdout,''); assert.equal(thrown.stderr,controlError('DEPLOY_START_FAILED'));
  const late=await fixture(t,undefined,undefined,{},{bundleBody:"setTimeout(()=>{ throw new Error('late'); },20);"});
  const lateResult=run(late,'jhw-runtime-control',[]);
  assert.equal(lateResult.status,1,lateResult.stderr); assert.equal(lateResult.stderr,controlError('DEPLOY_START_FAILED'));
});

// Break caught: a control core's own error line followed by the default uncaught-error stack trace.
test('a throwing control bundle that already wrote its error line adds nothing', async t => {
  const own=JSON.stringify({error:{code:'OWN_FAILURE'}});
  const f=await fixture(t,undefined,undefined,{},{bundleBody:`process.stderr.write(${JSON.stringify(own+'\n')}); throw new Error('boom');`});
  const result=run(f,'jhw-runtime-control',[]);
  assert.equal(result.status,1,result.stderr); assert.equal(result.stdout,''); assert.equal(result.stderr,own+'\n');
});

// Break caught: a signalled captured-output control child returning 128+n, which jhw-control-host rejects as CONTROL_OUTPUT_INVALID.
test('a control child ended by a signal returns 75 with one DEPLOY_CHILD_SIGNALED line', async t => {
  const f=await fixture(t,undefined,undefined,{},{bundleBody:"process.kill(process.pid,'SIGUSR2');"});
  const result=run(f,'jhw-runtime-control',[]);
  assert.equal(result.status,75,result.stderr); assert.equal(result.stdout,''); assert.equal(result.stderr,controlError('DEPLOY_CHILD_SIGNALED'));
  const listed=run(f,'jhw-runtime-control',['board','list']);
  assert.equal(listed.status,75,listed.stderr); assert.equal(listed.stderr,controlError('DEPLOY_CHILD_SIGNALED'));
  // A child that already wrote its own line leaves the launcher two lines (CONTROL_OUTPUT_INVALID), as base does for any signalled child.
  const own=controlError('OWN_FAILURE');
  const written=await fixture(t,undefined,undefined,{},{bundleBody:`require('node:fs').writeSync(2,${JSON.stringify(own)}); process.kill(process.pid,'SIGUSR2');`});
  const kept=run(written,'jhw-runtime-control',[]);
  assert.equal(kept.status,75,kept.stderr); assert.equal(kept.stdout,''); assert.equal(kept.stderr,own+controlError('DEPLOY_CHILD_SIGNALED'));
});

// Preservation: `board with` runs with the launcher's inherited stdio and propagates the signal status, so it writes nothing and keeps 128+n.
test('a signalled board with child keeps 128+signal and writes nothing', async t => {
  const f=await fixture(t,undefined,undefined,{},{bundleBody:"process.kill(process.pid,'SIGUSR2');"});
  const result=run(f,'jhw-runtime-control',['board','with','target']);
  assert.equal(result.status,140,result.stderr); assert.equal(result.stdout,''); assert.equal(result.stderr,'');
});

// Preservation: an ordinary control exit code and its stderr pass through untouched.
test('a control child exit code and stderr pass through unchanged', async t => {
  const f=await fixture(t,undefined,undefined,{},{bundleBody:"process.stderr.write('child-stderr\\n'); process.exitCode=4;"});
  const result=run(f,'jhw-runtime-control',[]);
  assert.equal(result.status,4,result.stderr); assert.equal(result.stderr,'child-stderr\n');
});

// A drifted patch target must fail the test instead of silently leaving the fixture unpatched.
function patched(bytes,target,replacement) { assert.ok(bytes.includes(target),'patch target missing: '+target); return bytes.replace(target,replacement); }

// Break caught: a cleanup close throwing after failure() wrote its line, so the outer refusal writes a second one.
test('a throwing binding close after a failure line adds no second emission', async t => {
  const helperEdits={
    'runtime-store.mjs':bytes=>patched(bytes,'return { id, token, record, fd: held.fd, close };',"return { id, token, record, fd: held.fd, close: () => { close(); throw new Error('close boom'); } };"),
    'runtime-entry.mjs':bytes=>patched(bytes,"    if(selector==='hook') return await runPinnedHook(","    fail('DEPLOY_TEST_FORCED');\n    if(selector==='hook') return await runPinnedHook("),
  };
  const f=await fixture(t,undefined,undefined,helperEdits);
  const hook=run(f,'jhw-runtime-hook',['--adapter','claude','--event','PreToolUse'],'{}');
  assert.equal(hook.status,0,hook.stderr); assert.equal(hook.stdout.split('\n').filter(Boolean).length,1);
  assert.deepEqual(JSON.parse(hook.stdout),hookFailure('PreToolUse','DEPLOY_TEST_FORCED'));
  const control=run(f,'jhw-runtime-control',[]);
  assert.equal(control.status,75,control.stderr); assert.equal(control.stdout,''); assert.equal(control.stderr,controlError('DEPLOY_TEST_FORCED'));
});

// Break caught: caching current at bootstrap installation instead of reading after admission.
test('paused fresh invocation selects the activation committed before admission', async t => {
  const f=await fixture(t,"process.stdout.write('old');");
  const p=start(f); p.child.kill('SIGSTOP');
  await until(()=> { try {return /\) T /.test(fs.readFileSync(`/proc/${p.child.pid}/stat`,'utf8'));} catch{return false;} });
  const next=await prepareRelease({repositoryRoot:f.root,build:async({stagingRoot})=>{
    write(stagingRoot,'mcp-server/dist/index.js',"process.stdout.write('new');");
    write(stagingRoot,'mcp-server/dist/control/cli.js','#!/usr/bin/env node\n',0o755);
    write(stagingRoot,'mcp-server/dist/control/hook-adapter.js','#!/usr/bin/env node\n',0o755);
    write(stagingRoot,'mcp-server/dist/runtime/mcp.cjs',"process.stdout.write('new');");
    write(stagingRoot,'mcp-server/dist/runtime/control.cjs','#!/usr/bin/env node\n',0o755);
    write(stagingRoot,'mcp-server/dist/runtime/hook.cjs','#!/usr/bin/env node\n',0o755);
    fs.mkdirSync(path.join(stagingRoot,'mcp-server/node_modules'),{mode:0o755});
  }});
  const lease=acquireLease(f.lock);
  try {publishActivation({repositoryRoot:f.root,releaseId:next.releaseId,expectedCurrent:f.activation});} finally {lease.close();}
  p.child.kill('SIGCONT'); p.child.stdin.end(); const [status]=await p.done;
  assert.equal(status,0,p.error()); assert.equal(p.output(),'new');
});

// Break caught: replacement deleting prior recovery bytes or failing to fsync/publish a complete set.
test('bootstrap replacement retains the prior complete set under a bounded recovery name', async t => {
  const f=await fixture(t); const prior=fs.readFileSync(path.join(f.bootstrap,'manifest.json'));
  fs.appendFileSync(path.join(f.root,'scripts/runtime-entry.mjs'),'\n// new validated bootstrap revision\n');
  const next=await f.prepare(); const lease=acquireLease(f.lock); let installed;
  try { installed=await entry.installBootstrap({repositoryRoot:f.root,releaseId:next.releaseId}); } finally {lease.close();}
  assert.match(installed.previousDirectory,/^\.bootstrap\.previous\.[a-f0-9]{32}$/);
  assert.deepEqual(fs.readFileSync(path.join(f.root,'.jhw-runtime',installed.previousDirectory,'manifest.json')),prior);
  assert.equal(entry.validateBootstrap({repositoryRoot:f.root}).sourceReleaseId,next.releaseId);
  const result=run(f,'jhw-runtime-control',[],'kept\n'); assert.equal(result.status,23,result.stderr); assert.equal(result.stdout,'kept\n');
});

// Break caught: missing source helper accepted for publication, or existing bootstrap lost on refusal.
test('incomplete release helper set refuses installation and preserves the prior bootstrap', async t => {
  const f=await fixture(t); const prior=fs.readFileSync(path.join(f.bootstrap,'manifest.json'));
  fs.unlinkSync(path.join(f.root,'scripts/jhw-runtime-hook')); const next=await f.prepare();
  await assert.rejects(entry.installBootstrap({repositoryRoot:f.root,releaseId:next.releaseId}));
  assert.deepEqual(fs.readFileSync(path.join(f.bootstrap,'manifest.json')),prior);
  const result=run(f,'jhw-runtime-control',[],'still works'); assert.equal(result.status,23,result.stderr); assert.equal(result.stdout,'still works');
});

// Preload for the entry process: counts opens of the release's walk sentinel (one per full release walk) and
// can swap the sentinel bytes on the second read of the `current` pointer (the post-validation observation).
const walkProbe = `import fs from 'node:fs';
const query = new URL(import.meta.url).searchParams;
const out = query.get('count'); const swap = query.get('swap');
let opens = 0; let links = 0;
const open = fs.openSync; const link = fs.readlinkSync;
fs.openSync = function (name, ...rest) { if (typeof name === 'string' && name.endsWith('/walk-sentinel.js')) opens++; return open.call(this, name, ...rest); };
fs.readlinkSync = function (name, ...rest) {
  const value = link.call(this, name, ...rest);
  if (swap && typeof name === 'string' && name.endsWith('/current') && ++links === 2) { fs.writeFileSync(swap + '.replacement', 'tampered'); fs.chmodSync(swap + '.replacement', 0o644); fs.renameSync(swap + '.replacement', swap); }
  return value;
};
process.on('exit', () => fs.writeFileSync(out, String(opens)));
`;
const sentinelBuild = { extraBuild: stagingRoot => write(stagingRoot, 'mcp-server/node_modules/walk-sentinel/walk-sentinel.js', '// sentinel') };
function probedEntry(f, args, { input = '', swap } = {}) {
  const directory = fs.mkdtempSync(path.join(f.root, 'walk-probe-'));
  const counter = path.join(directory, 'counter.mjs'); const count = path.join(directory, 'count');
  fs.writeFileSync(counter, walkProbe);
  const preload = `${pathToFileURL(counter).href}?count=${encodeURIComponent(count)}${swap ? `&swap=${encodeURIComponent(swap)}` : ''}`;
  const result = spawnSync(process.execPath, ['--import', preload, path.join(f.bootstrap, 'jhw-runtime-entry'), ...args], { input, encoding: 'utf8', timeout: 20000 });
  return { result, walks: fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8')) : undefined };
}

// Break caught: an unbound entry validating the whole release more than once before it runs.
test('unbound hook and control entries walk the release exactly once', async t => {
  const f = await fixture(t, undefined, undefined, {}, sentinelBuild);
  const hook = probedEntry(f, ['hook', '--adapter', 'claude', '--event', 'SessionEnd'], { input: '{}' });
  assert.equal(hook.result.status, 0, hook.result.stderr); assert.equal(hook.walks, 1);
  const control = probedEntry(f, ['control']);
  assert.equal(control.result.status, 23, control.result.stderr); assert.equal(control.walks, 1);
});

// Preservation: the last full walk runs after the final pointer observation, so release files that are not the
// pinned bundle (node_modules) cannot change between selection and binding. Not about the executed bundle bytes.
test('release files replaced after selection refuse before the core executes', async t => {
  const f = await fixture(t, undefined, undefined, {}, sentinelBuild);
  const sentinel = path.join(f.root, '.jhw-runtime/releases', f.release.releaseId, 'mcp-server/node_modules/walk-sentinel/walk-sentinel.js');
  const control = probedEntry(f, ['control'], { swap: sentinel });
  assert.equal(control.result.status, 75, control.result.stderr);
  assert.equal(control.result.stdout, ''); assert.equal(control.result.stderr, controlError('DEPLOY_RELEASE_INVALID'));
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'tampered');
});

// Preservation: a release already corrupt or untrusted before entry reports the walk's own code on the unbound entries
// (the walk now runs inside the session boundary, which would otherwise relabel it DEPLOY_SESSION_INVALID).
test('a release corrupt or untrusted before an unbound entry reports the walk code', async t => {
  const cases = [['file bytes differ from the manifest', file => fs.appendFileSync(file, '// tampered'), 'DEPLOY_RELEASE_INVALID'],
    ['group-writable release file', file => fs.chmodSync(file, 0o666), 'DEPLOY_UNTRUSTED_PATH']];
  for (const [label, tamper, code] of cases) {
    const f = await fixture(t);
    tamper(path.join(f.root, '.jhw-runtime/releases', f.release.releaseId, 'mcp-server/dist/index.js'));
    const hook = run(f, 'jhw-runtime-hook', ['--adapter', 'claude', '--event', 'PreToolUse'], '{}');
    assert.equal(hook.status, 0, label + hook.stderr); assert.equal(hook.stdout.split('\n').filter(Boolean).length, 1, label);
    assert.deepEqual(JSON.parse(hook.stdout), hookFailure('PreToolUse', code), label);
    const control = run(f, 'jhw-runtime-control', []);
    assert.equal(control.status, 75, label + control.stderr); assert.equal(control.stdout, '', label); assert.equal(control.stderr, controlError(code), label);
  }
});

// Measurement only (not asserted): JHW_MEASURE_ENTRY=1 node --test --test-name-pattern='entry timing' scripts/test-runtime-entry.mjs
test('entry timing with a large node_modules tree', { skip: !process.env.JHW_MEASURE_ENTRY }, async t => {
  const f = await fixture(t, undefined, undefined, {}, { extraBuild: stagingRoot => {
    for (let n = 0; n < 4000; n++) write(stagingRoot, `mcp-server/node_modules/dep-${n % 200}/file-${n}.js`, `// ${n}`);
  } });
  const samples = [];
  for (let n = 0; n < 7; n++) {
    const started = process.hrtime.bigint();
    const result = run(f, 'jhw-runtime-hook', ['--adapter', 'claude', '--event', 'SessionEnd'], '{}');
    samples.push(Number(process.hrtime.bigint() - started) / 1e6);
    assert.equal(result.status, 0, result.stderr);
  }
  samples.sort((a, b) => a - b);
  console.log(`entry timing ms min=${samples[0].toFixed(0)} median=${samples[3].toFixed(0)} max=${samples[6].toFixed(0)}`);
});

// Break caught: collapsing valid child signal exits into a different status.
test('managed child signal status preserves the actual terminating signal', async t => {
  const f=await fixture(t,"process.kill(process.pid,'SIGUSR2');");
  const result=run(f); assert.equal(result.status,140,result.stderr); assert.equal(result.stdout,'');
});

// I1: another helper failing validation must prevent evaluation of valid entry code.
for (const invalid of ['missing', 'changed']) {
  test(`complete helper set is checked before entry evaluation when safety is ${invalid}`, async t => {
    const f=await fixture(t,undefined,undefined,{'runtime-entry.mjs':(bytes,root)=>bytes+`\nfs.writeFileSync(${JSON.stringify(path.join(root,'entry-evaluated'))},'evaluated');\n`});
    const safety=path.join(f.bootstrap,'runtime-safety.mjs');
    if(invalid==='missing') fs.unlinkSync(safety); else fs.appendFileSync(safety,'\n// changed bytes\n');
    const result=run(f);
    assert.equal(result.status,75); assert.equal(result.stdout,'');
    assert.equal(fs.existsSync(path.join(f.root,'entry-evaluated')),false,'valid entry must not be evaluated before the complete set passes');
  });
}

// I2: a real replacement while the admitted invocation awaits safety import must
// not mix its cached A entry/safety with B store code or execute any selected child.
test('bootstrap replacement during a paused safety import refuses generation mixing', async t => {
  const f=await fixture(t,"process.stdout.write('CHILD STARTED');",undefined,{
    'runtime-safety.mjs':(bytes,root)=>bytes+`\nif(import.meta.url.startsWith('data:')) { fs.writeFileSync(${JSON.stringify(path.join(root,'safety-ready'))},'ready'); while(!fs.existsSync(${JSON.stringify(path.join(root,'resume-safety'))})) await new Promise(resolve=>setTimeout(resolve,10)); }\n`,
  });
  const p=start(f);
  await until(()=>fs.existsSync(path.join(f.root,'safety-ready')));
  fs.appendFileSync(path.join(f.root,'scripts/runtime-store.mjs'),`\nif(import.meta.url.includes('/.jhw-runtime/')) fs.writeFileSync(${JSON.stringify(path.join(f.root,'store-b-evaluated'))},'evaluated');\n`);
  const next=await f.prepare(); const deploy=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock')); const admission=acquireLease(f.lock);
  try { await entry.installBootstrap({repositoryRoot:f.root,releaseId:next.releaseId}); }
  finally {admission.close();deploy.close();}
  fs.writeFileSync(path.join(f.root,'resume-safety'),'go'); p.child.stdin.end();
  const [status]=await p.done;
  assert.equal(status,75,p.error()); assert.equal(p.output(),''); assert.equal(p.error(),'DEPLOY_BOOTSTRAP_CHANGED\n');
  assert.equal(fs.existsSync(path.join(f.root,'store-b-evaluated')),false,'replacement store must not be imported by the earlier generation');
  const lease=acquireLease(f.lock); lease.close();
});

// Break caught: validating runtime-entry bytes, then importing a replacement
// through the same mutable release pathname.
test('verified runtime entry never executes replacement bytes from its pathname', async t => {
  const readyName='entry-import-ready'; const resumeName='entry-import-resume';
  const f=await fixture(t,undefined,undefined,{
    'jhw-runtime-entry':(bytes,root)=>bytes.replace(
      '    const entry=await import(',
      `    fs.writeFileSync(${JSON.stringify(path.join(root,readyName))},'ready'); while(!fs.existsSync(${JSON.stringify(path.join(root,resumeName))})) await new Promise(resolve=>setTimeout(resolve,10));\n    const entry=await import(`,
    ),
  });
  const p=start(f);
  await until(()=>fs.existsSync(path.join(f.root,readyName)),'runtime entry import pause');
  const target=path.join(f.root,'.jhw-runtime/releases',f.release.releaseId,'scripts/runtime-entry.mjs');
  const replacement=`import fs from 'node:fs'; export async function runManaged(){ fs.writeFileSync(${JSON.stringify(path.join(f.root,'replacement-entry-executed'))},'bad'); return 0; }\n`;
  const temporary=`${target}.replacement`; fs.writeFileSync(temporary,replacement,{mode:0o644}); fs.renameSync(temporary,target);
  fs.writeFileSync(path.join(f.root,resumeName),'go'); p.child.stdin.end('kept\n');
  const [status]=await p.done;
  assert.equal(status,75,p.error()); assert.equal(p.output(),''); assert.equal(p.error(),'DEPLOY_BOOTSTRAP_INVALID\n');
  assert.equal(fs.existsSync(path.join(f.root,'replacement-entry-executed')),false);
});

// Break caught: validating a release target, then spawning a replacement by
// its mutable pathname after admission has already been granted.
test('managed child refuses before replacement target bytes can execute', async t => {
  const readyName='child-spawn-ready'; const resumeName='child-spawn-resume';
  const f=await fixture(t,"process.stdout.write('ORIGINAL');",undefined,{
    'runtime-entry.mjs':(bytes,root)=>bytes.replace(
      '    const childArgs=',
      `    fs.writeFileSync(${JSON.stringify(path.join(root,readyName))},'ready'); while(!fs.existsSync(${JSON.stringify(path.join(root,resumeName))})) await new Promise(resolve=>setTimeout(resolve,10));\n    const childArgs=`,
    ),
  });
  const p=start(f);
  await until(()=>fs.existsSync(path.join(f.root,readyName)),'managed child spawn pause');
  const target=path.join(f.root,'.jhw-runtime/releases',f.release.releaseId,'mcp-server/dist/runtime/mcp.cjs');
  const replacement=`import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(f.root,'replacement-child-executed'))},'bad'); process.stdout.write('REPLACEMENT');\n`;
  const temporary=`${target}.replacement`; fs.writeFileSync(temporary,replacement,{mode:0o644}); fs.renameSync(temporary,target);
  fs.writeFileSync(path.join(f.root,resumeName),'go'); p.child.stdin.end();
  const [status]=await p.done;
  assert.equal(status,75,p.error()); assert.equal(p.output(),''); assert.equal(p.error(),'DEPLOY_RELEASE_CHANGED\n');
  assert.equal(fs.existsSync(path.join(f.root,'replacement-child-executed')),false);
});

// Break caught: pinning only an entry file while a relative import remains
// reachable through the mutable release pathname.
test('managed selector executes one pinned bundle after a non-entry dependency replacement', async t => {
  const readyName='bundle-spawn-ready'; const resumeName='bundle-spawn-resume';
  const f=await fixture(t,"import './dependency.js';",undefined,{
    'runtime-entry.mjs':(bytes,root)=>bytes.replace(
      '    const childArgs=',
      `    fs.writeFileSync(${JSON.stringify(path.join(root,readyName))},'ready'); while(!fs.existsSync(${JSON.stringify(path.join(root,resumeName))})) await new Promise(resolve=>setTimeout(resolve,10));\n    const childArgs=`,
    ),
  },{
    bundleBody:"process.stdout.write('ORIGINAL');",
    extraBuild:(stagingRoot)=>write(stagingRoot,'mcp-server/dist/dependency.js',"process.stdout.write('ORIGINAL');"),
  });
  const p=start(f);
  await until(()=>fs.existsSync(path.join(f.root,readyName)),'bundle spawn pause');
  const dependency=path.join(f.root,'.jhw-runtime/releases',f.release.releaseId,'mcp-server/dist/dependency.js');
  const replacement=`import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(f.root,'replacement-dependency-executed'))},'bad'); process.stdout.write('REPLACEMENT');\n`;
  fs.writeFileSync(`${dependency}.replacement`,replacement,{mode:0o644});
  fs.renameSync(`${dependency}.replacement`,dependency);
  fs.writeFileSync(path.join(f.root,resumeName),'go'); p.child.stdin.end();
  const [status]=await p.done;
  assert.equal(status,0,p.error()); assert.equal(p.output(),'ORIGINAL');
  assert.equal(fs.existsSync(path.join(f.root,'replacement-dependency-executed')),false);
});

// Break caught: the admitted control bundle resolving its authorization version
// from a mutable package.json pathname after the bundle descriptor was pinned.
test('control authorization version stays pinned after package metadata replacement', async t => {
  const readyName='control-version-ready'; const resumeName='control-version-resume';
  const bundle=bundledControlVersion(t,'1.0.0');
  const f=await fixture(t,undefined,undefined,{
    'runtime-entry.mjs':(bytes,root)=>bytes.replace(
      '    const childArgs=',
      `    fs.writeFileSync(${JSON.stringify(path.join(root,readyName))},'ready'); while(!fs.existsSync(${JSON.stringify(path.join(root,resumeName))})) await new Promise(resolve=>setTimeout(resolve,10));\n    const childArgs=`,
    ),
  },{bundleBody:bundle});
  const ready=path.join(f.root,readyName); const resume=path.join(f.root,resumeName);
  const p=start(f,'jhw-runtime-control',[]);
  await until(()=>fs.existsSync(ready),'control version spawn pause');
  const metadata=path.join(f.root,'.jhw-runtime/releases',f.release.releaseId,'mcp-server/package.json');
  fs.writeFileSync(`${metadata}.replacement`,JSON.stringify({version:'9.9.9',type:'module'}),{mode:0o644});
  fs.renameSync(`${metadata}.replacement`,metadata);
  fs.writeFileSync(resume,'go');
  const [status]=await p.done;
  assert.equal(status,0,p.error()); assert.equal(p.output(),'1.0.0');
});

// Break caught: Rolldown lowers import.meta.url to the descriptor filename, so
// managed Control must consume the admitted release binding instead of `/`.
test('actual control bundle keeps managed Codex hook coverage through descriptor execution', async t => {
  const control=bundledEntry(t,'control',path.join(source,'../mcp-server/src/control/cli.ts'));
  const hookFailureBody=`process.stdout.write(${JSON.stringify(JSON.stringify(hookFailure('PreToolUse','GUARD_PROTOCOL_MISMATCH'))+'\n')});`;
  const f=await fixture(t,undefined,undefined,{}, {bundleBody:control,hookBundleBody:hookFailureBody});
  const home=path.join(f.root,'home'); const bin=path.join(f.root,'bin');
  for(const directory of [home,path.join(home,'.local'),path.join(home,'.local','bin'),path.join(home,'.codex'),bin,
    path.join(f.root,'registry'),path.join(f.root,'worktrees'),path.join(f.root,'state')]) fs.mkdirSync(directory,{recursive:true,mode:0o700});
  fs.symlinkSync(path.join(f.bootstrap,'jhw-runtime-hook'),path.join(home,'.local','bin','jhw-control-hook'));
  const hooks={hooks:Object.fromEntries(['PreToolUse','UserPromptSubmit','PostToolUse','SessionEnd'].map(event=>[event,[{hooks:[{
    type:'command',command:`"$HOME/.local/bin/jhw-control-hook" --adapter codex --event ${event}`,timeout:event==='SessionEnd'?3:12,
  }]}]]))};
  write(home,'.codex/hooks.json',JSON.stringify(hooks),0o600);
  const fakeCodex=`#!${process.execPath}\nconst readline=require('node:readline'); const home=process.env.HOME;\nconst events={PreToolUse:'preToolUse',UserPromptSubmit:'userPromptSubmit',PostToolUse:'postToolUse',SessionEnd:'sessionEnd'};\nconst rl=readline.createInterface({input:process.stdin}); rl.on('line',line=>{const message=JSON.parse(line); if(message.id===1) process.stdout.write(JSON.stringify({id:1,result:{}})+'\\n'); if(message.id===2){const cwd=message.params.cwds[0]; const hooks=Object.entries(events).map(([event,eventName],displayOrder)=>({eventName,matcher:null,timeoutSec:event==='SessionEnd'?3:12,source:'user',sourcePath:home+'/.codex/hooks.json',isManaged:false,enabled:true,trustStatus:'trusted',currentHash:'fixture-'+event,displayOrder,handlerType:'command',async:false,command:'"$HOME/.local/bin/jhw-control-hook" --adapter codex --event '+event})); process.stdout.write(JSON.stringify({id:2,result:{data:[{cwd,hooks,errors:[],warnings:[]}]}})+'\\n');}});\n`;
  write(bin,'codex',fakeCodex,0o755);
  const env={...process.env,
    HOME:home,SHELL:'/bin/bash',PATH:[bin,path.dirname(process.execPath),'/usr/bin','/bin'].join(':'),
    JHW_REGISTRY_DIR:path.join(f.root,'registry'),JHW_WORKTREE_ROOT:path.join(f.root,'worktrees'),
    JHW_CONTROL_STATE_DIR:path.join(f.root,'state'),JHW_BUILD_HOST:'fixture-host',JHW_GITHUB_OWNER:'fixture',
    JHW_PROJECT_NUMBER:'1',JHW_REGISTRY_REPOSITORY:'fixture/registry',JHW_PREFLIGHT_PROJECT_ITEM_ID:'PVTI_fixture',
    JHW_PREFLIGHT_REGISTRY_ISSUE_NUMBER:'1',
  };
  for(const name of ['NODE_OPTIONS','NODE_PATH','BASH_ENV','ENV']) delete env[name];
  const result=run(f,'jhw-runtime-control',['guard','preflight'],'',{cwd:f.root,env});
  assert.equal(result.status,78,result.stderr);
  const payload=JSON.parse(result.stderr);
  assert.equal(payload.command,'guard preflight');
  assert.equal(payload.result.diagnostics.adapter_coverage.codex.enforced,true);
});

// Break caught: the managed MCP bundle's import.meta.url points at its fd, so
// load the release credential through the already authenticated descriptor.
test('managed credential reaches a bundled Notion client through descriptor execution', async t => {
  const bundle=bundledCredentialProbe(t);
  const f=await fixture(t,undefined,undefined,{}, {bundleBody:bundle});
  write(f.root,'mcp-server/.env','NOTION_API_KEY=descriptor-only-test-key\n',0o600);
  const env={...process.env}; delete env.NOTION_API_KEY; delete env.NODE_OPTIONS; delete env.NODE_PATH;
  const result=run(f,'jhw-runtime-entry',['mcp'],'',{env});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,'descriptor-only-test-key');
});

// Break caught: Node processes --env-file NODE_OPTIONS before evaluating the
// trusted runner, which allowed credential data to execute with inherited fds.
test('managed credential cannot inject Node startup options', async t => {
  const marker=path.join(os.tmpdir(),`jhw-credential-preload-${process.pid}-${Date.now()}`);
  const preload=path.join(os.tmpdir(),`jhw-credential-preload-${process.pid}-${Date.now()}.cjs`);
  t.after(()=>{ fs.rmSync(marker,{force:true}); fs.rmSync(preload,{force:true}); });
  fs.writeFileSync(preload,`require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');\n`,{mode:0o600});
  const bundle=bundledCredentialProbe(t);
  const f=await fixture(t,undefined,undefined,{}, {bundleBody:bundle});
  write(f.root,'mcp-server/.env',`NOTION_API_KEY=descriptor-safe-key\nNODE_OPTIONS=--require=${preload}\n`,0o600);
  const env={...process.env}; delete env.NOTION_API_KEY; delete env.NODE_OPTIONS; delete env.NODE_PATH;
  const result=run(f,'jhw-runtime-entry',['mcp'],'',{env});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,'descriptor-safe-key');
  assert.equal(fs.existsSync(marker),false);
});

test('managed credential replacement fails before descriptor execution', async t => {
  const readyName='credential-ready'; const resumeName='credential-resume';
  const bundle=bundledCredentialProbe(t);
  const f=await fixture(t,undefined,undefined,{
    'runtime-entry.mjs':(bytes,root)=>bytes.replace(
      '    const childArgs=',
      `    fs.writeFileSync(${JSON.stringify(path.join(root,readyName))},'ready'); while(!fs.existsSync(${JSON.stringify(path.join(root,resumeName))})) await new Promise(resolve=>setTimeout(resolve,10));\n    const childArgs=`,
    ),
  },{bundleBody:bundle});
  const credential=write(f.root,'mcp-server/.env','NOTION_API_KEY=original-descriptor-key\n',0o600);
  const env={...process.env}; delete env.NOTION_API_KEY; delete env.NODE_OPTIONS; delete env.NODE_PATH;
  const p=start(f,'jhw-runtime-entry',['mcp'],{env});
  await until(()=>fs.existsSync(path.join(f.root,readyName)),'credential spawn pause');
  fs.writeFileSync(`${credential}.replacement`,'NOTION_API_KEY=replacement-key\n',{mode:0o600});
  fs.renameSync(`${credential}.replacement`,credential);
  fs.writeFileSync(path.join(f.root,resumeName),'go'); p.child.stdin.end();
  const [status]=await p.done;
  assert.equal(status,75,p.error());
  assert.equal(p.output(),'');
  assert.equal(p.error(),'DEPLOY_RELEASE_CHANGED\n');
});

// Break caught: a bundled dependency loader reaching back into mutable release
// files after the selector artifact has been admitted.
test('managed selector permits only built-in module loads after its pinned bundle starts', async t => {
  const f=await fixture(t,undefined,undefined,{}, {
    bundleBody:"require('../external.cjs');",
    extraBuild:(stagingRoot,root)=>write(stagingRoot,'mcp-server/dist/external.cjs',
      `require('node:fs').writeFileSync(${JSON.stringify(path.join(root,'external-module-executed'))},'bad');`),
  });
  const result=run(f);
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/DEPLOY_EXTERNAL_MODULE_FORBIDDEN/);
  assert.equal(fs.existsSync(path.join(f.root,'external-module-executed')),false);
});

test('managed hook permits only built-in module loads after its pinned bundle starts', async t => {
  const f=await fixture(t,undefined,undefined,{}, {
    hookBundleBody:"require('../external.cjs');",
    extraBuild:(stagingRoot,root)=>write(stagingRoot,'mcp-server/dist/external.cjs',
      `require('node:fs').writeFileSync(${JSON.stringify(path.join(root,'external-hook-module-executed'))},'bad');`),
  });
  const result=run(f,'jhw-runtime-hook',['--adapter','claude','--event','PreToolUse'],'{}');
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),hookFailure('PreToolUse','GUARD_UNAVAILABLE'));
  assert.equal(fs.existsSync(path.join(f.root,'external-hook-module-executed')),false);
});

// I3: unavailable/incompatible interpreters must not escape through a shebang
// with empty stdout. PATH changes are isolated child fixtures, never a bypass.
for (const interpreter of ['missing','incompatible']) {
  for (const event of ['PreToolUse','SessionEnd']) {
    test(`hook ${event} returns bounded JSON with ${interpreter} interpreter`, async t => {
      const f=await fixture(t); const bin=path.join(f.root,'bin'); fs.mkdirSync(bin,{mode:0o700});
      fs.symlinkSync('/usr/bin/bash',path.join(bin,'bash'));
      if(interpreter==='incompatible') {
        const version=spawnSync('/usr/bin/node',['--version'],{encoding:'utf8',timeout:1000});
        // Exercise the host's real legacy parser when present. On newer hosts,
        // an executable that cannot start a Node program covers the same outer
        // startup-failure boundary without requiring another installed runtime.
        if(/^v(?:[0-9]|1[0-7])\./.test(version.stdout ?? '')) fs.symlinkSync('/usr/bin/node',path.join(bin,'node'));
        else fs.symlinkSync('/usr/bin/false',path.join(bin,'node'));
      }
      const result=spawnSync(path.join(f.bootstrap,'jhw-runtime-hook'),['--adapter','claude','--event',event],{input:'{}',encoding:'utf8',env:{...process.env,PATH:bin},timeout:3000});
      assert.equal(result.status,0,result.stderr); assert.equal(result.stderr,'');
      assert.deepEqual(JSON.parse(result.stdout),hookFailure(event,'GUARD_UNAVAILABLE'));
    });
  }
}
