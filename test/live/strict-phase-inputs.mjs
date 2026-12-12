// Explicit, local, read-only selection of phase evidence. No discovery or capture.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {reportTrial} from './strict-phase-report.mjs';
import {reportPairedTrials} from './strict-phase-paired-report.mjs';
const LIMIT=64*1024,SELECTION_LIMIT=1024*1024,MAX_TRIALS=2000;
const excluded=()=>({strictState:'unverified',status:'invalid-input'});
const invalid=()=>{throw Error('invalid-input');};
function exact(value,names) {
  if(!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==names.length
    || names.some(name=>!Object.hasOwn(value,name)))invalid();
}
const paths=()=>process.platform==='win32'?path.win32:path.posix;
const sharePrefix=value=>value.length>1 && ['/', '\\'].includes(value[0]) && ['/', '\\'].includes(value[1]);
function localForm(value) {
  if(sharePrefix(value))invalid();
  if(process.platform==='win32' && (!/^[A-Za-z]:\\/.test(value) || path.win32.normalize(value)!==value))invalid();
}
function filePath(value,directory) {
  if(typeof value!=='string' || !value || value.length>4096 || value.includes('\0') || sharePrefix(value))invalid();
  const resolved=paths().resolve(directory,value);
  localForm(resolved);
  return resolved;
}
// A Windows junction can otherwise make realpath itself visit a share. Walk
// local components with lstat first, refusing all links/reparse junctions.
function windowsLocal(file) {
  localForm(file);
  const root=path.win32.parse(file).root;
  let current=root;
  for(const part of ['',...file.slice(root.length).split('\\').filter(Boolean)]) {
    if(part)current=path.win32.join(current,part);
    let entry;
    try{entry=fs.lstatSync(current);}catch{return false;}
    if(entry.isSymbolicLink())invalid();
  }
  return true;
}
function claimPath(file,seen) {
  if(!seen)return;
  const key=process.platform==='win32'?file.toLowerCase():file;
  if(seen.paths.has(key))invalid();
  seen.paths.add(key);
}

// A bounded regular-file read. Even a file swapped to a FIFO cannot block the
// open; fstat refuses it before read. File descriptors close on every path.
function readSelected(file,limit,seen) {
  if(process.platform==='win32' && !windowsLocal(file)){claimPath(file,seen);return {ok:false};}
  let canonical=file;
  try{canonical=fs.realpathSync(file);}catch{
    try{canonical=paths().join(fs.realpathSync(paths().dirname(file)),paths().basename(file));}catch{}
  }
  localForm(canonical);
  if(process.platform==='win32' && !windowsLocal(canonical)){claimPath(canonical,seen);return {ok:false};}
  claimPath(canonical,seen);
  let before;
  try{before=fs.statSync(canonical,{bigint:true});}catch{return {ok:false};}
  if(seen) {
    const key=`${before.dev}:${before.ino}`;
    if(seen.files.has(key))invalid();
    seen.files.add(key);
  }
  if(!before.isFile() || before.size>BigInt(limit))return {ok:false};
  let fd;
  try {
    fd=fs.openSync(canonical,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW|fs.constants.O_NOCTTY);
    const opened=fs.fstatSync(fd,{bigint:true});
    if(!opened.isFile() || opened.dev!==before.dev || opened.ino!==before.ino || opened.size>BigInt(limit))return {ok:false};
    const bytes=Buffer.alloc(limit+1);
    let size=0;
    while(size<bytes.length) {
      const n=fs.readSync(fd,bytes,size,bytes.length-size,null);
      if(!n)break;
      size+=n;
    }
    const after=fs.fstatSync(fd,{bigint:true});
    if(size>limit || after.size!==opened.size || after.mtimeNs!==opened.mtimeNs || after.ctimeNs!==opened.ctimeNs)return {ok:false};
    return {ok:true,text:new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size))};
  } catch{return {ok:false};}
  finally{if(fd!==undefined)fs.closeSync(fd);}
}

export function reportPhaseInputs(selection,{directory=process.cwd()}={}) {
  exact(selection,['schemaVersion','sha','scope','dataset','environment','trials']);
  if(!Array.isArray(selection.trials) || selection.trials.length===0 || selection.trials.length>MAX_TRIALS)invalid();
  const {sha,scope,dataset,environment}=selection;
  const trials=selection.trials.map(entry=>{
    exact(entry,['trialId','condition','markers','result']);
    return {trialId:entry.trialId,condition:entry.condition,sha,scope,dataset,environment,report:excluded()};
  });
  // Delegate all metadata, scope, identity and condition validation to the
  // existing aggregator before reading any selected evidence.
  reportPairedTrials({schemaVersion:selection.schemaVersion,trials});
  const seen={paths:new Set(),files:new Set()};
  for(const [index,entry] of selection.trials.entries()) {
    const markers=readSelected(filePath(entry.markers,directory),LIMIT,seen);
    const final=readSelected(filePath(entry.result,directory),LIMIT,seen);
    let result;
    if(!final.ok)continue;
    try{result=JSON.parse(final.text);}catch{continue;}
    if(result?.scope!==scope) {
      trials[index].report={strictState:'unverified',status:'invalid-result'};
      continue;
    }
    // Unsuccessful final outcomes remain visible even when their marker file
    // was never created or cannot be read. No failure supplies healthy timings.
    if(markers.ok || result.ok===false)trials[index].report=reportTrial(markers.ok?markers.text:'',result);
  }
  return reportPairedTrials({schemaVersion:selection.schemaVersion,trials});
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    if(process.argv.length!==3)invalid();
    const file=filePath(process.argv[2],process.cwd());
    const input=readSelected(file,SELECTION_LIMIT);
    if(!input.ok)invalid();
    console.log(JSON.stringify(reportPhaseInputs(JSON.parse(input.text),{directory:path.dirname(file)})));
  } catch {
    console.log(JSON.stringify(excluded()));
    process.exitCode=2;
  }
}
