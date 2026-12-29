import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import * as store from './runtime-store.mjs';
import {acquireLease} from './runtime-safety.mjs';
import {observeCompatiblePairDeployment} from './runtime-deploy.mjs';
import {createRuntimeFixture, onLstat, replaceDirectory} from './test-support/runtime-v2.mjs';

async function prepared(t, {reuse = false, write = () => {}} = {}) {
  const f = await createRuntimeFixture(t);
  write(f);
  const releaseA = await f.prepare();
  let deployLease = acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  t.after(() => deployLease?.close());
  const first = store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:releaseA.releaseId,deployLease});
  let pair = first;
  if (reuse) {
    deployLease.close(); deployLease = null;
    f.write('mcp-server/src/index.ts','export const payload = "next";\n');
    const releaseB = await f.prepare();
    deployLease = acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
    pair = store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:releaseB.releaseId,
      reuseBootstrapId:first.bootstrapId,deployLease});
  }
  const evidence = store.prepareRuntimeEvidence({repositoryRoot:f.root,pairs:[pair]});
  t.after(() => evidence.close());
  const expectedCurrent = store.readActivation({repositoryRoot:f.root});
  const destination = store.preparePairActivation({repositoryRoot:f.root,pair,expectedCurrent,deployLease});
  return {f,pair,evidence,destination,expectedCurrent,deployLease,sourceReleaseId:releaseA.releaseId};
}

function publicationLease(root) {
  return acquireLease(path.join(root,'.jhw-runtime/publication.lock'),{create:true});
}

function invalidLease(file, kind) {
  if (kind === 'raw') {
    const fd=fs.openSync(file,fs.constants.O_RDWR);
    return {lease:{fd,close(){fs.closeSync(fd);}},cleanup() {}};
  }
  if (kind === 'shared') {
    const lease=acquireLease(file,{shared:true});
    return {lease,cleanup(){lease.close();}};
  }
  const lease=acquireLease(file);
  const fd=lease.fd;
  lease.close();
  const opened=[];
  while(!opened.includes(fd)){
    const candidate=fs.openSync(file,fs.constants.O_RDWR);
    opened.push(candidate);
    assert.ok(candidate<=fd,'fixture must be able to reuse the closed descriptor number');
  }
  return {lease,cleanup(){for(const openedFd of opened)fs.closeSync(openedFd);}};
}

test('v2 publication rejects mutation after complete validation', async t => {
  const cases = [
    ['same-size in-place edit with restored mtime', ({f,pair}) => {
      const file=path.join(f.root,`.jhw-runtime/releases/${pair.releaseId}/scripts/runtime-entry.mjs`);
      const before=fs.statSync(file,{bigint:true});
      const bytes=fs.readFileSync(file); bytes[0]^=0xff; fs.writeFileSync(file,bytes);
      fs.utimesSync(file,Number(before.atimeNs)/1e9,Number(before.mtimeNs)/1e9);
    }],
    ['inode replacement', ({f,pair}) => {
      const file=path.join(f.root,`.jhw-runtime/releases/${pair.releaseId}/mcp-server/dist/index.js`);
      const replacement=`${file}.replacement`;
      fs.writeFileSync(replacement,fs.readFileSync(file),{mode:0o644});
      fs.renameSync(replacement,file);
    }],
    ['directory replacement', ({f,pair}) => {
      const directory=path.join(f.root,`.jhw-runtime/releases/${pair.releaseId}/scripts`);
      fs.renameSync(directory,`${directory}.old`);
      fs.mkdirSync(directory,{mode:0o755});
    }],
    ['symlink replacement', ({f,pair}) => {
      const link=path.join(f.root,`.jhw-runtime/releases/${pair.releaseId}/mcp-server/.env`);
      fs.unlinkSync(link); fs.symlinkSync(path.join(f.root,'mcp-server/other-env'),link);
    }],
    ['additional file', ({f,pair}) => {
      fs.writeFileSync(path.join(f.root,`.jhw-runtime/releases/${pair.releaseId}/scripts/extra`),'x',{mode:0o644});
    }],
    ['manifest replacement', ({f,pair}) => {
      const file=path.join(f.root,`.jhw-runtime/releases/${pair.releaseId}/manifest.json`);
      const replacement=`${file}.replacement`;
      fs.writeFileSync(replacement,fs.readFileSync(file),{mode:0o600});
      fs.renameSync(replacement,file);
    }],
  ];
  for (const [name,mutate] of cases) await t.test(name,async t => {
    const state=await prepared(t);
    const before=store.readActivation({repositoryRoot:state.f.root});
    mutate(state);
    assert.throws(() => store.revalidateRuntimeEvidence(state.evidence), {code:'DEPLOY_SOURCE_CHANGED'});
    const lease=publicationLease(state.f.root);
    try {
      // A changed file must not look like a publication that ran out of time.
      assert.throws(() => store.publishPreparedActivation({...state,repositoryRoot:state.f.root,
        publicationLease:lease}), error => error.code==='DEPLOY_SOURCE_CHANGED' && error.reason===undefined);
    } finally { lease.close(); }
    assert.deepEqual(store.readActivation({repositoryRoot:state.f.root}),before);
  });
});

