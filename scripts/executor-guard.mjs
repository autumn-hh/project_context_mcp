import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { localRelease } from './local-release.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
function current(){
  const pointer=JSON.parse(readFileSync(join(root,'.local-runtime/current.json'),'utf8'));
  if(typeof pointer.release!=='string'||!/^[a-zA-Z0-9_-]+$/.test(pointer.release))throw Error('Bad release');
  return pointer;
}
let child,release,draining=false,closing=false,retries=0;
function drain(){
  if(!child||draining)return;
  draining=true;
  if(child.connected)child.send('drain');
}
function launch(){
  if(closing||child)return;
  const next=current();
  if(next.release!==release)retries=0;
  release=next.release;
  draining=false;
  const entry=join(root,'.local-runtime/releases',release,'runtime/executor.js');
  child=fork(entry,[],{cwd:root,windowsHide:true,env:{...process.env,PCM_RELEASE:release}});
  const started=Date.now();
  let ready=false;
  child.on('message',msg=>{
    if(msg==='ready')ready=true;
  });
  child.on('error',err=>console.error('Executor error',err.code));
  child.once('close',async code=>{
    if(closing||code===73)process.exit(0);
    if(draining){child=undefined;launch();return;}
    if(Date.now()-started>60000)retries=0;
    retries++;
    console.error('Executor exited',code,release,'attempt',retries);
    if(!ready&&retries===3&&next.previous&&current().release===release){
      try{await localRelease('rollback',{expected:release});}catch{console.error('Automatic rollback failed');}
    }
    child=undefined;
    setTimeout(launch,Math.min(30000,1000*2**Math.min(retries,5)));
  });
}
const timer=setInterval(()=>{
  if(child&&current().release!==release)drain();
},2000);
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{closing=true;clearInterval(timer);drain();});
launch();
