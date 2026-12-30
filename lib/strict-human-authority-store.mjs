// Disabled trusted-host adapter: no authentication, antirollback, runtime wiring or activation.
import {types} from 'node:util';
import {randomUUID,randomBytes} from 'node:crypto';
import {humanAuthorityFile,requireLinux} from './strict-authority-file.mjs';
import {humanRecordInstanceId} from './strict-anchor-head.mjs';
import {authorityBinding} from './strict-authority-binding.mjs';
import {bindHumanFinalOutput,canOfferApproval,createHumanAuthorityRecord,prepareHumanAuthorityCommand,planHumanAuthorityCommand} from './strict-human-authority.mjs';
import {deriveHumanCode,humanCommandIdentity,parseHumanCommand} from './strict-human-command.mjs';
import {planAuthorityTransaction} from './strict-authority.mjs';
import {validateStoredCapture} from './strict-capture.mjs';
import {openCaptureStore} from './strict-capture-store.mjs';
import {STRICT_COMPLETION_LIMITS} from './strict-completion-record.mjs';
import {deriveRoundHistoryFromAuthority} from './strict-round-history.mjs';
const unavailable=()=>Object.freeze({kind:'rejected',code:'unavailable'});
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function dependencies(value){
 const store=value?.captureStore;
 if(typeof store?.get!=='function'||typeof store?.put!=='function'||typeof value.observeUnderLock!=='function')throw Error('protected dependencies required');
 const d={get:store.get.bind(store),put:store.put.bind(store),observe:value.observeUnderLock,clock:value.clock??(()=>new Date().toISOString()),roundId:value.roundId??randomUUID,epochId:value.epochId??randomUUID,keyBytes:value.keyBytes??(()=>randomBytes(32))};
 if(Object.values(d).some(v=>typeof v!=='function'))throw Error('invalid protected dependency');
 return Object.freeze(d);
}
function resolve(d,shape,identity){
 const c=validateStoredCapture(d.get(identity));
 if(c.shapeVersion!==shape||c.captureVersion!==identity)throw Error('capture binding mismatch');
 return c;
}
function validatePairs(d,value){
 const seen=new Set();
 const visit=v=>{if(!v||typeof v!=='object')return;
  for(const [shape,identity] of [['reviewVersion','captureVersion'],['approvedVersion','approvedCaptureVersion'],['contentVersion','captureVersion']]){
   if(typeof v[shape]==='string'&&typeof v[identity]==='string'){
    const key=v[shape]+v[identity];if(!seen.has(key)){resolve(d,v[shape],v[identity]);seen.add(key);}
   }
  }
  for(const child of Object.values(v))visit(child);
 };visit(value);
}
function epoch(d,round){
 const bytes=d.keyBytes();
 if(!(Buffer.isBuffer(bytes)||bytes instanceof Uint8Array)||bytes.length!==32)throw Error('invalid protected key');
 const keyHex=Buffer.from(bytes).toString('hex'); // snapshot before any further protected callback
 return {epochId:d.epochId(),reviewRoundId:round,keyHex};
}
function ownData(value,names){
 if(!value||typeof value!=='object'||types.isProxy(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw Error('invalid own data');
 const keys=Reflect.ownKeys(value);if(keys.length!==names.length||keys.some(k=>!names.includes(k)))throw Error('invalid own keys');
 const out={};for(const key of names){const desc=Object.getOwnPropertyDescriptor(value,key);if(!desc?.enumerable||!('value' in desc))throw Error('invalid data descriptor');out[key]=desc.value;}return out;
}
function context(value){
 const c=ownData(value,['projectId','sessionId']);if(typeof c.projectId!=='string'||typeof c.sessionId!=='string')throw Error('invalid expected context');return Object.freeze(c);
}
function read(file,expected){const r=file.read();if(!equal(r.context,expected))throw Error('context mismatch');return r;}
function handle(file,expected,d,instanceId,onCommit){
 function current(){
  const record=read(file,expected);
  if(instanceId!==undefined&&humanRecordInstanceId(record)!==instanceId)throw Error('authority instance mismatch');
  return record;
 }
 if(instanceId!==undefined)current();
 function invoke(operation,args){
  try{
   const c=parseHumanCommand(operation,args);if(!c)return unavailable();
   let plan;
   const release=file.acquireLock();
   try{
    const r=current(),prep=prepareHumanAuthorityCommand(r,c);
    if(prep.kind==='ready-result'){
     // Resolve retained history, never a fresh workspace observation.
     const prior=r.commands.find(e=>e.command.requestId===c.requestId);
     if(prep.replayed&&prior)validatePairs(d,prior);
     file.sync();return prep.result;
    }
    let evidence={kind:'no-core'},preflight;
    if(prep.kind==='needs-core'){
     validatePairs(d,r.authority.state);
     let observation;
     try { observation=d.observe(); }
     catch (error) {
      // Only the pinned skeleton's read-only observation, after replay
      // lookup and before publication. The sync and finally's release
      // must both succeed or the outer catch still returns unavailable.
      if(instanceId===undefined||r.authority.state.phase!=='skeleton'||
         !(operation==='recapture'||c.action==='approve'))throw error;
      file.sync();
      return Object.freeze({kind:'refused',reason:'capture-failed',requestId:c.requestId});
     }
     const capture=validateStoredCapture(observation);
     const published=validateStoredCapture(d.put(capture));
     if(published.shapeVersion!==capture.shapeVersion||published.captureVersion!==capture.captureVersion)throw Error('publication mismatch');
     const facts={contentVersion:published.shapeVersion,captureVersion:published.captureVersion,nextReviewRoundId:prep.intent.action==='reshape'?d.roundId():null,completionVerified:false};
     preflight=planAuthorityTransaction(r.authority,prep.intent,facts);
     if(!preflight.persist||preflight.replayed)throw Error('invalid preflight');
     evidence={kind:'core',intent:prep.intent,facts};
     if(preflight.result.kind==='committed'&&preflight.result.action==='reshape')evidence={...evidence,kind:'reshape',nextEpoch:epoch(d,preflight.record.state.reviewRoundId)};
    }else if(prep.kind!=='needs-no-core')throw Error('invalid preparation');
    plan=planHumanAuthorityCommand(r,c,{at:d.clock(),evidence});
    if(!plan.persist||!plan.record)throw Error('planner disagreement');
    if(preflight&&!equal(plan.record.authority,preflight.record))throw Error('core disagreement');
    validatePairs(d,plan.record.commands.at(-1));
    file.replace(plan.record);
   }finally{release();}
   // This exact commit, after all syncs, before replying. Replays return
   // above. The child owns delivery failures independently of the result.
   if(onCommit)onCommit(plan.record.current.admissions==='live'?authorityBinding(plan.record.authority.state):null);
   return plan.result;
  }catch{return unavailable();}
 }
 return Object.freeze({verifyAndCommit:args=>invoke('verifyAndCommit',args),recapture:args=>invoke('recapture',args),endSession:args=>invoke('endSession',args),state(){
  try{const release=file.acquireLock();try{const r=current(),s=r.authority.state;file.sync();return Object.freeze({phase:s.phase,revision:s.revision,reviewVersion:s.reviewVersion,captureVersion:s.captureVersion,admissions:r.current.admissions});}finally{release();}}catch{return unavailable();}
 }});
}
// Snapshot the same initial state and policy before reserving an enrollment.
// No host entropy, directory creation or authority handle at this step.
export function initialAuthorityInputs(enrollment){
 const enrolled=ownData(enrollment,['state','policy']);
 if(!enrolled.state||typeof enrolled.state!=='object'||types.isProxy(enrolled.state))throw Error('invalid enrollment state');
 // Validate enrollment and bound immutable capture before consuming host entropy.
 const trial=createHumanAuthorityRecord({state:enrolled.state,policy:enrolled.policy,epoch:{epochId:'validation',reviewRoundId:Object.getOwnPropertyDescriptor(enrolled.state??{},'reviewRoundId')?.value,keyHex:'00'.repeat(32)}});
 if(!trial||trial.authority.state.phase!=='skeleton')throw Error('invalid enrollment');
 return Object.freeze({state:trial.authority.initialState,policy:trial.policy});
}
function initialStore(directory,enrollment,protectedDependencies){
 requireLinux();const d=dependencies(protectedDependencies);
 const {state,policy}=initialAuthorityInputs(enrollment);
 validatePairs(d,state);
 const file=humanAuthorityFile(directory,protectedDependencies.storageOperations);
 function initialRecord(){
  const record=createHumanAuthorityRecord({state,policy,epoch:epoch(d,state.reviewRoundId)});
  if(!record)throw Error('invalid enrollment epoch');
  return record;
 }
 return {file,d,initialRecord};
}
function installStore(file,d,makeRecord,instanceId){
 file.createDirectory();
 const release=file.acquireLock();
 let record;
 try{record=makeRecord();file.replace(record);}finally{release();}
 return handle(file,context(record.context),d,instanceId);
}
export function createHumanAuthorityStore(directory,enrollment,protectedDependencies){
 const {file,d,initialRecord}=initialStore(directory,enrollment,protectedDependencies);
 return installStore(file,d,initialRecord);
}

// Trusted host only. Persist the pin independently as "enrolling" before install.
// A failed attempt may have written the record. Never mint a new pin on retry.
export function preparePinnedHumanAuthorityStore(directory,enrollment,protectedDependencies){
 const {file,d,initialRecord}=initialStore(directory,enrollment,protectedDependencies);
 const record=initialRecord(),authorityInstanceId=humanRecordInstanceId(record);
 let attempted=false;
 return Object.freeze({authorityInstanceId,install(){
  if(attempted)throw Error('enrollment already attempted');
  attempted=true;
  validatePairs(d,record.authority.state);
  return installStore(file,d,()=>record,authorityInstanceId);
 }});
}
export function openHumanAuthorityStore(directory,expectedContext,protectedDependencies){
 requireLinux();const expected=context(expectedContext),d=dependencies(protectedDependencies),file=humanAuthorityFile(directory,protectedDependencies.storageOperations);
 read(file,expected);return handle(file,expected,d);
}

// Only the selected launcher path has an independently retained enrollment pin.
// Recheck it on attachment and on every locked read, including replay and state.
export function openPinnedHumanAuthorityStore(directory,expectedContext,protectedDependencies,instanceId,onCommit){
 requireLinux();
 if(typeof instanceId!=='string'||!/^[a-f0-9]{64}$/.test(instanceId))throw Error('authority instance required');
 return handle(humanAuthorityFile(directory),context(expectedContext),dependencies(protectedDependencies),instanceId,onCommit);
}

// Trusted host storage primitive only. A readable record cannot resolve an
// earlier lost reply. The attachment must suppress offers on uncertainty.
// No code enters the command handle, state reports or history reopen result.
export function readPinnedApproval(directory, expectedContext, protectedDependencies, instanceId, expectedBinding) {
  try {
    requireLinux();
    if (typeof instanceId !== 'string' || !/^[a-f0-9]{64}$/.test(instanceId)) return null;
    const expected = context(expectedContext);
    const { captureStore } = protectedDependencies;
    const reader = { get: captureStore.get.bind(captureStore) };
    const file = humanAuthorityFile(directory);
    const release = file.acquireLock();
    try {
      const record = read(file, expected);
      if (humanRecordInstanceId(record) !== instanceId || !canOfferApproval(record)) return null;
      const state = record.authority.state;
      const binding = authorityBinding(state);
      const names = Object.keys(binding);
      const shown = ownData(expectedBinding, names);
      if (!names.every(name => Object.is(shown[name], binding[name]))) return null;
      const { revision, reviewVersion, captureVersion } = state;
      resolve(reader, reviewVersion, captureVersion);
      file.sync();
      const epoch = record.epochs.find(item => item.epochId === record.current.epochId);
      const key = Buffer.from(epoch.keyHex, 'hex');
      try {
        const code = deriveHumanCode(state, 'approve', key);
        return Object.freeze({ code, revision, reviewVersion, captureVersion });
      } finally { key.fill(0); }
    } finally { release(); }
  } catch { return null; }
}

// Trusted recovery capability, separate from the four-method command handle.
// A missing entry never reaches command preparation or an effect callback.
export function openHumanAuthorityHistory(directory,expectedContext,protectedDependencies){
 requireLinux();
 const expected=context(expectedContext);
 const store=protectedDependencies?.captureStore;
 if(typeof store?.get!=='function')throw Error('protected capture reader required');
 const d={get:store.get.bind(store)};
 const file=humanAuthorityFile(directory,protectedDependencies.storageOperations);
 read(file,expected);
 return Object.freeze({
  lookup(operation,args){
   try{
    if(types.isProxy(args))return unavailable();
    const command=parseHumanCommand(operation,args);
    if(!command)return unavailable();
    const identity=humanCommandIdentity(operation,args).toString('hex');
    const release=file.acquireLock();
    try{
     const r=read(file,expected);
     const prior=r.commands.find(entry=>entry.command.requestId===command.requestId);
     if(!prior||prior.identityHex!==identity)return unavailable();
     validatePairs(d,prior);
     file.sync();
     return prior.result;
    }finally{release();}
   }catch{return unavailable();}
  },
 });
}

// Outside-host finalization capability. Never expose this through the human
// command channel. The evidence reader must resolve independently verified
// durable completion and version facts, and must not call back into publication.
export function openHumanFinalOutputAuthority(directory, expectedContext, { captureDirectory, readFinalOutputEvidence, historyLimits } = {}) {
 const expected = context(expectedContext);
 // Optional tighter budget for earlier-round captures (tests); never looser.
 const budget = historyLimits === undefined ? STRICT_COMPLETION_LIMITS : (() => {
  const limits = ownData(historyLimits, ['maxBytes', 'maxLines']);
  for (const name of ['maxBytes', 'maxLines']) {
   if (!Number.isSafeInteger(limits[name]) || limits[name] < 1 || limits[name] > STRICT_COMPLETION_LIMITS[name]) throw Error('invalid history limits');
  }
  return Object.freeze(limits);
 })();
 const captures = openCaptureStore(captureDirectory);
 const authority = humanAuthorityFile(directory);

 function check(value, record) {
  try {
   const release = authority.acquireLock();
   try {
    const snapshot = read(authority, expected);
    // Revocation freezes the decision binding. It supplies no physical stop proof.
    if (!snapshot.finalOutput && !record) return null;
    const finalized = bindHumanFinalOutput(snapshot, value);
    if (!finalized) return null;
    const intent = finalized.finalOutput;
    resolve(captures, intent.approvedVersion, intent.approvedCaptureVersion);
    const finalCapture = resolve(captures, intent.approvedVersion, intent.finalCaptureVersion);
    if (snapshot.finalOutput) {
     authority.sync();
     return finalCapture;
    }
    if (typeof readFinalOutputEvidence !== 'function') return null;
    // First issuance only: every earlier round's approved capture must still
    // resolve, oldest first, within the completion record's aggregate byte and
    // line budget. Refuse before opening the next capture once over budget.
    // Retry, begin and recovery never reach here, so they never need old bytes.
    const history = deriveRoundHistoryFromAuthority(snapshot.authority, snapshot.context);
    if (!history) return null; // bind already required it; defence in depth
    let bytes = 0, lines = 0;
    for (const { approved } of history.roundHistory.slice(0, -1)) {
     const earlier = resolve(captures, approved.approvedVersion, approved.approvedCaptureVersion);
     for (const file of earlier.files) { bytes += file.byteLength; lines += file.display.length; }
     if (bytes > budget.maxBytes || lines > budget.maxLines) return null;
    }

    // The evidence names the exact request it was produced for.
    const binding = {
     requestId: intent.requestId, projectId: expected.projectId, sessionId: intent.sessionId, reviewRoundId: intent.reviewRoundId,
     approvedVersion: intent.approvedVersion, approvedCaptureVersion: intent.approvedCaptureVersion,
     finalCaptureVersion: intent.finalCaptureVersion, outputVersion: intent.next.outputVersion,
     coveragePolicyVersion: intent.coveragePolicyVersion, completionEvidenceVersion: intent.completionEvidenceVersion,
    };
    const observed = ownData(readFinalOutputEvidence(intent.requestId), Object.keys(binding));
    if (!equal(observed, binding)) return null;
    authority.replace(finalized);
    return finalCapture;
   } finally { release(); }
  } catch { return null; }
 }

 return Object.freeze({
  matches: intent => check(intent, false) !== null,
  readFinalCapture: intent => check(intent, false),
  record: intent => check(intent, true) !== null,
 });
}
