import test from 'node:test';
import assert from 'node:assert/strict';
import {Duplex} from 'node:stream';
import {createHumanCommandClient,createHumanCommandServer,HUMAN_CHANNEL_CAPS,stateReadFailure} from '../lib/strict-human-channel.mjs';
function pair(){let a,b;a=new Duplex({read(){},write(c,e,cb){b.push(Buffer.from(c));cb();}});b=new Duplex({read(){},write(c,e,cb){a.push(Buffer.from(c));cb();}});return [a,b];}
const state={phase:'skeleton',revision:0,reviewVersion:'a'.repeat(64),captureVersion:'b'.repeat(64),admissions:'live'};
function authority(onCall=()=>{}){return {verifyAndCommit(a){onCall(a);return {kind:'mismatch',requestId:a.requestId,revision:0,reviewVersion:state.reviewVersion,captureVersion:state.captureVersion,attemptsLeft:2};},recapture(a){onCall(a);return {kind:'refused',requestId:a.requestId,reason:'fill-phase'};},endSession(a){onCall(a);return {kind:'admissions-revoked',requestId:a.requestId,at:'2026-11-14T00:00:00.000Z'};},state(){onCall();return state;}};}
function frame(v){const body=Buffer.from(typeof v==='string'?v:JSON.stringify(v)),h=Buffer.alloc(4);h.writeUInt32BE(body.length);return Buffer.concat([h,body]);}
const req=(sequence=1)=>({version:1,sequence,operation:'recapture',args:{requestId:'r1'}});

test('a capture refusal must match both the operation and the request',async()=>{
 const [a,b]=pair(),auth=authority(),client=createHumanCommandClient(a);
 const refusal={kind:'refused',reason:'capture-failed',requestId:'r'};
 auth.verifyAndCommit=auth.recapture=auth.endSession=()=>refusal;
 const server=createHumanCommandServer(b,auth);
 try {
  const unavailable={kind:'rejected',code:'unavailable'};
  assert.deepEqual(await client.endSession({requestId:'r'}),unavailable);
  assert.deepEqual(await client.verifyAndCommit({requestId:'r',action:'reshape',code:'0000-0000'}),unavailable);
  assert.deepEqual(await client.recapture({requestId:'other'}),unavailable);
  assert.deepEqual(await client.recapture({requestId:'r'}),refusal);
  assert.deepEqual(await client.verifyAndCommit({requestId:'r',action:'approve',code:'0000-0000'}),refusal);
 } finally { server.close(); }
});