const probeFile = 'mcp-server/src/probe/deep/item.ts';
test('the publication recheck checks the path above a release a fixed number of times', async t => {
  const count = async extra => {
    const {f,evidence} = await prepared(t,{write:f => {
      f.write(probeFile,'export const probe = 1;\n');
      for(let index=0;index<extra;index++)f.write(`mcp-server/src/extra/d-${index%8}/item-${index}.ts`,'export const extra = 1;\n');
    }});
    return onLstat(path.basename(f.root),0,()=>{},()=>store.revalidateRuntimeEvidence(evidence));
  };
  const small=await count(0);const large=await count(64);
  assert.ok(small>0);
  assert.equal(large,small,`64 more files changed the checks of the repository root from ${small} to ${large}`);
});

// The last check of `deep` is its closing check: by then every file has been compared.
for(const [phase,leaf] of [['the file comparison','item.ts'],['the closing check','deep']])
  test(`the publication recheck rejects a directory replaced, or replaced and restored, during ${phase}`, async t => {
    const {f,pair}=await prepared(t,{write:f=>f.write(probeFile,'export const probe = 1;\n')});
    const release=path.join(f.root,'.jhw-runtime/releases',pair.releaseId);
    const recheck=(at,act)=>{
      const evidence=store.prepareRuntimeEvidence({repositoryRoot:f.root,pairs:[pair]});
      try{return onLstat(leaf,at,act,()=>store.revalidateRuntimeEvidence(evidence));}finally{evidence.close();}
    };
    const last=recheck(0,()=>{});assert.ok(last>0);
    for(const [index,relative] of ['mcp-server/src/probe/deep','mcp-server/src/probe','mcp-server/src','mcp-server',''].entries())
      for(const restore of [false,true])await t.test(`${restore?'restored':'replaced'} ${relative||'release'}`,()=>{
        const target=path.join(release,relative);const outside=path.join(f.root,`outside-${index}-${restore}`);let fired=false;
        try{
          assert.throws(()=>recheck(last,()=>{fired=true;replaceDirectory(target,outside,restore);}),{code:'DEPLOY_SOURCE_CHANGED'});
          assert.equal(fired,true);
        }finally{if(fired&&!restore){fs.renameSync(target,`${outside}.copy`);fs.renameSync(`${outside}.kept`,target);}}
      });
    assert.equal(recheck(0,()=>{}),last);
  });
for(const [name,before] of [['replaced during the recheck',false],['replaced before the recheck',true]])
  test(`the publication recheck rejects a releases directory ${name}`, async t => {
    const {f,evidence}=await prepared(t,{write:f=>f.write(probeFile,'export const probe = 1;\n')});
    const releases=path.join(f.root,'.jhw-runtime/releases');const outside=path.join(f.root,'outside');let fired=false;
    const restore=()=>{fs.renameSync(releases,`${outside}.copy`);fs.renameSync(`${outside}.kept`,releases);};
    if(before)replaceDirectory(releases,outside,false);
    assert.throws(()=>onLstat('item.ts',1,()=>{fired=true;if(before)restore();else replaceDirectory(releases,outside,false);},
      ()=>store.revalidateRuntimeEvidence(evidence)),{code:'DEPLOY_SOURCE_CHANGED'});
    // The swap that was there from the start is refused before any file is compared.
    assert.equal(fired,!before);
    restore();
  });

