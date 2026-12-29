import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ensureLocalDaemon } from '../tasks/codex-daemon.js';
import { loadGlobalConfig } from '../config/paths.js';
import { notifySessionExecutor, startSessionExecutor } from '../tasks/session-executor.js';
import { acquireExecutor, heartbeat } from './health.js';

const {storageRoot:root}=await loadGlobalConfig();
const release=process.env.PCM_RELEASE||'dist';
const unlock=acquireExecutor(root);
if(!unlock)process.exit(73);
let draining=false, degraded=false;
let retryDaemonAt=0;
const stop=startSessionExecutor(offline=>{
  degraded=offline;
  if(offline&&!draining&&Date.now()>=retryDaemonAt){
    retryDaemonAt=Date.now()+60000;
    try { ensureLocalDaemon(); } catch { console.error('Codex CLI unavailable'); }
  }
});
function tick(){
  heartbeat(root,draining?'draining':degraded?'degraded':'online',release);
  if(draining)return;
  for(const file of readdirSync(root)){
    if(!/^executor-wake-prj_[a-f0-9]{32}$/.test(file))continue;
    try { unlinkSync(join(root,file)); } catch { continue; }
    notifySessionExecutor(file.slice('executor-wake-'.length));
  }
}
const timer=setInterval(tick,2500);
async function shutdown(){
  if(draining)return;
  draining=true;
  tick();
  await stop();
  clearInterval(timer);
  heartbeat(root,'offline',release);
  unlock?.();
  process.exit(0);
}
process.on('message',msg=>{if(msg==='drain')void shutdown();});
process.once('disconnect',shutdown);
process.once('SIGTERM',shutdown);
process.once('SIGINT',shutdown);
tick();
process.send?.('ready');
