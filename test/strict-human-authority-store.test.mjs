import { storeTest as test, storeRoot } from './ext4-store-root.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fork} from 'node:child_process';
import {captureStrictManifest} from '../lib/strict-capture.mjs';
import {createCaptureStore} from '../lib/strict-capture-store.mjs';
import {createHumanAuthorityStore,openHumanAuthorityStore,openHumanAuthorityHistory,preparePinnedHumanAuthorityStore,readPinnedApproval} from '../lib/strict-human-authority-store.mjs';
import {authorityBinding} from '../lib/strict-authority-binding.mjs';
import {HUMAN_AUTHORITY_POLICY} from '../lib/strict-human-authority.mjs';
import {deriveHumanCode} from '../lib/strict-human-command.mjs';
import {openPinnedHumanAuthorityStore} from '../lib/strict-human-authority-store.mjs';
import {humanRecordInstanceId} from '../lib/strict-anchor-head.mjs';
const linux=(name,fn)=>test(name,{skip:process.platform!=='linux'},fn);
function fixture(t,caps={}){
 const base=fs.mkdtempSync(path.join(storeRoot(),'human-writer-'));t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
 const work=path.join(base,'work');fs.mkdirSync(work);fs.writeFileSync(path.join(work,'file'),'// SKEL[1] body\nreturn 1;\n// /SKEL[1]\n');
 const fd=fs.openSync(work,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);t.after(()=>fs.closeSync(fd));
 const observe=()=>captureStrictManifest(fd,[{path:'file',mode:'fenced'}]);const capture=observe();
 const captures=createCaptureStore(path.join(base,'captures'));captures.put(capture);
 const state={protocolVersion:2,projectId:'p',sessionId:'s',reviewRoundId:'r1',phase:'skeleton',revision:0,reviewVersion:capture.shapeVersion,captureVersion:capture.captureVersion,approvedVersion:null,approvedCaptureVersion:null};
 const enrollment={state,policy:{policyVersion:HUMAN_AUTHORITY_POLICY,roundMismatchCap:2,sessionMismatchCap:4,commandCap:20,authorityCap:10,...caps}};
 const count={observe:0,clock:0,key:0,epoch:0,round:0};let store;
 const deps={captureStore:captures,observeUnderLock(){count.observe++;assert.equal(fs.existsSync(path.join(dir,'.authority-lock')),true);return observe();},clock(){count.clock++;return '2026-11-13T12:00:00.000Z';},keyBytes(){count.key++;return Buffer.alloc(32,count.key);},epochId(){return 'e'+(++count.epoch);},roundId(){return 'r'+(1+(++count.round));}};
 const dir=path.join(base,'authority');store=createHumanAuthorityStore(dir,enrollment,deps);
 const record=()=>JSON.parse(fs.readFileSync(path.join(dir,'human-authority.json'),'utf8'));
 const command=(requestId,action='approve')=>{const r=record(),key=Buffer.from(r.epochs.at(-1).keyHex,'hex');return {requestId,action,code:deriveHumanCode(r.authority.state,action,key)};};
 return {base,dir,store,deps,count,record,command,capture,captures,enrollment,context:{projectId:'p',sessionId:'s'}};
}
linux('prepared enrollment pins the original record before installation and returns a pinned command handle',t=>{
 const f=fixture(t),dir=path.join(f.base,'prepared'),file=path.join(dir,'human-authority.json');
 const prepared=preparePinnedHumanAuthorityStore(dir,f.enrollment,f.deps);
 assert.ok(Object.isFrozen(prepared));
 assert.deepEqual(Reflect.ownKeys(prepared).sort(),['authorityInstanceId','install']);
 assert.match(prepared.authorityInstanceId,/^[a-f0-9]{64}$/);
 assert.equal(fs.existsSync(dir),false);
 const before={...f.count};
 f.enrollment.state.sessionId='changed';
 f.enrollment.policy.commandCap=1;
 const store=prepared.install();
 assert.deepEqual(f.count,before);
 assert.deepEqual(Reflect.ownKeys(store).sort(),['endSession','recapture','state','verifyAndCommit']);
 assert.deepEqual(store.state(),f.store.state());
 const record=JSON.parse(fs.readFileSync(file));
 assert.equal(record.context.sessionId,'s');
 assert.equal(record.policy.commandCap,20);
 assert.equal(humanRecordInstanceId(record),prepared.authorityInstanceId);
 assert.notEqual(humanRecordInstanceId(f.record()),prepared.authorityInstanceId);
 assert.throws(()=>prepared.install(),/already attempted/);
 fs.copyFileSync(path.join(f.dir,'human-authority.json'),file);
 assert.deepEqual(store.state(),{kind:'rejected',code:'unavailable'});
});
linux('prepared enrollment is spent after a lost capture or a failed post-rename sync',t=>{
 const f=fixture(t);
 let missing=false;
 const captureStore={get(id){if(missing)throw Error('capture lost');return f.captures.get(id);},put:f.deps.captureStore.put};
 const lost=path.join(f.base,'lost');
 const first=preparePinnedHumanAuthorityStore(lost,f.enrollment,{...f.deps,captureStore});
 missing=true;
 assert.throws(()=>first.install(),/capture lost/);
 assert.equal(fs.existsSync(lost),false);
 missing=false;
 assert.throws(()=>first.install(),/already attempted/);
 for(const point of ['directory','release']){
  const dir=path.join(f.base,point),file=path.join(dir,'human-authority.json');
  const prepared=preparePinnedHumanAuthorityStore(dir,f.enrollment,{...f.deps,storageOperations:{
   fsyncSync(fd){
    if(fs.readlinkSync('/proc/self/fd/'+fd)===dir&&fs.existsSync(file)
       &&fs.existsSync(path.join(dir,'.authority-lock'))===(point==='directory'))throw Error('lost sync '+point);
    fs.fsyncSync(fd);
   }
  }});
  assert.throws(()=>prepared.install(),new RegExp('lost sync '+point));
  assert.equal(humanRecordInstanceId(JSON.parse(fs.readFileSync(file))),prepared.authorityInstanceId);
  assert.throws(()=>prepared.install(),/already attempted/);
 }
});
linux('fixed human namespace, redacted handle and reopen preserve durable approval',t=>{
 const f=fixture(t);assert.deepEqual(Object.keys(f.store).sort(),['endSession','recapture','state','verifyAndCommit']);
 const c=f.command('approve'),result=f.store.verifyAndCommit(c);assert.equal(result.kind,'committed');
 assert.deepEqual(Object.keys(f.store.state()).sort(),['admissions','captureVersion','phase','reviewVersion','revision']);
 const before={...f.count};const reopened=openHumanAuthorityStore(f.dir,f.context,f.deps);assert.deepEqual(reopened.verifyAndCommit(c),result);assert.deepEqual(f.count,before);
 assert.equal(fs.existsSync(path.join(f.dir,'authority.json')),false);assert.throws(()=>createHumanAuthorityStore(f.dir,f.enrollment,f.deps));assert.throws(()=>openHumanAuthorityStore(f.dir,{projectId:'other',sessionId:'s'},f.deps));
 fs.writeFileSync(path.join(f.dir,'authority.json'),'{}');assert.throws(()=>openHumanAuthorityStore(f.dir,f.context,f.deps));
});
linux('matching public readiness state does not substitute for enrolled context',t=>{
 const f=fixture(t);
 const expectedState=f.store.state();
 const recordFile=path.join(f.dir,'human-authority.json');
 const originalBytes=fs.readFileSync(recordFile);
 for(const [name,otherContext] of [
  ['project',{...f.context,projectId:'other-project'}],
  ['session',{...f.context,sessionId:'other-session'}],
 ]){
  const dir=path.join(f.base,'other-'+name);
  createHumanAuthorityStore(dir,{...f.enrollment,state:{...f.enrollment.state,...otherContext}},f.deps);
  const otherFile=path.join(dir,'human-authority.json');
  const otherBytes=fs.readFileSync(otherFile);
  const counters={...f.count};

  // Public fields deliberately coincide across independent enrollments.
  const other=openHumanAuthorityStore(dir,otherContext,f.deps);
  assert.deepEqual(other.state(),expectedState);
  assert.throws(()=>openHumanAuthorityStore(dir,f.context,f.deps),/context mismatch/);
  assert.deepEqual(fs.readFileSync(otherFile),otherBytes);

  // Simulate a protected-host record replacement between open and state().
  fs.copyFileSync(otherFile,recordFile);
  assert.deepEqual(f.store.state(),{kind:'rejected',code:'unavailable'});
  assert.deepEqual(fs.readFileSync(recordFile),otherBytes);
  assert.deepEqual(f.count,counters);
  fs.writeFileSync(recordFile,originalBytes);
  assert.deepEqual(f.store.state(),expectedState);
 }
});
linux('history-only lookup refuses an uncommitted request and resolves only the retained identity',t=>{
 const f=fixture(t);
 const file=path.join(f.dir,'human-authority.json');
 const command=f.command('lost-approval');
 const unavailable={kind:'rejected',code:'unavailable'};
 let captureReads=0;
 const deps={captureStore:{get(id){captureReads++;return f.captures.get(id);}}};
 const reader=openHumanAuthorityHistory(f.dir,f.context,deps);
 assert.deepEqual(Object.keys(reader),['lookup']);
 assert.throws(()=>openHumanAuthorityHistory(f.dir,{...f.context,sessionId:'other'},deps),/context mismatch/);

 const initial=fs.readFileSync(file),before={...f.count};
 assert.deepEqual(reader.lookup('verifyAndCommit',command),unavailable);
 assert.deepEqual(reader.lookup('endSession',{requestId:'lost-end'}),unavailable);
 assert.deepEqual(fs.readFileSync(file),initial);
 assert.deepEqual(f.count,before);
 assert.equal(captureReads,0);

 const approval=f.store.verifyAndCommit(command);
 assert.equal(approval.kind,'committed');
 const end=f.store.endSession({requestId:'end'});
 assert.equal(end.kind,'admissions-revoked');
 const committed=fs.readFileSync(file),atCommit={...f.count};
 const reopened=openHumanAuthorityHistory(f.dir,f.context,deps);
 assert.deepEqual(reopened.lookup('verifyAndCommit',{...command,code:command.code.toLowerCase()}),approval);
 assert.ok(captureReads>0);
 assert.deepEqual(reopened.lookup('endSession',{requestId:'end'}),end);
 assert.deepEqual(reopened.lookup('endSession',{requestId:command.requestId}),unavailable);
 assert.deepEqual(reopened.lookup('verifyAndCommit',{...command,action:'reshape'}),unavailable);
 assert.deepEqual(reopened.lookup('verifyAndCommit',{...command,requestId:'absent'}),unavailable);
 assert.deepEqual(fs.readFileSync(file),committed);
 assert.deepEqual(f.count,atCommit);

 const foreignDir=path.join(f.base,'foreign-history');
 const foreign=createHumanAuthorityStore(foreignDir,{
  ...f.enrollment,state:{...f.enrollment.state,sessionId:'other-session'},
 },f.deps);
 assert.equal(foreign.endSession({requestId:'end'}).kind,'admissions-revoked');
 const foreignFile=path.join(foreignDir,'human-authority.json');
 const substituted=fs.readFileSync(foreignFile);
 fs.copyFileSync(foreignFile,file);
 assert.deepEqual(reopened.lookup('endSession',{requestId:'end'}),unavailable);
 assert.deepEqual(fs.readFileSync(file),substituted);
});
linux('history-only lookup refuses a held lock, missing capture or failed durability check',t=>{
 const f=fixture(t);
 const command=f.command('retained');
 assert.equal(f.store.verifyAndCommit(command).kind,'committed');
 const file=path.join(f.dir,'human-authority.json');
 const before=fs.readFileSync(file),counts={...f.count};
 const deps={captureStore:f.captures};
 const reader=openHumanAuthorityHistory(f.dir,f.context,deps);
 const unavailable={kind:'rejected',code:'unavailable'};
 const lock=path.join(f.dir,'.authority-lock');
 fs.mkdirSync(lock,{mode:0o700});
 assert.deepEqual(reader.lookup('verifyAndCommit',command),unavailable);
 assert.ok(fs.existsSync(lock)); // The pre-existing holder directory is not ours.
 fs.rmdirSync(lock);

 const faulty=openHumanAuthorityHistory(f.dir,f.context,{...deps,storageOperations:{
  fsyncSync(fd){
   if(fs.readlinkSync('/proc/self/fd/'+fd)===file)throw Error('fixture record sync failed');
   fs.fsyncSync(fd);
  },
 }});
 assert.deepEqual(faulty.lookup('verifyAndCommit',command),unavailable);
 fs.unlinkSync(path.join(f.captures.directory,f.capture.captureVersion+'.json'));
 assert.deepEqual(reader.lookup('verifyAndCommit',command),unavailable);
 assert.deepEqual(fs.readFileSync(file),before);
 assert.deepEqual(f.count,counts);
});
linux('mismatch, lockout, end and full ledger replay without observation or entropy',t=>{
 const f=fixture(t,{commandCap:4});const good=f.command('wrong');const wrong={...good,code:good.code==='0000-0000'?'1111-1111':'0000-0000'};
 const mismatch=f.store.verifyAndCommit(wrong);assert.equal(mismatch.kind,'mismatch');assert.equal(f.store.verifyAndCommit({...wrong,requestId:'wrong2'}).kind,'mismatch');assert.equal(f.store.verifyAndCommit(f.command('locked')).kind,'locked');
 const end=f.store.endSession({requestId:'end'});assert.equal(end.kind,'admissions-revoked');const before={...f.count};assert.deepEqual(f.store.verifyAndCommit(wrong),mismatch);assert.deepEqual(f.store.endSession({requestId:'end'}),end);assert.equal(f.store.endSession({requestId:'overflow'}).kind,'journal-full');assert.equal(f.store.recapture({requestId:'wrong'}).code,'request-reused');assert.deepEqual(f.count,before);assert.equal(f.count.observe,0);
});
linux('recapture publication, reshape epoch and historical approval survive logical end',t=>{
 const f=fixture(t);assert.equal(f.store.recapture({requestId:'same'}).changed,false);const a=f.command('a'),approved=f.store.verifyAndCommit(a);assert.equal(approved.kind,'committed');
 const reshape=f.command('reshape','reshape'),reshaped=f.store.verifyAndCommit(reshape);assert.equal(reshaped.kind,'committed');assert.equal(f.count.key,2);assert.equal(f.count.epoch,2);assert.equal(f.count.round,1);
 f.store.endSession({requestId:'end'});const before={...f.count};assert.deepEqual(f.store.verifyAndCommit(a),approved);assert.deepEqual(f.store.verifyAndCommit(reshape),reshaped);assert.deepEqual(f.count,before);
});
linux('historical missing blobs refuse acknowledgment without rewriting result',t=>{
 const f=fixture(t),c=f.command('a');assert.equal(f.store.verifyAndCommit(c).kind,'committed');const bytes=fs.readFileSync(path.join(f.dir,'human-authority.json'));fs.unlinkSync(path.join(f.captures.directory,f.capture.captureVersion+'.json'));const before={...f.count};assert.equal(f.store.verifyAndCommit(c).code,'unavailable');assert.deepEqual(fs.readFileSync(path.join(f.dir,'human-authority.json')),bytes);assert.deepEqual(f.count,before);
});
linux('after rename failure is unknown and reopened retry durabilizes retained result',t=>{
 const f=fixture(t),c=f.command('a');const faulty=openHumanAuthorityStore(f.dir,f.context,{...f.deps,storageOperations:{renameSync(from,to){fs.renameSync(from,to);throw Error('after rename');}}});
 assert.equal(faulty.verifyAndCommit(c).code,'unavailable');const before={...f.count};const result=openHumanAuthorityStore(f.dir,f.context,f.deps).verifyAndCommit(c);assert.equal(result.kind,'committed');assert.deepEqual(f.count,before);
 const noSync=openHumanAuthorityStore(f.dir,f.context,{...f.deps,storageOperations:{fsyncSync(){throw Error('sync');}}});assert.equal(noSync.verifyAndCommit(c).code,'unavailable');
});
linux('protected dependency methods captured once; leftover lock never expires',t=>{
 const f=fixture(t);f.deps.captureStore={get(){throw Error('mutated');}};f.deps.observeUnderLock=()=>{throw Error('mutated');};assert.equal(f.store.recapture({requestId:'same'}).kind,'recaptured');
 fs.mkdirSync(path.join(f.dir,'.authority-lock'),{mode:0o700});assert.equal(f.store.endSession({requestId:'end'}).code,'unavailable');assert.equal(fs.existsSync(path.join(f.dir,'.authority-lock')),true);
});
test('unsupported host refuses before path inspection',{skip:process.platform==='linux'},()=>{let touched=false;const dir={toString(){touched=true;throw Error();}};assert.throws(()=>createHumanAuthorityStore(dir,{},{}));assert.throws(()=>openHumanAuthorityStore(dir,{},{}));assert.equal(touched,false);});
linux('enrollment callbacks cannot replace validated state or policy; exact constructor own data',t=>{
 const f=fixture(t);const dir=path.join(f.base,'second');const enrollment=JSON.parse(JSON.stringify(f.enrollment));
 const deps={...f.deps,keyBytes(){enrollment.state.captureVersion='a'.repeat(64);enrollment.policy.commandCap=1;return Buffer.alloc(32,8);}};
 const handle=createHumanAuthorityStore(dir,enrollment,deps);assert.equal(handle.state().captureVersion,f.capture.captureVersion);const r=JSON.parse(fs.readFileSync(path.join(dir,'human-authority.json')));assert.equal(r.policy.commandCap,20);
 const accessor=Object.defineProperty({state:f.enrollment.state},'policy',{enumerable:true,get(){throw Error('must not execute');}});assert.throws(()=>createHumanAuthorityStore(path.join(f.base,'accessor'),accessor,deps));
 assert.throws(()=>openHumanAuthorityStore(f.dir,{...f.context,[Symbol('extra')]:1},f.deps));
});
linux('pre-rename and file fsync faults reserve no command; same identity can later commit',t=>{
 for(const mode of ['rename','file-sync']){
  const f=fixture(t),c=f.command('approve');let renamed=false;
  const faulty=openHumanAuthorityStore(f.dir,f.context,{...f.deps,storageOperations:{renameSync(from,to){if(mode==='rename')throw Error('before rename');renamed=true;fs.renameSync(from,to);},fsyncSync(fd){if(mode==='file-sync'&&fs.readlinkSync('/proc/self/fd/'+fd).endsWith('.tmp'))throw Error('before file sync');fs.fsyncSync(fd);}}});
  assert.equal(faulty.verifyAndCommit(c).code,'unavailable');assert.equal(renamed,false);assert.equal(f.record().commands.length,0);assert.equal(f.record().authority.journal.length,0);assert.equal(f.record().current.sessionMismatchCount,0);
  assert.equal(openHumanAuthorityStore(f.dir,f.context,f.deps).verifyAndCommit(c).kind,'committed');assert.equal(f.record().commands.length,1);assert.equal(f.record().authority.journal.length,1);
 }
});
linux('parent barrier and lock cleanup faults never acknowledge retained success',t=>{
 for(const mode of ['parent-sync','cleanup']){
  const f=fixture(t),c=f.command('approve'),parent=fs.statSync(f.base);let armed=true;
  const faulty=openHumanAuthorityStore(f.dir,f.context,{...f.deps,storageOperations:{fsyncSync(fd){const st=fs.fstatSync(fd);if(armed&&mode==='parent-sync'&&st.dev===parent.dev&&st.ino===parent.ino)throw Error('parent barrier');fs.fsyncSync(fd);}}});
  const original=fs.rmdirSync;
  if(mode==='cleanup')fs.rmdirSync=function(name,...args){if(name===path.join(f.dir,'.authority-lock')&&armed)throw Error('lock cleanup');return original.call(fs,name,...args);};
  try{assert.equal(faulty.verifyAndCommit(c).code,'unavailable');}finally{fs.rmdirSync=original;armed=false;}
  assert.equal(f.record().commands.length,1);assert.equal(f.record().authority.journal.length,1);assert.equal(f.record().current.sessionMismatchCount,0);const before={...f.count};
  if(mode==='cleanup'){
   // Deliberate test-host reconciliation after verifying the known retained record.
   assert.equal(fs.existsSync(path.join(f.dir,'.authority-lock')),true);assert.equal(f.store.verifyAndCommit(c).code,'unavailable');fs.rmdirSync(path.join(f.dir,'.authority-lock'));
  }
  assert.equal(openHumanAuthorityStore(f.dir,f.context,f.deps).verifyAndCommit(c).kind,'committed');assert.deepEqual(f.count,before);assert.equal(f.record().commands.length,1);
 }
});
linux('pinned skeleton observation failures refuse without reserving approval or recapture requests',t=>{
 for(const operation of ['verifyAndCommit','recapture']){
  const f=fixture(t),file=path.join(f.dir,'human-authority.json'),lock=path.join(f.dir,'.authority-lock');
  const bytes=fs.readFileSync(file),pin=humanRecordInstanceId(f.record()),counts={...f.count};
  let broken=true,puts=0,observations=0;
  const pinned=openPinnedHumanAuthorityStore(f.dir,f.context,{...f.deps,
   observeUnderLock(){observations++;assert.equal(fs.existsSync(lock),true);if(broken)throw Object.assign(Error('observation failed'),{code:'ENOENT'});return f.capture;},
   captureStore:{get:f.captures.get,put(value){puts++;return f.captures.put(value);}},
  },pin);
  const args=operation==='verifyAndCommit'?f.command('repairable'):{requestId:'repairable'};
  assert.deepEqual(pinned[operation](args),{kind:'refused',reason:'capture-failed',requestId:'repairable'});
  assert.equal(observations,1);assert.equal(puts,0);assert.equal(fs.existsSync(lock),false);
  assert.deepEqual(fs.readFileSync(file),bytes);assert.deepEqual(f.count,counts);
  assert.equal(f.record().commands.length,0);assert.equal(f.record().authority.journal.length,0);
  broken=false;
  const result=pinned[operation](args);
  assert.equal(result.kind,operation==='verifyAndCommit'?'committed':'recaptured');
  assert.equal(puts,1);assert.equal(f.record().commands.length,1);assert.equal(f.record().authority.journal.length,1);
 }
});
linux('capture refusal is confined to pinned observer throws, excluding validation and publication errors',t=>{
 for(const failure of ['unpinned','invalid-capture','publication','capture-reader']){
  const f=fixture(t),file=path.join(f.dir,'human-authority.json'),bytes=fs.readFileSync(file);
  let puts=0;
  const deps={...f.deps,observeUnderLock(){if(failure==='unpinned')throw Error('observer');return failure==='invalid-capture'?{}:f.capture;},
   captureStore:{get(id){if(failure==='capture-reader')throw Error('reader');return f.captures.get(id);},put(value){puts++;if(failure==='publication')throw Error('publication');return f.captures.put(value);}}};
  const handle=failure==='unpinned'?openHumanAuthorityStore(f.dir,f.context,deps)
   :openPinnedHumanAuthorityStore(f.dir,f.context,deps,humanRecordInstanceId(f.record()));
  assert.deepEqual(handle.verifyAndCommit(f.command('approve')),{kind:'rejected',code:'unavailable'},failure);
  assert.equal(puts,failure==='publication'?1:0,failure);
  assert.deepEqual(fs.readFileSync(file),bytes);assert.equal(f.record().commands.length,0);
 }
});
linux('a pinned capture refusal is acknowledged only after record sync and lock release',t=>{
 for(const failure of ['none','sync','release']){
  const f=fixture(t),file=path.join(f.dir,'human-authority.json'),lock=path.join(f.dir,'.authority-lock');
  const bytes=fs.readFileSync(file);let observed=false,synced=false,released=false;
  const sync=fs.fsyncSync,rmdir=fs.rmdirSync;
  const syncMock=t.mock.method(fs,'fsyncSync',fd=>{
   if(observed&&fs.readlinkSync('/proc/self/fd/'+fd)===file){synced=true;if(failure==='sync')throw Error('record sync');}
   return sync(fd);
  });
  const releaseMock=t.mock.method(fs,'rmdirSync',(dir,...args)=>{
   if(dir===lock&&observed){released=true;if(failure==='release')throw Error('release');}
   return rmdir(dir,...args);
  });
  try{
   const handle=openPinnedHumanAuthorityStore(f.dir,f.context,{...f.deps,observeUnderLock(){observed=true;throw Error('observer');}},humanRecordInstanceId(f.record()));
   assert.deepEqual(handle.recapture({requestId:'capture'}),failure==='none'
    ?{kind:'refused',reason:'capture-failed',requestId:'capture'}:{kind:'rejected',code:'unavailable'},failure);
   assert.equal(synced,true,failure);assert.equal(released,true,failure);
   assert.deepEqual(fs.readFileSync(file),bytes);assert.equal(f.record().commands.length,0);
   assert.equal(fs.existsSync(lock),failure==='release');
  }finally{syncMock.mock.restore();releaseMock.mock.restore();}
 }
});