test('prepared evidence is opaque, live, repository-bound, and pair-bound', async t => {
  const state=await prepared(t);
  const other=await createRuntimeFixture(t);
  await other.prepare();
  assert.deepEqual(Object.keys(state.evidence).sort(),['close']);
  assert.throws(() => store.revalidateRuntimeEvidence({...state.evidence}), {code:'DEPLOY_SOURCE_CHANGED'});
  assert.throws(() => store.preparePairActivation({repositoryRoot:state.f.root,
    pair:{...state.pair,compatibilityDigest:'0'.repeat(64)},expectedCurrent:state.expectedCurrent,
    deployLease:state.deployLease}), {code:'DEPLOY_ACTIVATION_INVALID'});
  const lease=publicationLease(state.f.root);
  try {
    assert.throws(() => store.publishPreparedActivation({repositoryRoot:other.root,destination:state.destination,
      expectedCurrent:state.expectedCurrent,evidence:state.evidence,publicationLease:lease}),
    {code:'DEPLOY_SOURCE_CHANGED'});
    assert.throws(() => store.publishPreparedActivation({repositoryRoot:state.f.root,destination:{...state.destination},
      expectedCurrent:state.expectedCurrent,evidence:state.evidence,publicationLease:lease}),
    {code:'DEPLOY_ACTIVATION_INVALID'});
  } finally { lease.close(); }
  state.evidence.close();
  assert.throws(() => store.revalidateRuntimeEvidence(state.evidence), {code:'DEPLOY_SOURCE_CHANGED'});
});

test('reused bootstrap evidence validates its original source release', async t => {
  const state=await prepared(t,{reuse:true});
  assert.notEqual(state.sourceReleaseId,state.pair.releaseId);
  const sourceHelper=path.join(state.f.root,`.jhw-runtime/releases/${state.sourceReleaseId}/scripts/runtime-entry.mjs`);
  fs.writeFileSync(sourceHelper,Buffer.alloc(fs.statSync(sourceHelper).size,0x78));
  assert.throws(() => store.revalidateRuntimeEvidence(state.evidence), {code:'DEPLOY_SOURCE_CHANGED'});
});

test('catalog evidence rejects content, inode, and deletion changes before publication', async t => {
  for (const [name,mutate] of [
    ['content',file=>fs.writeFileSync(file,'{}\n',{mode:0o600})],
    ['inode',file=>{
      const replacement=`${file}.replacement`;
      fs.writeFileSync(replacement,fs.readFileSync(file),{mode:0o600});
      fs.renameSync(replacement,file);
    }],
    ['deletion',file=>fs.unlinkSync(file)],
  ]) await t.test(name,async t=>{
    const state=await prepared(t,{reuse:true});
    const before=store.readActivation({repositoryRoot:state.f.root});
    const catalog=path.join(state.f.root,`.jhw-runtime/v2/bootstrap-catalog/${state.pair.bootstrapId}.json`);
    mutate(catalog);
    assert.throws(()=>store.revalidateRuntimeEvidence(state.evidence),{code:'DEPLOY_SOURCE_CHANGED'});
    const lease=publicationLease(state.f.root);
    try {
      assert.throws(()=>store.publishPreparedActivation({repositoryRoot:state.f.root,
        destination:state.destination,expectedCurrent:state.expectedCurrent,evidence:state.evidence,
        publicationLease:lease}),{code:'DEPLOY_SOURCE_CHANGED'});
    } finally {lease.close();}
    assert.deepEqual(store.readActivation({repositoryRoot:state.f.root}),before);
  });
});

test('prepared APIs reject a payload and bootstrap with different helper sets', async t=>{
  const f=await createRuntimeFixture(t);
  const releaseA=await f.prepare();
  let deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  t.after(()=>deployLease?.close());
  const pairA=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:releaseA.releaseId,deployLease});
  deployLease.close();deployLease=null;
  f.write('scripts/runtime-entry.mjs','export const incompatible = true;\n');
  const releaseB=await f.prepare();
  deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  const pairB=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:releaseB.releaseId,deployLease});
  const mismatched={...pairB,bootstrapId:pairA.bootstrapId};
  assert.throws(()=>store.prepareRuntimeEvidence({repositoryRoot:f.root,pairs:[mismatched]}),
    {code:'DEPLOY_SOURCE_CHANGED'});
  assert.throws(()=>store.preparePairActivation({repositoryRoot:f.root,pair:mismatched,
    expectedCurrent:null,deployLease}),{code:'DEPLOY_ACTIVATION_INVALID'});
});

