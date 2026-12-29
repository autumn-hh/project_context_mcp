import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// OS releases the write lock on crash. Do not lock the task database during RPC.
export function acquireExecutor(root:string){
  const db=new Database(join(root,'executor-lock.sqlite'),{timeout:0});
  try { db.exec('BEGIN IMMEDIATE'); }
  catch(error){ db.close(); if((error as {code?:string}).code==='SQLITE_BUSY')return; throw error; }
  return ()=>{db.close();};
}

export function heartbeat(root:string, state:'online'|'draining'|'offline'|'degraded', release:string){
  const path=join(root,'executor-health.json');
  const temp=path+'.'+process.pid;
  writeFileSync(temp,JSON.stringify({state,release,pid:process.pid,at:Date.now()}));
  renameSync(temp,path);
}

export function executorHealth(root:string){
  try {
    const {at,pid,state,release}=JSON.parse(readFileSync(join(root,'executor-health.json'),'utf8'));
    if(Number.isSafeInteger(at)&&Number.isSafeInteger(pid)&&pid>0&&at<=Date.now()&&Date.now()-at<15000&&
      ['online','draining','degraded'].includes(state)&&typeof release==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(release)){
      process.kill(pid,0);
      return {state,release};
    }
  } catch { /* no live owner */ }
  return {state:'offline'};
}

export function signalExecutor(root:string,projectId:string){
  if(!/^prj_[a-f0-9]{32}$/.test(projectId))return;
  try { writeFileSync(join(root,'executor-wake-'+projectId),''); } catch { /* cold scan recovers */ }
}
