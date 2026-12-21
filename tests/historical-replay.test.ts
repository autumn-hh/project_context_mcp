import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProjectContextApp } from '../src/core/app.js';
import { historicalReplay } from '../src/evaluation/historical-replay.js';
import { remember } from '../src/memory/memory-service.js';

it('isolates later commits and memory edits, sharing a snapshot across different task cutoffs',async()=>{
  const base = await mkdtemp(join(tmpdir(),'historical-test-'));
  const root = join(base,'repo');
  const home = join(base,'home');
  vi.stubEnv('PROJECT_CONTEXT_HOME',home);
  vi.stubEnv('PROJECT_CONTEXT_ALLOWED_ROOTS',base);
  const at = (day:number)=>new Date(Date.UTC(2025,0,day)).toISOString();
  const git = (day:number,...args:string[])=>execFileSync('git',args,{cwd:root,windowsHide:true,
    env:{...process.env,GIT_COMMITTER_DATE:at(day),GIT_AUTHOR_DATE:at(day)}});
  try {
    await mkdir(root);
    git(1,'init','-q');
    for (const [day,file] of [[1,'parser.ts'],[5,'future.ts']] as const) {
      await writeFile(join(root,file),'export function parseInvoice() { return 1; }');
      git(day,'add',file);
      git(day,'-c','user.name=Test','-c','user.email=test@example.org','-c','commit.gpgsign=false','commit','-qm','test');
    }
    const app = await ProjectContextApp.create({initializeProjects:false});
    try {
      const {id} = await app.openProject(root);
      const db = app.projects.projectDatabase(id);
      try {
        for (const day of [1,2,3,4]) {
          const changedFiles = day===3 ? ['future.ts'] : ['parser.ts','future.ts'];
          db.prepare("INSERT INTO tasks(id,goal,status,checkpoint_json,created_at,updated_at,completed_at) VALUES(?,?,'completed',?,?,?,?)")
            .run('t'+day,'fix parseInvoice and update invoiceParser',JSON.stringify({changedFiles}),at(day),at(day),at(day));
        }
        for (const day of [2,4]) {
          const m = remember(db,{title:'private'+day,content:'parseInvoice',type:'fact',sourceKind:'test'});
          db.prepare('UPDATE memories SET created_at=?,updated_at=? WHERE id=?').run(at(1),at(day),m.id);
        }
        const result = await historicalReplay(id);
        expect(result).toMatchObject({scanned:4,snapshots:1,cases:2,unindexed:3,memoryTotal:1,memoryCases:1,
          multiGoal:2,excluded:{noBase:1,noIndexedFiles:1},indexedChangedFiles:2});
        for (const arm of Object.values(result.arms)) expect(arm).toMatchObject({hits10:2,overBudget:0,recallAt10:1});
        expect(JSON.stringify(result)).not.toMatch(/parseInvoice|private|parser[.]ts|future[.]ts/);
        expect(process.env.PROJECT_CONTEXT_HOME).toBe(home);
        expect(db.prepare('SELECT count(*) FROM sources').pluck().get()).toBe(0);
        expect(db.prepare('SELECT count(*) FROM memories').pluck().get()).toBe(2);
      } finally { db.close(); }
    } finally { app.close(); }
  } finally {
    vi.unstubAllEnvs();
    await rm(base,{recursive:true,force:true,maxRetries:5});
  }
},30000);