test('publication requires a live issued exclusive lease capability',async t=>{
  for(const kind of ['raw','shared','reused'])await t.test(kind,async t=>{
    const state=await prepared(t);
    const lock=path.join(state.f.root,'.jhw-runtime/publication.lock');
    publicationLease(state.f.root).close();
    const invalid=invalidLease(lock,kind);
    try{
      assert.throws(()=>store.publishPreparedActivation({repositoryRoot:state.f.root,
        destination:state.destination,expectedCurrent:state.expectedCurrent,evidence:state.evidence,
        publicationLease:invalid.lease}),{code:'DEPLOY_ACTIVATION_INVALID'});
    }finally{invalid.cleanup();}
    assert.deepEqual(store.readActivation({repositoryRoot:state.f.root}),state.expectedCurrent);
  });
});

test('the longer publication budget requires a live issued exclusive admission lease',async t=>{
  const publish=(state,publication,admissionLease,elapsedNs)=>store.publishPreparedActivation({
    repositoryRoot:state.f.root,destination:state.destination,expectedCurrent:state.expectedCurrent,
    evidence:state.evidence,publicationLease:publication,publicationStartedNs:process.hrtime.bigint()-elapsedNs,admissionLease});
  for(const kind of ['raw','shared','reused','publication lease'])await t.test(kind,async t=>{
    const state=await prepared(t);const lock=path.join(state.f.root,'.jhw-runtime/admission.lock');
    acquireLease(lock,{create:true}).close();
    const publication=publicationLease(state.f.root);
    const invalid=kind==='publication lease'?{lease:publication,cleanup(){}}:invalidLease(lock,kind);
    try{
      assert.throws(()=>publish(state,publication,invalid.lease,2_000_000_000n),{code:'DEPLOY_ACTIVATION_INVALID'});
    }finally{invalid.cleanup();publication.close();}
    assert.deepEqual(store.readActivation({repositoryRoot:state.f.root}),state.expectedCurrent);
  });
  for(const [name,held,elapsedNs,published] of [
    ['no admission after two seconds',false,2_000_000_000n,false],
    ['exclusive admission after two seconds',true,2_000_000_000n,true],
    ['exclusive admission after five seconds',true,5_000_000_000n,false],
  ])await t.test(name,async t=>{
    const state=await prepared(t);
    const admission=acquireLease(path.join(state.f.root,'.jhw-runtime/admission.lock'),{create:true});
    const publication=publicationLease(state.f.root);
    const attempt=()=>publish(state,publication,held?admission:null,elapsedNs);
    try{
      if(published)assert.equal(attempt().activationId,state.destination.activationId);
      else assert.throws(attempt,{code:'DEPLOY_SOURCE_CHANGED',reason:'publication_time_limit'});
    }finally{publication.close();admission.close();}
    assert.equal(store.readActivation({repositoryRoot:state.f.root})?.activationId,
      published?state.destination.activationId:state.expectedCurrent?.activationId);
  });
});

test('activation preparation requires a live issued exclusive deploy lease capability',async t=>{
  for(const kind of ['raw','shared','reused'])await t.test(kind,async t=>{
    const state=await prepared(t);
    state.deployLease.close();state.deployLease=null;
    const invalid=invalidLease(path.join(state.f.root,'.jhw-runtime/deploy.lock'),kind);
    try{
      assert.throws(()=>store.preparePairActivation({repositoryRoot:state.f.root,pair:state.pair,
        expectedCurrent:state.expectedCurrent,deployLease:invalid.lease}),{code:'DEPLOY_ACTIVATION_INVALID'});
    }finally{invalid.cleanup();}
    assert.deepEqual(store.readActivation({repositoryRoot:state.f.root}),state.expectedCurrent);
  });
});

test('invalid manifest is rejected before any payload artifact opens', async t => {
  const state=await prepared(t);
  state.evidence.close();
  const manifest=path.join(state.f.root,`.jhw-runtime/releases/${state.pair.releaseId}/manifest.json`);
  fs.writeFileSync(manifest,'{}\n',{mode:0o600});
  const payload=path.join(state.f.root,`.jhw-runtime/releases/${state.pair.releaseId}/mcp-server/dist/runtime/mcp.cjs`);
  let payloadOpenedBeforeValidation=false;
  const original=fs.openSync;
  fs.openSync=function(name,...args){
    try { if(fs.realpathSync(name)===payload)payloadOpenedBeforeValidation=true; } catch {}
    return original.call(this,name,...args);
  };
  try {
    assert.throws(() => store.prepareRuntimeEvidence({repositoryRoot:state.f.root,pairs:[state.pair]}),
      {code:'DEPLOY_RELEASE_INVALID'});
  } finally { fs.openSync=original; }
  assert.equal(payloadOpenedBeforeValidation,false);
});

