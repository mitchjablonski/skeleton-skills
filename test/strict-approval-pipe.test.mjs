import { storeTest, storeRoot } from './ext4-store-root.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeOpeningApproval } from '../lib/strict-authority-child.mjs';
import { captureStrictManifest } from '../lib/strict-capture.mjs';
import { createCaptureStore, openCaptureStore } from '../lib/strict-capture-store.mjs';
import { preparePinnedHumanAuthorityStore, openPinnedHumanAuthorityStore } from '../lib/strict-human-authority-store.mjs';
import { enumerateStrictManifest } from '../lib/strict-enumeration.mjs';
import { enrollFirstSkeleton } from '../lib/strict-launcher-first-enrollment.mjs';
import { openLauncherEnrollment } from '../lib/strict-launcher-enrollment.mjs';
import { reopenSelectedHistory } from '../lib/strict-protected-history.mjs';
import { mockOperatorMetadata } from './fixtures/strict-operator-metadata.mjs';
import { authorityBinding } from '../lib/strict-authority-binding.mjs';
import { HUMAN_AUTHORITY_POLICY } from '../lib/strict-human-authority.mjs';
import { deriveHumanCode } from '../lib/strict-human-command.mjs';
import { args as listenerArgs } from './fixtures/launcher-listener-harness.mjs';
import { pinnedNode } from './fixtures/pinned-node.mjs';
import { openApprovalOffer } from '../lib/strict-approval-offer.mjs';
const test = (name, fn) => storeTest(name, { skip: process.platform !== 'linux' }, fn);
function fixture(t) {
 const root=fs.mkdtempSync(path.join(storeRoot(),'approval-pipe-'));fs.chmodSync(root,0o700);
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const work=path.join(root,'work');fs.mkdirSync(work,{mode:0o700});fs.writeFileSync(path.join(work,'file'),'// SKEL[1] body\nreturn 1;\n// /SKEL[1]\n');
 const fd=fs.openSync(work,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
 let capture;try{capture=captureStrictManifest(fd,[{path:'file',mode:'fenced'}]);}finally{fs.closeSync(fd);}
 const captures=createCaptureStore(path.join(root,'captures'));captures.put(capture);
 const state={protocolVersion:2,projectId:'p',sessionId:'s',reviewRoundId:'r',phase:'skeleton',revision:0,
  reviewVersion:capture.shapeVersion,captureVersion:capture.captureVersion,approvedVersion:null,approvedCaptureVersion:null};
 const authorityDirectory=path.join(root,'authority');
 const prepared=preparePinnedHumanAuthorityStore(authorityDirectory,{state,policy:{policyVersion:HUMAN_AUTHORITY_POLICY,
  roundMismatchCap:2,sessionMismatchCap:4,commandCap:20,authorityCap:10}},
  {captureStore:captures,observeUnderLock:()=>capture,keyBytes:()=>Buffer.alloc(32,7),epochId:()=> 'epoch'});
 const store=prepared.install();
 return {root,store,file:path.join(authorityDirectory,'human-authority.json'),enrollment:{binding:authorityBinding(state),
  authorityInstanceId:prepared.authorityInstanceId,authorityDirectory,captureDirectory:captures.directory,
  expectedContext:{projectId:'p',sessionId:'s'}},code:deriveHumanCode(state,'approve',Buffer.alloc(32,7))};
}
const worker=`import fs from 'node:fs';
import {writeOpeningApproval} from ${JSON.stringify(new URL('../lib/strict-authority-child.mjs',import.meta.url).href)};
const v=JSON.parse(fs.readFileSync(0,'utf8'));
if(v.syncFailure)fs.fsyncSync=()=>{throw Error('sync failure');};
process.stdout.write(JSON.stringify(writeOpeningApproval(v.fd,v.enrollment,v.uncertain)));`;
function pipe(enrollment,options={}) {
 const python=`import os,subprocess,json,sys
v=json.loads(sys.stdin.read());r,w=os.pipe();os.set_blocking(w,False)
v['fd']=r if v.pop('readOnly',False) else w
if v.pop('blocking',False):os.set_blocking(w,True)
filled=0
if v.pop('full',False):
    try:
        while True: filled+=os.write(w,b'x'*4096)
    except BlockingIOError: pass
if v.pop('closed',False):os.close(r);r=None
p=subprocess.run([v.pop('node'),'--input-type=module','-e',v.pop('worker')],input=json.dumps(v),pass_fds=(v['fd'],),capture_output=True,text=True,timeout=10)
os.close(w)
data=''
if r is not None:
    with os.fdopen(r,'rb') as pipe:
        assert pipe.read(filled)==b'x'*filled
        data=pipe.read(8192).decode()
print(json.dumps({'exit':p.returncode,'result':p.stdout,'data':data,'stderr':p.stderr}))`;
 const child=spawnSync('/usr/bin/python3',['-I','-S','-c',python],{input:JSON.stringify({node:process.execPath,worker,enrollment,uncertain:false,...options}),encoding:'utf8',timeout:15000});
 assert.equal(child.status,0,child.stderr);const result=JSON.parse(child.stdout);
 assert.equal(result.exit,0,result.stderr);return {sent:JSON.parse(result.result),data:result.data};
}
test('opening approval sends exactly one canonical bounded offer over a nonblocking anonymous pipe',t=>{
 const f=fixture(t),before=fs.readFileSync(f.file),result=pipe(f.enrollment);
 const offer={schema:'strict-approval-offer/v1',binding:f.enrollment.binding,code:f.code};
 assert.deepEqual(result,{sent:true,data:JSON.stringify(offer)+'\n'});
 assert.ok(Buffer.byteLength(result.data)<=4096);assert.equal(result.data.split('\n').length,2);
 assert.deepEqual(fs.readFileSync(f.file),before);
 const {binding}=f.enrollment;
 const {revision,...rest}=binding;
 const handoff=openApprovalOffer(Buffer.from(result.data),binding);
 const page={...rest,phase:'scaffold',pendingNotes:true};
 assert.equal(handoff.read(binding,page,false),null);
 const {approve}=handoff.read(binding,{...page,pendingNotes:false},false);
 assert.equal(approve.revision,revision);
 assert.equal(f.store.verifyAndCommit({action:'approve',requestId:'approval',code:approve.code}).kind,'committed');
 assert.deepEqual(pipe(f.enrollment),{sent:false,data:''});
});
test('opening approval withholds stale, unknown and failed durability results',t=>{
 const f=fixture(t),before=fs.readFileSync(f.file);
 for(const uncertain of [true,null,0,'false',{},undefined])assert.deepEqual(pipe(f.enrollment,{uncertain}),{sent:false,data:''});
 assert.deepEqual(pipe({...f.enrollment,binding:{...f.enrollment.binding,revision:1}}),{sent:false,data:''});
 assert.deepEqual(pipe({...f.enrollment,authorityInstanceId:'f'.repeat(64)}),{sent:false,data:''});
 assert.deepEqual(pipe(f.enrollment,{syncFailure:true}),{sent:false,data:''});
 for(const options of [{readOnly:true},{blocking:true},{full:true},{closed:true}])
  assert.deepEqual(pipe(f.enrollment,options),{sent:false,data:''});
 assert.deepEqual(fs.readFileSync(f.file),before);
});
test('opening approval never writes to a regular file or invalid descriptor',t=>{
 const f=fixture(t),file=path.join(f.root,'output');fs.writeFileSync(file,'sentinel');
 const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_NONBLOCK);
 try{assert.equal(writeOpeningApproval(fd,f.enrollment,false),false);}finally{fs.closeSync(fd);}
 assert.equal(fs.readFileSync(file,'utf8'),'sentinel');
 assert.equal(writeOpeningApproval(-1,f.enrollment,false),false);
});