linux('publication failure cannot introduce a capture reference and wrong code cannot observe',t=>{
 const f=fixture(t);const file=path.join(f.base,'work','file');fs.writeFileSync(file,'// SKEL[1] body\nreturn 2;\n// /SKEL[1]\n');
 let attempted=0;const protectedStore={get:f.captures.get,put(){attempted++;throw Error('publication failure');}};
 const failing=openHumanAuthorityStore(f.dir,f.context,{...f.deps,captureStore:protectedStore});const good=f.command('bad');const bad={...good,code:good.code==='0000-0000'?'1111-1111':'0000-0000'};
 assert.equal(failing.verifyAndCommit(bad).kind,'mismatch');assert.equal(f.count.observe,0);assert.equal(attempted,0);
 assert.equal(failing.recapture({requestId:'capture'}).code,'unavailable');assert.equal(attempted,1);assert.equal(f.count.observe,1);assert.equal(f.record().commands.length,1);assert.equal(f.record().authority.journal.length,0);assert.equal(f.record().authority.state.captureVersion,f.capture.captureVersion);assert.equal(f.record().current.sessionMismatchCount,1);
 assert.equal(openHumanAuthorityStore(f.dir,f.context,f.deps).recapture({requestId:'capture'}).kind,'recaptured');assert.equal(f.record().commands.length,2);assert.equal(f.record().authority.journal.length,1);
});
linux('reused reshape round journals core refusal without key or epoch generation',t=>{
 const f=fixture(t);assert.equal(f.store.verifyAndCommit(f.command('approve')).kind,'committed');const rejected=openHumanAuthorityStore(f.dir,f.context,{...f.deps,roundId:()=> 'r1'}),c=f.command('reshape','reshape');const before={...f.count};const result=rejected.verifyAndCommit(c);
 assert.equal(result.kind,'rejected');assert.equal(result.code,'invalid-transition');assert.equal(f.count.key,before.key);assert.equal(f.count.epoch,before.epoch);assert.equal(f.record().epochs.length,1);assert.equal(f.record().commands.length,2);assert.equal(f.record().authority.journal.length,2);assert.equal(f.record().authority.state.phase,'fill');const after={...f.count};assert.deepEqual(rejected.verifyAndCommit(c),result);assert.deepEqual(f.count,after);
});
linux('missing, corrupt, legacy and mixed namespaces never open or repair',t=>{
 for(const mode of ['missing','corrupt','legacy','mixed']){
  const f=fixture(t),file=path.join(f.dir,'human-authority.json');
  if(mode==='missing'||mode==='legacy')fs.unlinkSync(file);
  if(mode==='corrupt')fs.writeFileSync(file,'{"format":"forged"}');
  if(mode==='legacy'||mode==='mixed')fs.writeFileSync(path.join(f.dir,'authority.json'),'{}');
  const names=fs.readdirSync(f.dir),bytes=Object.fromEntries(names.map(n=>[n,fs.readFileSync(path.join(f.dir,n),'utf8')]));const before={...f.count};
  assert.throws(()=>openHumanAuthorityStore(f.dir,f.context,f.deps));assert.throws(()=>createHumanAuthorityStore(f.dir,f.enrollment,f.deps));assert.deepEqual(f.count,before);assert.deepEqual(fs.readdirSync(f.dir),names);for(const n of names)assert.equal(fs.readFileSync(path.join(f.dir,n),'utf8'),bytes[n]);
 }
});
linux('separate processes contend under observation lock and reopen one retained core decision',async t=>{
 const f=fixture(t),c=f.command('same'),worker=path.join(f.base,'worker.mjs');
 fs.writeFileSync(worker,`import fs from 'node:fs';
import {openHumanAuthorityStore} from ${JSON.stringify(new URL('../lib/strict-human-authority-store.mjs',import.meta.url).href)};
import {openCaptureStore} from ${JSON.stringify(new URL('../lib/strict-capture-store.mjs',import.meta.url).href)};
process.on('message',v=>{const captures=openCaptureStore(v.captures);const store=openHumanAuthorityStore(v.dir,{projectId:'p',sessionId:'s'},{captureStore:captures,observeUnderLock(){process.send({held:true});if(v.pause){const until=performance.now()+10000;while(!fs.existsSync(v.release)){if(performance.now()>until)throw Error('test host did not release observation');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);}}return captures.get(v.capture);},clock:()=> '2026-11-13T12:00:00.000Z'});const result=store.verifyAndCommit(v.command);process.send({result});setImmediate(()=>process.disconnect());});`);
 const launch=pause=>{
  const child=fork(worker,[],{stdio:['ignore','ignore','inherit','ipc']});t.after(()=>{if(child.connected)child.kill();});
  let onHeld;const held=new Promise(resolve=>{onHeld=resolve;});const done=new Promise((resolve,reject)=>{let result;child.on('message',v=>{if(v.held)onHeld();if(v.result)result=v.result;});child.once('error',reject);child.once('exit',code=>code===0?resolve(result):reject(Error('child exit '+code)));});
  child.send({pause,release:path.join(f.base,'release-observer'),dir:f.dir,captures:f.captures.directory,capture:f.capture.captureVersion,command:c});return {held,done};
 };
 const first=launch(true);await first.held;const second=launch(false);try{assert.equal((await second.done).code,'unavailable');}finally{fs.writeFileSync(path.join(f.base,'release-observer'),'release');}const committed=await first.done;assert.equal(committed.kind,'committed');
 const before={...f.count};assert.deepEqual(openHumanAuthorityStore(f.dir,f.context,f.deps).verifyAndCommit(c),committed);assert.deepEqual(f.count,before);assert.equal(f.record().commands.length,1);assert.equal(f.record().authority.journal.length,1);assert.equal(f.record().authority.state.revision,1);assert.equal(f.record().current.sessionMismatchCount,0);
});

