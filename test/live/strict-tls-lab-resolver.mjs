// Opt-in TLS lab only. Real OS files lookup; no DNS server or wire DNS.
import fs from 'node:fs';
import {lookup} from 'node:dns/promises';
import assert from 'node:assert/strict';
const HOST='api.anthropic.com';
const SNAPSHOTS=Object.freeze({provider:'8.8.8.8 api.anthropic.com\n',local:'127.0.0.1 api.anthropic.com\n'});
const COUNT_KEYS=['connectCalls','transportConnections','serverConnections','secureConnections','transportRequests','serverRequests'];

export function filesResolverLayoutMatches({mountInfo,nsswitch,resolv}) {
  if(typeof mountInfo!=='string' || nsswitch!=='hosts: files\n' || resolv!=='')return false;
  const mounts=mountInfo.split('\n').filter(row=>row.split(' ')[4]==='/etc');
  if(mounts.length!==1)return false;
  const fields=mounts[0].split(' '),separator=fields.indexOf('-',6);
  return separator>=6 && fields[separator+1]==='tmpfs' && fields[5].split(',').includes('rw');
}

export function createNamespaceFilesResolver({hostNetworkNamespace,hostMountNamespace}) {
  if(process.platform!=='linux' || !/^net:\[\d+\]$/.test(hostNetworkNamespace??'') || !/^mnt:\[\d+\]$/.test(hostMountNamespace??'')
    || fs.readlinkSync('/proc/self/ns/net')===hostNetworkNamespace || fs.readlinkSync('/proc/self/ns/mnt')===hostMountNamespace)
    throw Error('LAB_RESOLVER_NAMESPACE');
  if(!filesResolverLayoutMatches({mountInfo:fs.readFileSync('/proc/self/mountinfo','utf8'),
    nsswitch:fs.readFileSync('/etc/nsswitch.conf','utf8'),resolv:fs.readFileSync('/etc/resolv.conf','utf8')}))throw Error('LAB_FILES_RESOLVER');
  const evidence={lookups:0,names:[],answers:[]};
  return {evidence,
    select(snapshot) {
      if(!Object.hasOwn(SNAPSHOTS,snapshot))throw Error('LAB_RESOLVER_SNAPSHOT');
      const content=fs.readFileSync(`/fixtures/resolver-${snapshot}.hosts`,'utf8');
      if(content!==SNAPSHOTS[snapshot])throw Error('LAB_RESOLVER_SNAPSHOT');
      // /etc is a private namespace tmpfs, never the host's resolver files.
      fs.writeFileSync('/etc/hosts',content,{mode:0o600});
    },
    async resolve(host,{signal}) {
      if(host!==HOST || signal.aborted)throw Error('LAB_RESOLVER_HOST');
      evidence.lookups++;evidence.names.push(host);
      const answers=(await lookup(host,{all:true,family:4,verbatim:true})).map(entry=>entry.address);
      if(signal.aborted)throw Error('LAB_RESOLVER_ABORTED');
      evidence.answers.push([...answers]);
      return answers;
    },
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