// Python passes the unread anonymous pipe directly to the real listener.
function approveThroughListener(f) {
 const chosen={node:pinnedNode(),captures:f.enrollment.captureDirectory,state:f.enrollment.binding,second:{}};
 const code=String.raw`
r,w=os.pipe()
os.set_blocking(w,False)
v={"fd":w,"enrollment":json.loads(${JSON.stringify(JSON.stringify(f.enrollment))}),"uncertain":False}
writer=subprocess.run([${JSON.stringify(process.execPath)},"--input-type=module","-e",${JSON.stringify(worker)}],
    input=json.dumps(v),pass_fds=(w,),capture_output=True,text=True,timeout=10)
os.close(w)
assert writer.returncode == 0 and writer.stdout == "true" and writer.stderr == ""
approval={"pipe":os.fdopen(r,"rb",buffering=0),"state":chosen["state"],"pendingNotes":False,"uncertain":False}
result=None
def browser(c):
    global result
    listener=c.published("listener")
    assert approval["pipe"].closed
    status,bound=bind(listener.mint(5))
    assert status == 200
    status,body=view(listener.port,bound["tab"])
    assert status == 200
    assert body["view"]["binding"] == {**page,"pendingNotes":False}
    result=body["codes"].get("approve")
    assert result is not None
    return ok(c)
check(launch(browser,approval=approval),"agent","prerequisite-unavailable")
gone()
with os.fdopen(3,"wb") as reply:
    reply.write(json.dumps(result).encode())
`;
 const child=spawnSync('/usr/bin/python3',listenerArgs(chosen,code),{
   cwd:new URL('../',import.meta.url),encoding:'utf8',env:{},timeout:60000,
   stdio:['ignore','pipe','pipe','pipe'],
 });
 assert.ifError(child.error);
 assert.equal(child.status,0,'offline launcher integration failed');
 assert.ok(!child.stderr && !child.stdout,'offline launcher emitted unexpected diagnostics');
 const offered=JSON.parse(child.output[3]);
 assert.equal(offered.revision,f.enrollment.binding.revision);
 assert.equal(offered.reviewVersion,f.enrollment.binding.reviewVersion);
 assert.equal(offered.captureVersion,f.enrollment.binding.captureVersion);
 assert.equal(f.store.verifyAndCommit({action:'approve',requestId:'listener-approval',code:offered.code}).kind,'committed');
}