linux('post-rename, release-directory and historical-record sync faults retain unknown outcomes',t=>{
 for(const mode of ['post-rename-directory','release-directory','historical-record']){
  const f=fixture(t),c=f.command('approve');
  if(mode==='historical-record')assert.equal(f.store.verifyAndCommit(c).kind,'committed');
  const directory=fs.statSync(f.dir),record=fs.statSync(path.join(f.dir,'human-authority.json'));
  let renamed=false,tripped=false;
  const faulty=openHumanAuthorityStore(f.dir,f.context,{...f.deps,storageOperations:{
   renameSync(from,to){fs.renameSync(from,to);renamed=true;},
   fsyncSync(fd){
    const stat=fs.fstatSync(fd),isDir=stat.dev===directory.dev&&stat.ino===directory.ino;
    const isRecord=stat.dev===record.dev&&stat.ino===record.ino;
    const held=fs.existsSync(path.join(f.dir,'.authority-lock'));
    const target=mode==='post-rename-directory'?renamed&&isDir&&held:mode==='release-directory'?renamed&&isDir&&!held:isRecord;
    if(target&&!tripped){tripped=true;throw Error('targeted durability barrier');}
    fs.fsyncSync(fd);
   }
  }});
  assert.equal(faulty.verifyAndCommit(c).code,'unavailable');assert.equal(tripped,true,'targeted barrier was reached');
  const retained=f.record();assert.equal(retained.commands.length,1);assert.equal(retained.authority.journal.length,1);
  assert.equal(retained.current.sessionMismatchCount,0);assert.equal(fs.existsSync(path.join(f.dir,'.authority-lock')),false);
  const before={...f.count},result=openHumanAuthorityStore(f.dir,f.context,f.deps).verifyAndCommit(c);
  assert.deepEqual(result,retained.commands[0].result);assert.deepEqual(f.count,before);
  assert.equal(f.record().commands.length,1);assert.equal(f.record().authority.journal.length,1);
 }
});

