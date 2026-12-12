// Opt-in TLS lab only. Real OS files lookup; no DNS server or wire DNS.
import fs from 'node:fs';
import {lookup} from 'node:dns/promises';
import assert from 'node:assert/strict';
const HOST='api.anthropic.com';
const SNAPSHOTS=Object.freeze({provider:'8.8.8.8 api.anthropic.com\n',local:'127.0.0.1 api.anthropic.com\n'});
const COUNT_KEYS=['connectCalls','transportConnections','serverConnections','secureConnections','transportRequests','serverRequests'];

export function filesResolverLayoutMatches({mountInfo,nsswitch,resolv}) {
  if(typeof mountInfo!=='string' || nsswitch!=='hosts: files\n' || resolv!=='')return false;
  const rows=mountInfo.split('\n').filter(Boolean).map(row=>row.split(' '));
  for(const directory of ['/etc','/tmp']) {
    const mounts=rows.filter(fields=>fields[4]===directory);
    if(mounts.length!==1)return false;
    const fields=mounts[0],separator=fields.indexOf('-',6);
    if(separator<6 || fields[separator+1]!=='tmpfs' || !fields[5].split(',').includes('rw'))return false;
  }
  const allowed=['/etc/nsswitch.conf','/etc/resolv.conf'];
  const children=rows.filter(fields=>fields[4]?.startsWith('/etc/') || fields[4]?.startsWith('/tmp/'));
  return children.length===2 && allowed.every(file=>children.filter(fields=>fields[4]===file && fields[5].split(',').includes('ro')).length===1);
}

export function createNamespaceFilesResolver({hostNetworkNamespace,hostMountNamespace,resolverRoot}) {
  if(process.platform!=='linux' || !/^net:\[\d+\]$/.test(hostNetworkNamespace??'') || !/^mnt:\[\d+\]$/.test(hostMountNamespace??'')
    || fs.readlinkSync('/proc/self/ns/net')===hostNetworkNamespace || fs.readlinkSync('/proc/self/ns/mnt')===hostMountNamespace)
    throw Error('LAB_RESOLVER_NAMESPACE');
  if(typeof resolverRoot!=='string' || !/^\/tmp\/strict-tls-resolver-[A-Za-z0-9_-]{6,}$/.test(resolverRoot))throw Error('LAB_RESOLVER_ROOT');
  const privateDirectory=entry=>entry.isDirectory() && entry.uid===process.getuid() && (entry.mode&0o777)===0o700;
  const before=fs.lstatSync(resolverRoot);
  if(!privateDirectory(before))throw Error('LAB_RESOLVER_ROOT');
  const directory=fs.openSync(resolverRoot,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  const base=`/proc/self/fd/${directory}`;
  let closed=false,sequence=0;
  const check=()=>{
    if(closed || fs.readlinkSync('/proc/self/ns/net')===hostNetworkNamespace || fs.readlinkSync('/proc/self/ns/mnt')===hostMountNamespace
      || !filesResolverLayoutMatches({mountInfo:fs.readFileSync('/proc/self/mountinfo','utf8'),
        nsswitch:fs.readFileSync('/etc/nsswitch.conf','utf8'),resolv:fs.readFileSync('/etc/resolv.conf','utf8')}))throw Error('LAB_FILES_RESOLVER');
    const current=fs.lstatSync(resolverRoot),opened=fs.fstatSync(directory);
    if(!privateDirectory(current) || current.dev!==before.dev || current.ino!==before.ino
      || opened.dev!==before.dev || opened.ino!==before.ino || fs.readlinkSync(base)!==resolverRoot
      || !fs.lstatSync('/etc/hosts').isSymbolicLink() || fs.readlinkSync('/etc/hosts')!==`${resolverRoot}/hosts`)throw Error('LAB_RESOLVER_ROOT');
  };
  try {
    check();
    if(fs.readdirSync(base).length!==0)throw Error('LAB_RESOLVER_ROOT');
  } catch(error) {fs.closeSync(directory);throw error;}
  const evidence={lookups:0,names:[],answers:[]};
  return {evidence,
    select(snapshot) {
      check();
      if(!Object.hasOwn(SNAPSHOTS,snapshot))throw Error('LAB_RESOLVER_SNAPSHOT');
      const content=fs.readFileSync(`/fixtures/resolver-${snapshot}.hosts`,'utf8');
      if(content!==SNAPSHOTS[snapshot])throw Error('LAB_RESOLVER_SNAPSHOT');
      // Never write /etc/hosts or follow its target. Only new exclusive staging
      // entries in the supervisor's fresh directory, pinned by this descriptor.
      const temporary=`${base}/snapshot-${sequence++}`;
      let owned=false;
      try {
        const fd=fs.openSync(temporary,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
        owned=true;
        try{fs.writeFileSync(fd,content);}finally{fs.closeSync(fd);}
        fs.renameSync(temporary,`${base}/hosts`);
        owned=false; // rename relinquishes this entry; never unlink its old name.
      } finally {
        if(owned)try{fs.unlinkSync(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}
      }
    },
    async resolve(host,{signal}) {
      check();
      if(host!==HOST || signal.aborted)throw Error('LAB_RESOLVER_HOST');
      evidence.lookups++;evidence.names.push(host);
      const answers=(await lookup(host,{all:true,family:4,verbatim:true})).map(entry=>entry.address);
      if(signal.aborted)throw Error('LAB_RESOLVER_ABORTED');
      evidence.answers.push([...answers]);
      return answers;
    },
    close(){if(!closed){closed=true;fs.closeSync(directory);}},
  };
}

// Separately testable orchestration: each request must invoke OS lookup anew.
export async function runFilesResolverTrial({broker,resolver,counts}) {
  const codes=[];
  for(const [snapshot,expected] of [['provider',null],['local','MODEL_DNS_NONPUBLIC_OR_UNSUPPORTED'],['provider',null]]) {
    resolver.select(snapshot);
    const before=counts();
    let code=null,result;
    try{result=await broker.submit({method:'POST',target:'/v1/messages',body:'{}'});}catch(error){code=error.code;}
    assert.equal(code,expected,snapshot);
    codes.push(code);
    if(expected)assert.deepEqual(counts(),before,'refused lookup must cause zero extra connection calls or server traffic');
    else assert.equal(result.body.toString(),'{"lab":true}');
  }
  assert.equal(resolver.evidence.lookups,3);
  assert.deepEqual(resolver.evidence.names,[HOST,HOST,HOST]);
  assert.deepEqual(resolver.evidence.answers,[['8.8.8.8'],['127.0.0.1'],['8.8.8.8']]);
  const final=counts();
  assert.deepEqual(final,Object.fromEntries(COUNT_KEYS.map(key=>[key,2])));
  return {case:'files-reresolution',codes,lookups:3,answers:resolver.evidence.answers,...final,strictState:'unverified'};
}
