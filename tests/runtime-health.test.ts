import { it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireExecutor, executorHealth, heartbeat, signalExecutor } from '../src/runtime/health.js';

it('serializes ownership and rejects expired heartbeats',()=>{
  const root=mkdtempSync(join(tmpdir(),'executor-'));
  const release='unit';
  let close=acquireExecutor(root);
  try {
    expect(close).toBeTypeOf('function');
    expect(acquireExecutor(root)).toBeUndefined();
    expect(executorHealth(root).state).toBe('offline');
    for(const state of ['online','degraded','draining'] as const){
      heartbeat(root,state,release);
      expect(executorHealth(root)).toEqual({state,release});
    }
    const file=join(root,'executor-health.json');
    writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file,'utf8')),at:Date.now()-16000}));
    expect(executorHealth(root).state).toBe('offline');
    close?.();close=acquireExecutor(root);
    expect(close).toBeTypeOf('function');
    const project='prj_'+'b'.repeat(32);
    signalExecutor(root,'../bad'); signalExecutor(root,project); signalExecutor(root,project);
    expect(readdirSync(root).filter(n=>n.startsWith('executor-wake-'))).toEqual(['executor-wake-'+project]);
  } finally { close?.();rmSync(root,{recursive:true,force:true}); }
});