test('state failures have fixed local reasons without changing replies or replaying calls', async t => {
  const unavailable = {kind:'rejected',code:'unavailable'};
  function check(result, reason) {
    assert.deepEqual(result, unavailable);
    assert.equal(stateReadFailure(result), reason);
    assert.equal(stateReadFailure({...result}), undefined);
  }
  const [a,b] = pair();
  let calls = 0;
  const server = createHumanCommandServer(b, authority(() => {
    if (++calls === 1) throw Error('private');
  }));
  const client = createHumanCommandClient(a);
  check(await client.state(), 'authority-unavailable');
  const healthy = await client.state();
  assert.deepEqual(healthy, state);
  assert.equal(stateReadFailure(healthy), undefined);
  assert.equal(calls, 2);
  server.close();
  a.destroy();

  const [decision,peer] = pair();
  let attempts = 0;
  const refusing = createHumanCommandServer(peer, authority(() => {
    attempts++;
    throw Error('private');
  }));
  const commands = createHumanCommandClient(decision);
  check(await commands.verifyAndCommit({action:'approve',code:'0000-1111',requestId:'r1'}), undefined);
  assert.equal(attempts, 1);
  refusing.close();
  decision.destroy();

  const [c,d] = pair();
  const malformed = createHumanCommandClient(c).state();
  d.write(frame({version:1,sequence:1,result:{...unavailable,reason:'client-timeout'}}));
  check(await malformed, 'channel-closed');
  d.destroy();

  const [e,f] = pair();
  const stalled = createHumanCommandClient(e);
  const schedule = t.mock.method(globalThis, 'setTimeout', () => ({}));
  const pending = stalled.state();
  const [expire, ms] = schedule.mock.calls[0].arguments;
  schedule.mock.restore();
  assert.equal(ms, 1000);
  check(await stalled.state(), undefined);
  expire();
  check(await pending, 'client-timeout');
  check(await stalled.state(), undefined);
  f.destroy();
});
test('four-method client normalizes command and exposes only public results',async()=>{const [a,b]=pair();let got;const s=createHumanCommandServer(b,authority(v=>got=v));const c=createHumanCommandClient(a);assert.deepEqual(Object.keys(c),['verifyAndCommit','recapture','endSession','state']);assert.equal((await c.verifyAndCommit({action:'approve',code:'oooo iiii',requestId:'r1'})).kind,'mismatch');assert.equal(got.code,'0000-1111');assert.deepEqual(await c.state(),state);s.close();});
test('fragmented frames dispatch once',async()=>{const [a,b]=pair();let calls=0;const s=createHumanCommandServer(b,authority(()=>calls++));const f=frame(req());for(const byte of f)a.write(Buffer.from([byte]));await new Promise(r=>setImmediate(r));assert.equal(calls,1);s.close();a.destroy();});
test('malformed frames never dispatch',async()=>{const header=Buffer.alloc(4);header.writeUInt32BE(0xffffffff);const malformed=[header,frame({...req(),extra:1}),frame({...req(),operation:'submit'}),frame({...req(),args:{requestId:'r',intent:{}}}),Buffer.concat([frame(req()),frame(req(2))]),frame('{"version":1} trailing'),Buffer.from([0,0,0,1,255])];for(const bytes of malformed){const [a,b]=pair();let calls=0;createHumanCommandServer(b,authority(()=>calls++));a.write(bytes);await new Promise(r=>setImmediate(r));assert.equal(calls,0);assert.equal(b.destroyed,true);a.destroy();}});
test('duplicate sequence closes without duplicate dispatch',async()=>{const [a,b]=pair();let calls=0;createHumanCommandServer(b,authority(()=>calls++));a.write(frame(req()));await new Promise(r=>setImmediate(r));a.write(frame(req()));await new Promise(r=>setImmediate(r));assert.equal(calls,1);assert.equal(b.destroyed,true);a.destroy();});
test('public schema rejects secret extra fields and getters without reading them',async()=>{for(const result of [{...state,keyHex:'secret'},Object.defineProperty({...state},'phase',{enumerable:true,get(){throw Error('must not read');}})]){const [a,b]=pair();const auth=authority();auth.state=()=>result;const s=createHumanCommandServer(b,auth);assert.deepEqual(await createHumanCommandClient(a).state(),{kind:'rejected',code:'unavailable'});s.close();}});
test('one in flight and transport loss return fixed unavailable',async()=>{const [a,b]=pair();const c=createHumanCommandClient(a);const first=c.state();assert.deepEqual(await c.state(),{kind:'rejected',code:'unavailable'});a.destroy();assert.deepEqual(await first,{kind:'rejected',code:'unavailable'});b.destroy();});
test('partial frame expires with bounded timeout', async (t) => {
  const timer = {};
  const schedule = t.mock.method(globalThis, 'setTimeout', () => timer);
  const cancel = t.mock.method(globalThis, 'clearTimeout', () => {});
  const [a, b] = pair();
  t.after(() => { a.destroy(); b.destroy(); });
  let calls = 0;
  createHumanCommandServer(b, authority(() => calls++));
  a.write(Buffer.from([0, 0]));
  await new Promise(r => setImmediate(r));
  assert.equal(schedule.mock.callCount(), 1);
  const [expire, delay] = schedule.mock.calls[0].arguments;
  assert.equal(delay, HUMAN_CHANNEL_CAPS.timeoutMs);
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal(b.destroyed, false);

  expire();
  assert.equal(b.destroyed, true);
  assert.equal(calls, 0);
  assert.equal(cancel.mock.callCount(), 1);
  assert.deepEqual(cancel.mock.calls[0].arguments, [timer]);
});
test('lost reply after commit: new channel preserves caller request ID',async()=>{const journal=new Map();let commits=0;const auth=authority();auth.endSession=args=>{if(!journal.has(args.requestId)){commits++;journal.set(args.requestId,{kind:'admissions-revoked',requestId:args.requestId,at:'2026-11-14T00:00:00.000Z'});}return journal.get(args.requestId);};const [a,b]=pair();b._write=(chunk,encoding,cb)=>{a.destroy();cb();};createHumanCommandServer(b,auth);assert.equal((await createHumanCommandClient(a).endSession({requestId:'same'})).code,'unavailable');b.destroy();const [c,d]=pair();const s=createHumanCommandServer(d,auth);assert.equal((await createHumanCommandClient(c).endSession({requestId:'same'})).kind,'admissions-revoked');assert.equal(commits,1);s.close();});
test('noncanonical JSON never dispatches duplicate keys or aliases',async()=>{const canonical=JSON.stringify(req());for(const raw of [canonical.replace('"sequence":1','"sequence":1,"sequence":1'),canonical.replace('"operation":"recapture"','"operation":"endSession","operation":"recapture"'),canonical+' ',canonical.replace('"sequence":1','"sequence":1e0'),canonical.replace('"sequence":1','"sequence":1.0')]){const [a,b]=pair();let calls=0;createHumanCommandServer(b,authority(()=>calls++));a.write(frame(raw));await new Promise(r=>setImmediate(r));assert.equal(calls,0);assert.equal(b.destroyed,true);a.destroy();}});
test('newline-suffixed digests and IDs are rejected',async()=>{for(const op of ['state','verifyAndCommit']){const [a,b]=pair();const auth=authority();if(op==='state')auth.state=()=>({...state,reviewVersion:state.reviewVersion+'\n'});else auth.verifyAndCommit=args=>({kind:'mismatch',requestId:args.requestId,revision:0,reviewVersion:state.reviewVersion,captureVersion:state.captureVersion+'\n',attemptsLeft:1});const s=createHumanCommandServer(b,auth),client=createHumanCommandClient(a);const result=op==='state'?await client.state():await client.verifyAndCommit({requestId:'r',action:'approve',code:'0000-0000'});assert.equal(result.code,'unavailable');s.close();}const [a,b]=pair();let calls=0;const s=createHumanCommandServer(b,authority(()=>calls++));assert.equal((await createHumanCommandClient(a).recapture({requestId:'r\n'})).code,'unavailable');assert.equal(calls,0);s.close();});

test('connection call bound refuses new client calls without extra dispatch',async()=>{
 const [a,b]=pair();let calls=0;const s=createHumanCommandServer(b,authority(()=>calls++));const c=createHumanCommandClient(a);
 for(let i=0;i<HUMAN_CHANNEL_CAPS.calls;i++)assert.deepEqual(await c.state(),state);
 assert.deepEqual(await c.state(),{kind:'rejected',code:'unavailable'});assert.equal(calls,HUMAN_CHANNEL_CAPS.calls);s.close();
});

test('wrong response sequence cannot settle a request as success',async()=>{
 const [a,b]=pair();const c=createHumanCommandClient(a);const pending=c.state();
 b.write(frame({version:1,sequence:2,result:state}));assert.deepEqual(await pending,{kind:'rejected',code:'unavailable'});b.destroy();
});