test('real authority opening reaches the launcher view and commits at its original store', t => {
 approveThroughListener(fixture(t));
});

// Staged #644 + #645 + #646 check. No live terminal, browser, agent or host policy.
test('a first enrollment reaches the listener, approves once and reopens as the exact fill', t => {
 if (!process.geteuid() || !process.getegid()) return t.skip('requires an ordinary operator');
 const root=fs.mkdtempSync(path.join(storeRoot(),'first-approval-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const dir=name=>{const p=path.join(root,name);fs.mkdirSync(p,{mode:0o700});return p;};
 const project=dir('project'),storeParent=dir('store'),scratch=dir('scratch'),enrollmentIndex=dir('index');
 const plan={project,storeParent,scratch,agentHome:'fresh-tmpfs',writableBinds:[scratch]};
 const operator=mockOperatorMetadata(t.mock,storeParent);
 t.after(operator.check);
 fs.writeFileSync(path.join(project,'plan.js'),'// SKEL[1] step\nreturn 1;\n// /SKEL[1]\n');
 const projectFd=fs.openSync(project,fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
 t.after(()=>fs.closeSync(projectFd));
 const input={plan,projectFd,enrollmentIndex,projectId:'project',sessionId:'session',reviewRoundId:'round',
   policy:{policyVersion:HUMAN_AUTHORITY_POLICY,roundMismatchCap:2,sessionMismatchCap:4,commandCap:20,authorityCap:10}};
 assert.equal(enrollFirstSkeleton(input,text=>/Type (approve [a-f0-9]{12}) to confirm/.exec(text)[1]),'enrolled');
 const index=openLauncherEnrollment(enrollmentIndex,input.projectId);
 const {selection,projectIdentity}=index.read().record;
 const lease=index.take({selection,projectIdentity,storeParent});
 assert.equal(index.check(lease),true);
 const {enrollment}=reopenSelectedHistory(plan,selection);
 const store=openPinnedHumanAuthorityStore(enrollment.authorityDirectory,enrollment.expectedContext,{
   captureStore:openCaptureStore(enrollment.captureDirectory),
   observeUnderLock:()=>captureStrictManifest(projectFd,enumerateStrictManifest(projectFd).manifest),
 },selection.authorityInstanceId);
 approveThroughListener({store,enrollment});
 const {admissions,...next}=store.state();
 assert.equal(admissions,'live');
 assert.deepEqual(next,{phase:'fill',revision:1,reviewVersion:selection.reviewVersion,captureVersion:selection.captureVersion});
 const fill={...selection,...next};
 assert.equal(reopenSelectedHistory(plan,fill).status,'history-checked');
 assert.equal(index.close(lease,fill),true);
 const saved=openLauncherEnrollment(enrollmentIndex,input.projectId).read();
 assert.equal(saved.status,'closed');
 assert.deepEqual(saved.record.selection,fill);
 assert.equal(reopenSelectedHistory(plan,saved.record.selection).status,'history-checked');
 assert.deepEqual(pipe(enrollment),{sent:false,data:''});
});
