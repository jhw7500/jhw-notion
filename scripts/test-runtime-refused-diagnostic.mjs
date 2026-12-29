import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {acquireLease} from './runtime-safety.mjs';
import {wiringPhase} from './runtime-deploy.mjs';

const source=path.dirname(fileURLToPath(import.meta.url));
// The library of a release that a rollback can still select.
const RETAINED='50c9fe70c30ad7d9859bd2b9f31c84144d4dd140';
const MARKER='private-marker';

function fixture(t,wiring) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'jhw-refused-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write=(name,bytes,mode=0o644)=>{
    const file=path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o755});fs.writeFileSync(file,bytes);fs.chmodSync(file,mode);
  };
  for(const directory of ['log','home/.claude','home/.codex'])fs.mkdirSync(path.join(root,directory),{recursive:true,mode:0o700});
  write('repo/scripts/install-wiring.sh',wiring);
  write('repo/scripts/install-config.mjs',fs.readFileSync(path.join(source,'install-config.mjs')));
  const contract={commands:['unlock','preflight','portfolio status','task start','task child-start','task contract',
    'task completion-ready','task promote','task status','task handoff','task finish','task recover','task assert-owner',
    'board status','board acquire','board with'],credential_policy:'secure-store-only',name:'jhw-control-host',version:5};
  write('home/.local/bin/jhw-control-host',`#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(contract)}'\n`,0o755);
  write('home/.local/bin/jhw-control','#!/bin/sh\ncat "$HOME/output" >&2\nexit "$(cat "$HOME/rc")"\n',0o755);
  const lease=acquireLease(path.join(root,'deploy.lock'),{create:true});
  t.after(()=>lease.close());
  return async (output,rc)=>{
    write('home/output',output);write('home/rc',String(rc));
    const directory=path.join(root,'log');
    for(const name of fs.readdirSync(directory))fs.rmSync(path.join(directory,name));
    await assert.rejects(wiringPhase({repositoryRoot:path.join(root,'repo'),home:path.join(root,'home'),environment:{},
      phase:'validate',managed:false,deployLease:lease,directory,state:{},phaseTimeoutMs:30_000}),{code:'DEPLOY_VALIDATION_FAILED'});
    const names=fs.readdirSync(directory).filter(name=>name.endsWith('.log'));
    assert.equal(names.length,1);assert.equal(fs.statSync(path.join(directory,names[0])).mode&0o777,0o600);
    return fs.readFileSync(path.join(directory,names[0]),'utf8');
  };
}

const entry=state=>({prompt_origin:state,pre_tool_block:state,post_tool_correlation:state,execution_recheck:'pending',enforced:false});
const diagnostic=(change=()=>{})=>{
  const value={command:'guard preflight',result:{status:'NO-GO',code:'GUARD_UNAVAILABLE',diagnostics:{protocol_version:1,
    runtime_mode:'observe',request_state:{safety:'unavailable'},digest_key:{safety:'ready'},
    registry_claims:{availability:'available'},adapter_coverage:{claude:entry('ok'),codex:entry('ok'),
      gemini:entry('unsupported'),opencode:entry('unsupported')}}}};
  change(value.result.diagnostics.adapter_coverage,value);
  return JSON.stringify(value)+'\n';
};
const error=code=>JSON.stringify({error:{code,message:MARKER}})+'\n';
const cases=[
  ['launcher refusal',error('DEPLOY_MAINTENANCE'),75,'json=yes code=DEPLOY_MAINTENANCE claude=none codex=none'],
  ['control error',error('INVALID_CONFIG'),1,'json=yes code=INVALID_CONFIG claude=none codex=none'],
  ['code with lower case',error(MARKER),75,'json=yes code=none claude=none codex=none'],
  ['code with a space',error('PRIVATE MARKER'),75,'json=yes code=none claude=none codex=none'],
  ['code with a line break',error('PRIVATE\nMARKER'),75,'json=yes code=none claude=none codex=none'],
  ['code that is too long',error('A'.repeat(65)),75,'json=yes code=none claude=none codex=none'],
  ['code that is not text',error({[MARKER]:'PRIVATE'}),75,'json=yes code=none claude=none codex=none'],
  ['empty output','',137,'json=no code=none claude=none codex=none'],
  ['text before the diagnostic',`Warning: ${MARKER}\n${diagnostic()}`,78,'json=no code=none claude=none codex=none'],
  ['JSON null','null\n',78,'json=yes code=none claude=none codex=none'],
  ['unexpected exit code',diagnostic(),0,'json=yes code=none claude=ok/ok/ok codex=ok/ok/ok'],
  ['Codex hooks not seen',diagnostic(all=>{all.codex=entry('missing');}),78,
    'json=yes code=none claude=ok/ok/ok codex=missing/missing/missing'],
  ['Claude probe failure',diagnostic(all=>{Object.assign(all.claude,{pre_tool_block:'missing',probe_code:'GUARD_PROBE_FAILED'});}),78,
    'json=yes code=GUARD_PROBE_FAILED claude=ok/missing/ok codex=ok/ok/ok'],
  ['state outside the vocabulary',diagnostic(all=>{all.codex.prompt_origin=MARKER;delete all.codex.pre_tool_block;all.claude=MARKER;}),78,
    'json=yes code=none claude=none codex=other/other/ok'],
];

for(const [label,wiring] of [
  ['current',()=>fs.readFileSync(path.join(source,'install-wiring.sh'))],
  ['retained',()=>{
    const shown=spawnSync('git',['show',`${RETAINED}:scripts/install-wiring.sh`],{cwd:source});
    assert.equal(shown.status,0,shown.stderr?.toString());return shown.stdout;
  }],
]) {
  test(`a refused Guard diagnostic is explained in the private log without its bytes: ${label} library`,async t=>{
    const validate=fixture(t,wiring());
    for(const [name,output,rc,want] of cases) {
      const log=await validate(output,rc);
      const bytes=Buffer.byteLength(output.trimEnd());
      assert.deepEqual(log.split('\n').filter(line=>line.startsWith('Guard diagnostic refused')),
        [`Guard diagnostic refused: rc=${rc} bytes=${bytes} ${want}`],name);
      assert.match(log,/Guard preflight가 진단 결과가 아닌 오류를 반환했습니다/,name);
      assert.doesNotMatch(log,/private.?marker|A{65}/i,name);
    }
  });

  test(`an accepted Guard diagnostic adds no refusal line: ${label} library`,async t=>{
    const validate=fixture(t,wiring());
    // The later MCP probe has no release in this fixture, so the phase still fails after the diagnostic passed.
    const log=await validate(diagnostic(),78);
    assert.match(log,/"command":"guard preflight"/);assert.doesNotMatch(log,/Guard diagnostic refused|진단 결과가 아닌/);
  });
}