linux('sampled key bytes are snapshotted before the epoch identity callback',t=>{
 const f=fixture(t),sample=Buffer.alloc(32,7),dir=path.join(f.base,'snapshot-key');
 const handle=createHumanAuthorityStore(dir,f.enrollment,{...f.deps,keyBytes:()=>sample,epochId(){sample.fill(9);return 'snapshot-epoch';}});
 assert.equal(handle.state().phase,'skeleton');
 const record=JSON.parse(fs.readFileSync(path.join(dir,'human-authority.json'),'utf8'));
 assert.equal(record.initial.epoch.keyHex,'07'.repeat(32));assert.equal(sample[0],9);
});

linux('human-authority.json remains nonce-free on disk and rejects embedded enrollmentNonce tampering',t=>{
 const f=fixture(t),file=path.join(f.dir,'human-authority.json'),nonce='f'.repeat(64);
 const id=humanRecordInstanceId(f.record());
 assert.equal(f.store.verifyAndCommit(f.command('approve')).kind,'committed');
 const clean=f.record();
 assert.equal(Object.hasOwn(clean.initial.authority,'enrollmentNonce'),false);
 assert.equal(Object.hasOwn(clean.authority,'enrollmentNonce'),false);
 assert.equal(humanRecordInstanceId(clean),id);
 assert.equal(humanRecordInstanceId(JSON.parse(fs.readFileSync(file,'utf8'))),id);
 const afterCmd=f.command('after','reshape');
 for(const mutate of [
  v=>{v.initial.authority.enrollmentNonce=nonce;},
  v=>{v.authority.enrollmentNonce=nonce;},
  v=>{v.initial.authority.enrollmentNonce=nonce;v.authority.enrollmentNonce=nonce;},
 ]){
  const tampered=JSON.parse(JSON.stringify(clean));mutate(tampered);
  const raw=JSON.stringify(tampered)+'\n';
  fs.writeFileSync(file,raw,{mode:0o600});
  assert.throws(()=>openHumanAuthorityStore(f.dir,f.context,f.deps));
  assert.equal(f.store.verifyAndCommit(afterCmd).code,'unavailable');
  assert.equal(f.store.recapture({requestId:'recap'}).code,'unavailable');
  assert.equal(f.store.endSession({requestId:'end'}).code,'unavailable');
  assert.equal(fs.readFileSync(file,'utf8'),raw);
 }
});