test('prepared activation fails closed until migration anchor support exists', async t => {
  const state=await prepared(t);
  assert.throws(() => store.preparePairActivation({repositoryRoot:state.f.root,pair:state.pair,
    expectedCurrent:state.expectedCurrent,migrationId:`m-${'1'.repeat(32)}`,deployLease:state.deployLease}),
  {code:'DEPLOY_ACTIVATION_INVALID'});
  const v1={activationId:`a-${'1'.repeat(32)}`,releaseId:state.pair.releaseId,
    predecessorActivationId:null,observation:{target:`activations/a-${'1'.repeat(32)}`,dev:'1',ino:'1',ctimeNs:'1'}};
  assert.throws(() => store.preparePairActivation({repositoryRoot:state.f.root,pair:state.pair,
    expectedCurrent:v1,deployLease:state.deployLease}),{code:'DEPLOY_ACTIVATION_INVALID'});
});

test('prepared activation publishes exact v2 destination without duplicate payload hashing', async t => {
  const state=await prepared(t,{reuse:true});
  assert.deepEqual(Object.keys(state.destination).sort(),[
    'activationId','bootstrapId','compatibilityDigest','migrationId','predecessorActivationId',
    'releaseId','runtimeContract','version',
  ]);
  const payload=path.join(state.f.root,`.jhw-runtime/releases/${state.pair.releaseId}/mcp-server/dist/runtime/mcp.cjs`);
  let payloadReads=0;
  const original=fs.readSync;
  fs.readSync=function(fd,...args){
    try { if(fs.readlinkSync(`/proc/self/fd/${fd}`)===payload)payloadReads++; } catch {}
    return original.call(this,fd,...args);
  };
  const intents=[];
  const lease=publicationLease(state.f.root);
  let snapshot;
  try {
    snapshot=store.publishPreparedActivation({repositoryRoot:state.f.root,destination:state.destination,
      expectedCurrent:state.expectedCurrent,evidence:state.evidence,publicationLease:lease,
      onPointerIntent:value=>intents.push(value)});
  } finally { fs.readSync=original; lease.close(); }
  assert.equal(payloadReads,0);
  assert.deepEqual(intents,[state.destination]);
  assert.deepEqual(snapshot,{...state.destination,observation:snapshot.observation});
  assert.deepEqual(store.readActivation({repositoryRoot:state.f.root}),snapshot);
});

test('durable pointer witness keeps object identity across delayed rename ctime change',async t=>{
  const f=await createRuntimeFixture(t);const releaseA=await f.prepare();let deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  t.after(()=>deployLease?.close());const pairA=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:releaseA.releaseId,deployLease});
  const expectedCurrent=f.seedPair(pairA);deployLease.close();deployLease=null;f.write('mcp-server/src/index.ts','export const second = true;\n');const releaseB=await f.prepare();
  deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  const pairB=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:releaseB.releaseId,reuseBootstrapId:pairA.bootstrapId,deployLease});
  const evidence=store.prepareRuntimeEvidence({repositoryRoot:f.root,pairs:[pairA,pairB]});t.after(()=>evidence.close());
  const destination=store.preparePairActivation({repositoryRoot:f.root,pair:pairB,expectedCurrent,deployLease});
  const state={f,evidence,destination,expectedCurrent};
  const journals=path.join(state.f.root,'.jhw-runtime/v2/journals');fs.mkdirSync(journals,{recursive:true,mode:0o700});
  for(const directory of [path.join(state.f.root,'.jhw-runtime/v2'),journals])fs.chmodSync(directory,0o700);
  const journalDirectory=path.join(journals,`d-${'3'.repeat(32)}`);fs.mkdirSync(journalDirectory,{mode:0o700});
  let intent;let preRenameCtime;const lease=publicationLease(state.f.root);let snapshot;
  try{
    snapshot=store.publishPreparedActivation({repositoryRoot:state.f.root,destination:state.destination,
      expectedCurrent:state.expectedCurrent,evidence:state.evidence,publicationLease:lease,journalDirectory,
      onPointerIntent:(_destination,value)=>{intent=value;preRenameCtime=String(fs.lstatSync(path.join(journalDirectory,'pointer-witness/current'),{bigint:true}).ctimeNs);const until=Date.now()+25;while(Date.now()<until){}}});
  }finally{lease.close();}
  const linked=fs.lstatSync(path.join(journalDirectory,'pointer-witness/current'),{bigint:true});
  assert.equal(intent.witness.pointer.dev,String(linked.dev));assert.equal(intent.witness.pointer.ino,String(linked.ino));
  assert.equal(snapshot.observation.dev,intent.witness.pointer.dev);assert.equal(snapshot.observation.ino,intent.witness.pointer.ino);
  assert.notEqual(snapshot.observation.ctimeNs,preRenameCtime,'published ctime must come from the actual pointer, not a pre-rename timestamp');
});

test('publication requires prepared evidence for the exact v2 origin pair', async t => {
  const f=await createRuntimeFixture(t);
  const releaseA=await f.prepare();
  let deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  t.after(()=>deployLease?.close());
  const pairA=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:releaseA.releaseId,deployLease});
  const expectedCurrent=f.seedPair(pairA);
  deployLease.close();deployLease=null;
  f.write('mcp-server/src/index.ts','export const second = true;\n');
  const releaseB=await f.prepare();
  deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  const pairB=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:releaseB.releaseId,
    reuseBootstrapId:pairA.bootstrapId,deployLease});
  const evidence=store.prepareRuntimeEvidence({repositoryRoot:f.root,pairs:[pairB]});
  t.after(()=>evidence.close());
  const destination=store.preparePairActivation({repositoryRoot:f.root,pair:pairB,expectedCurrent,deployLease});
  const lease=publicationLease(f.root);
  try {
    assert.throws(()=>store.publishPreparedActivation({repositoryRoot:f.root,destination,expectedCurrent,
      evidence,publicationLease:lease}),{code:'DEPLOY_SOURCE_CHANGED'});
  } finally { lease.close(); }
  assert.deepEqual(store.readActivation({repositoryRoot:f.root}),expectedCurrent);
});

test('pointer intent must complete synchronously before current changes', async t => {
  for (const [name,onPointerIntent] of [
    ['callback failure',()=>{throw new Error('journal fsync failed');}],
    ['async callback',()=>Promise.resolve()],
  ]) await t.test(name,async t => {
    const state=await prepared(t);
    const before=store.readActivation({repositoryRoot:state.f.root});
    const lease=publicationLease(state.f.root);
    try {
      assert.throws(()=>store.publishPreparedActivation({repositoryRoot:state.f.root,
        destination:state.destination,expectedCurrent:state.expectedCurrent,evidence:state.evidence,
        publicationLease:lease,onPointerIntent}));
    } finally { lease.close(); }
    assert.deepEqual(store.readActivation({repositoryRoot:state.f.root}),before);
  });
});