function approvalReader(f){
 const record=f.record(),binding=authorityBinding(record.authority.state),pin=humanRecordInstanceId(record);
 return {binding,pin,read:(expected=binding,deps={captureStore:f.captures},context=f.context,id=pin)=>
  readPinnedApproval(f.dir,context,deps,id,expected)};
}
linux('pinned approval reads replay a frozen code without changing authority or invoking effects',t=>{
 const f=fixture(t),reader=approvalReader(f),file=path.join(f.dir,'human-authority.json');
 const bytes=fs.readFileSync(file),counts={...f.count},names=fs.readdirSync(f.dir);
 const expected={code:f.command('unused').code,revision:0,reviewVersion:f.capture.shapeVersion,captureVersion:f.capture.captureVersion};
 for(let i=0;i<2;i++){
  const result=reader.read();assert.deepEqual(result,expected);assert.ok(Object.isFrozen(result));
 }
 assert.deepEqual(fs.readFileSync(file),bytes);assert.deepEqual(fs.readdirSync(f.dir),names);assert.deepEqual(f.count,counts);
 assert.equal(f.record().commands.length,0);assert.equal(f.record().authority.journal.length,0);
});
linux('pinned approval requires exact binding data, context and enrollment identity',t=>{
 const f=fixture(t),r=approvalReader(f);let invoked=false;
 for(const key of Object.keys(r.binding)){
  const value=r.binding[key],wrong=typeof value==='number'?value+1:value===null?'a'.repeat(64):value+'x';
  assert.equal(r.read({...r.binding,[key]:wrong}),null,key);
 }
 const missing={...r.binding};delete missing.phase;
 const accessor=Object.defineProperty({...r.binding},'phase',{enumerable:true,get(){invoked=true;return 'skeleton';}});
 for(const binding of [null,[],missing,{...r.binding,extra:1},{...r.binding,[Symbol('extra')]:1},accessor,new Proxy(r.binding,{})])assert.equal(r.read(binding),null);
 assert.equal(invoked,false);
 assert.equal(r.read(r.binding,undefined,{...f.context,sessionId:'other'}),null);
 assert.equal(r.read(r.binding,undefined,f.context,'f'.repeat(64)),null);
 assert.equal(r.read(r.binding,undefined,f.context,'invalid'),null);
 assert.ok(r.read());
});
linux('pinned approval refuses stale recapture, fill phase and revoked admissions',t=>{
 const f=fixture(t),old=approvalReader(f);
 fs.writeFileSync(path.join(f.base,'work','file'),'// SKEL[1] body\nreturn 2;\n// /SKEL[1]\n');
 assert.equal(f.store.recapture({requestId:'changed'}).changed,true);
 assert.equal(old.read(),null);
 const current=approvalReader(f);assert.ok(current.read());
 const command={requestId:'approve',action:'approve',code:current.read().code};
 assert.equal(f.store.verifyAndCommit(command).kind,'committed');
 assert.equal(current.read(),null);assert.equal(approvalReader(f).read(),null);
 assert.equal(f.store.verifyAndCommit(command).kind,'committed');assert.equal(approvalReader(f).read(),null);
 const revoked=fixture(t);assert.equal(revoked.store.endSession({requestId:'end'}).kind,'admissions-revoked');
 assert.equal(approvalReader(revoked).read(),null);
});
linux('unchanged recapture preserves the approval and does not reset attempts',t=>{
 const f=fixture(t),reader=approvalReader(f),entry=reader.read();
 const wrong=entry.code==='0000-0000'?'1111-1111':'0000-0000';
 assert.equal(f.store.verifyAndCommit({requestId:'miss',action:'approve',code:wrong}).attemptsLeft,1);
 const before=f.record().current;
 assert.equal(f.store.recapture({requestId:'same'}).changed,false);
 assert.deepEqual(reader.read(),entry);
 assert.deepEqual(f.record().current,before);
});
for(const cap of ['roundMismatchCap','sessionMismatchCap','commandCap','authorityCap']){
 linux('pinned approval refuses exhausted '+cap,t=>{
  const f=fixture(t,{[cap]:1});
  if(cap.endsWith('MismatchCap')){
   const good=f.command('bad'),code=good.code==='0000-0000'?'1111-1111':'0000-0000';
   assert.equal(f.store.verifyAndCommit({...good,code}).kind,'mismatch');
  }else assert.equal(f.store.recapture({requestId:'same'}).kind,'recaptured');
  const file=path.join(f.dir,'human-authority.json'),bytes=fs.readFileSync(file),counts={...f.count};
  assert.equal(approvalReader(f).read(),null);
  assert.deepEqual(fs.readFileSync(file),bytes);assert.deepEqual(f.count,counts);
 });
}
linux('pinned approval refuses capture, lock, sync and release failures without mutation',t=>{
 for(const failure of ['capture','wrong-capture','lock','sync','release']){
  const f=fixture(t),file=path.join(f.dir,'human-authority.json'),lock=path.join(f.dir,'.authority-lock');
  const bytes=fs.readFileSync(file),counts={...f.count};let reached=false;
  const deps={captureStore:f.captures};
  if(failure==='capture'||failure==='wrong-capture')deps.captureStore={get(){reached=true;if(failure==='capture')throw Error('missing capture');return {...f.capture,captureVersion:'f'.repeat(64)};}};
  if(failure==='lock'){fs.mkdirSync(lock,{mode:0o700});reached=true;}
  const sync=fs.fsyncSync;
  const fault=(failure==='sync'||failure==='release') && t.mock.method(fs,'fsyncSync',fd=>{
   const target=fs.readlinkSync('/proc/self/fd/'+fd);
   if((failure==='sync'&&target===file)||(failure==='release'&&target===f.dir&&!fs.existsSync(lock))){reached=true;throw Error('durability failure');}
   sync(fd);
  });
  try{assert.equal(approvalReader(f).read(undefined,deps),null,failure);}
  finally{if(fault)fault.mock.restore();}
  assert.equal(reached,true,failure);
  assert.deepEqual(fs.readFileSync(file),bytes);assert.deepEqual(f.count,counts);
  assert.equal(fs.existsSync(lock),failure==='lock');
 }
});