test('prepared consumer checks reuse full evidence while root proof stays independently live', async t => {
  const f=await createRuntimeFixture(t);
  const release=await f.prepare();
  const deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  t.after(()=>deployLease.close());
  const pair=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:release.releaseId,deployLease});
  const current=f.seedPair(pair);
  const admission=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true,create:true});
  t.after(()=>admission.close());
  const binding=store.bindEntryPair({repositoryRoot:f.root,selectedPair:pair,kind:'session',admissionLease:admission});
  t.after(()=>binding.close());
  const roots=store.inspectSessionBindingsV2({repositoryRoot:f.root})
    .filter(row=>row.kind==='session'&&row.live).map(({live,...row})=>row);
  assert.equal(roots.length,1);
  const evidence=store.prepareRuntimeEvidence({repositoryRoot:f.root,pairs:[pair]});
  t.after(()=>evidence.close());
  const prepared=store.preparePairPublicationEvidence({repositoryRoot:f.root,evidence,current,roots});
  assert.deepEqual(store.revalidatePairPublicationEvidence({repositoryRoot:f.root,prepared}),roots);
  const original=fs.readSync;let releaseReads=0;
  fs.readSync=function(fd,...args){
    try{if(fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(path.join(f.root,'.jhw-runtime/releases')+path.sep))releaseReads++;}catch{}
    return original.call(this,fd,...args);
  };
  try{
    for(let index=0;index<32;index++)assert.equal(store.verifyPairPublicationConsumer({prepared,
      observation:{pid:process.pid,startTime:roots[0].owner.startTime,category:'managed',args:[],token:roots[0].token}}),true);
    assert.deepEqual(store.revalidatePairPublicationEvidence({repositoryRoot:f.root,prepared}),roots);
  }finally{fs.readSync=original;}
  assert.equal(releaseReads,0);
  const baselineBound=observation=>{
    try{store.resolveSessionBindingV2({repositoryRoot:f.root,token:observation.token,pid:observation.pid});return true;}
    catch{return false;}
  };
  const preparedBound=observation=>store.verifyPairPublicationConsumer({prepared,observation});
  const consumerCases=[
    {name:'exact root owner and token',expected:true,
      observation:{pid:process.pid,startTime:roots[0].owner.startTime,category:'managed',args:[],token:roots[0].token}},
    {name:'unknown token',expected:false,
      observation:{pid:process.pid,startTime:roots[0].owner.startTime,category:'managed',args:[],token:'invalid'}},
    {name:'unrelated process',expected:false,
      observation:{pid:999999999,startTime:roots[0].owner.startTime,category:'managed',args:[],token:roots[0].token}},
  ];
  for(const {name,expected,observation} of consumerCases){
    const baseline=baselineBound(observation);
    const reused=preparedBound(observation);
    assert.equal(baseline,expected,name+' baseline result');
    assert.equal(reused,expected,name+' prepared result');
    assert.equal(reused,baseline,name+' methods disagree');
  }
  binding.close();
  assert.deepEqual(store.revalidatePairPublicationEvidence({repositoryRoot:f.root,prepared}),[],
    'fresh root evidence exposes membership loss even though the prepared process proof remains opaque');
});

// Break caught: an unexpected root whose lease is no longer held failed non-prune publication (#280).
// Preservation: an unexpected root whose lease is held still fails it.
test('non-prune publication skips an unexpected root without a held lease and rejects a live one', async t => {
  const f=await createRuntimeFixture(t);
  const release=await f.prepare();
  const deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  t.after(()=>deployLease.close());
  const pair=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:release.releaseId,deployLease});
  const current=f.seedPair(pair);
  const admission=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true,create:true});
  t.after(()=>admission.close());
  const evidence=store.prepareRuntimeEvidence({repositoryRoot:f.root,pairs:[pair]});
  t.after(()=>evidence.close());
  const prepared=store.preparePairPublicationEvidence({repositoryRoot:f.root,evidence,current,roots:[]});
  const dead=store.bindEntryPair({repositoryRoot:f.root,selectedPair:pair,kind:'session',admissionLease:admission});
  dead.lease.close();dead.generationLease.close();
  assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/v2/sessions',dead.id,'manifest.json')),true);
  assert.equal(store.inspectSessionBindingsV2({repositoryRoot:f.root}).find(row=>row.id===dead.id)?.live,false);
  assert.deepEqual(store.revalidatePairPublicationEvidence({repositoryRoot:f.root,prepared}),[]);
  const live=store.bindEntryPair({repositoryRoot:f.root,selectedPair:pair,kind:'session',admissionLease:admission});
  t.after(()=>live.close());
  assert.throws(()=>store.revalidatePairPublicationEvidence({repositoryRoot:f.root,prepared}),{code:'DEPLOY_SESSION_INVALID'});
});

test('module-only pair observation requires both real MCP probes before post-probe census', async t => {
  const f=await createRuntimeFixture(t);
  const release=await f.prepare();
  const deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  const pair=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:release.releaseId,deployLease});
  const current=f.seedPair(pair);
  deployLease.close();
  f.write('mcp-server/src/index.ts','export const observedCandidate = true;\n');
  const candidate=await f.prepare();
  const procRoot=path.join(f.home,'observation-proc');fs.mkdirSync(procRoot,{mode:0o700});
  const events=[];
  let observed;
  await assert.rejects(observeCompatiblePairDeployment({repositoryRoot:f.root,home:f.home,procRoot,
    environment:f.environment,releaseId:candidate.releaseId,phaseRunner:async()=>{},observe:event=>events.push(event)}),
  error=>{observed=error.observations;return error.code==='DEPLOY_VALIDATION_FAILED';});
  assert.deepEqual(observed.reached,['preliminary']);
  assert.equal(observed.failed,undefined,'candidate probe failure must not be mislabeled as root mismatch');
  assert.equal(observed.stages[0].observation.outcome,'complete');
  assert.ok(observed.stages[0].observation.elapsedMs>=0);
  assert.deepEqual(events,[
    {phase:'inventory_start',stage:'preliminary',exclusive:false},
    {phase:'inventory_complete',stage:'preliminary',exclusive:false},
  ]);
  assert.deepEqual(store.readActivation({repositoryRoot:f.root}),current);
  assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/v2/journals')),false,
    'read-only observation must not create a deployment journal');
});

test('module-only pair observation stops after the first incomplete stage', async t => {
  const f=await createRuntimeFixture(t);
  const release=await f.prepare();
  const deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  const pair=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:release.releaseId,deployLease});
  const current=f.seedPair(pair);
  deployLease.close();
  f.write('mcp-server/src/index.ts','export const incompleteCandidate = true;\n');
  const candidate=await f.prepare();
  const procRoot=path.join(f.home,'incomplete-observation-proc');fs.mkdirSync(procRoot,{mode:0o700});
  fs.mkdirSync(path.join(procRoot,'100'),{mode:0o700});
  const result=await observeCompatiblePairDeployment({repositoryRoot:f.root,home:f.home,procRoot,
    environment:f.environment,releaseId:candidate.releaseId,phaseRunner:async()=>{}});
  const catalog=path.join(f.root,'.jhw-runtime/v2/bootstrap-catalog');
  assert.deepEqual(fs.readdirSync(catalog).map(name=>JSON.parse(fs.readFileSync(path.join(catalog,name),'utf8')).sourceReleaseId).sort(),
    [release.releaseId,candidate.releaseId].sort());
  assert.deepEqual(result.reached,['preliminary']);
  assert.deepEqual(result.missed,['post_probe','publication']);
  assert.equal(result.stages[0].observation.outcome,'incomplete');
  assert.deepEqual(result.probes,{current:false,candidate:false});
  assert.equal(result.stages[0].inventory.uncertain,1);
  assert.ok(result.stages[0].observation.causeCounts.record_unreadable>=1);
  assert.deepEqual(result.currentBefore,current);
  assert.deepEqual(result.currentAfter,current);
  assert.deepEqual(store.readActivation({repositoryRoot:f.root}),current);
  assert.equal(fs.existsSync(path.join(f.root,'.jhw-runtime/v2/journals')),false);
});

test('module-only pair observation attributes changed root membership to its exact stage', async t => {
  const f=await createRuntimeFixture(t);
  const release=await f.prepare();
  const deployLease=acquireLease(path.join(f.root,'.jhw-runtime/deploy.lock'));
  const pair=store.ensureBootstrapGeneration({repositoryRoot:f.root,releaseId:release.releaseId,deployLease});
  const current=f.seedPair(pair);
  deployLease.close();
  f.write('mcp-server/src/index.ts','export const rootChangeCandidate = true;\n');
  const candidate=await f.prepare();
  const procRoot=path.join(f.home,'root-change-observation-proc');fs.mkdirSync(procRoot,{mode:0o700});
  const admission=acquireLease(path.join(f.root,'.jhw-runtime/admission.lock'),{shared:true,create:true});
  t.after(()=>admission.close());
  let binding=store.bindEntryPair({repositoryRoot:f.root,selectedPair:pair,kind:'session',admissionLease:admission});
  let observed;
  t.after(()=>binding?.close());
  let caught;
  await assert.rejects(observeCompatiblePairDeployment({repositoryRoot:f.root,home:f.home,procRoot,
    environment:f.environment,releaseId:candidate.releaseId,phaseRunner:async()=>{},observe:event=>{
      if(event.phase==='inventory_start'&&event.stage==='preliminary') {
        binding.close();binding=null;
      }
    }}),error=>{caught=error;observed=error.observations;return true;});
  assert.ok(observed,'root-change failure must carry stage observations');
  assert.equal(caught.code,'DEPLOY_CONSUMERS_ACTIVE');
  assert.equal(caught.reason,'root_membership_changed');
  assert.deepEqual(observed.reached,[]);
  assert.deepEqual(observed.missed,['preliminary','post_probe','publication']);
  assert.equal(observed.failed.stage,'preliminary');
  assert.equal(observed.failed.outcome,'disallowed');
  assert.equal(observed.failed.causeCounts.root_mismatch,1);
  assert.deepEqual(observed.probes,{current:false,candidate:false});
  assert.deepEqual(store.readActivation({repositoryRoot:f.root}),current);
});
