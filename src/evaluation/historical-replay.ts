import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadGlobalConfig } from '../config/paths.js';
import { compactContext, type Experiment } from '../context/compact-context.js';
import { splitGoals } from '../context/multi-goal.js';
import { ProjectContextApp } from '../core/app.js';
import { listMemories, remember } from '../memory/memory-service.js';
import { authorizeExistingPath } from '../security/path-policy.js';
import { captureEnvironment, restoreEnvironment } from './evaluator.js';
import { baseResolver, exportSnapshot } from './git-snapshot.js';
import { relativePath } from './task-replay.js';

type Row = {goal:string; created_at:string; paths:string|null};
async function readHistory(projectId:string, limit:number) {
  const app = await ProjectContextApp.create({initializeProjects:false});
  try {
    const project = app.projects.get(projectId);
    if (project.archivedAt) throw new Error('Cannot replay an archived project.');
    const root = project.rootPath;
    await authorizeExistingPath(root,(await loadGlobalConfig()).allowedProjectRoots,'PROJECT_ROOT_NOT_AUTHORIZED','Project root');
    const db = app.projects.projectDatabase(projectId,{readonly:true});
    try {
      return db.transaction(() => ({root, memories:listMemories(db,'active',-1,'exclude'),
        rows:db.prepare<[number],Row>(
          "SELECT goal, created_at, CASE WHEN NOT json_valid(checkpoint_json) THEN NULL WHEN json_type(checkpoint_json,'$.changedFiles')='array' " +
          "THEN json_extract(checkpoint_json,'$.changedFiles') END AS paths FROM tasks WHERE status='completed' ORDER BY completed_at DESC,id LIMIT ?"
        ).all(limit)}))();
    } finally { db.close(); }
  } finally { app.close(); }
}

const arms:Experiment[] = ['A','B','C','D'];
function metrics() {
  return {times:[] as number[], checked:0,rejected:0,hits10:0,hits:0,top:0,rr:0,tokens:0,truncated:0,shortened:0,
    overBudget:0,withExcerpt:0,excerptHits:0,rankingChanges:0,warnings:0};
}
function report({times,hits,top,rr,tokens,...counts}:ReturnType<typeof metrics>, changed:number) {
  times.sort((a,b)=>a-b);
  const mean = (value:number)=>times.length ? value/times.length : null;
  return {...counts,top1:mean(top),hitRateAt10:mean(hits),mrrAt10:mean(rr),recallAt10:changed ? counts.hits10/changed : null,
    meanEstimatedResultTokens:mean(tokens),meanMs:mean(times.reduce((a,b)=>a+b,0)),p95Ms:times[Math.ceil(times.length*.95)-1] ?? null};
}

async function compare(app:ProjectContextApp,id:string,goal:string,paths:Set<string>,offset:number,
  scores:Record<Experiment,ReturnType<typeof metrics>>) {
  const ranks = new Map<Experiment,string>();
  let eligible = false;
  for (let i=0;i<arms.length;i++) {
    const arm = arms[(i+offset)%arms.length]!;
    const s = scores[arm];
    const before = performance.now();
    const result = await compactContext(app,[id],goal,undefined,'auto',new Map(),undefined,undefined,undefined,arm,s);
    s.times.push(performance.now()-before);
    if (arm==='C') eligible = !['release','resume'].includes(result.intent) && !!splitGoals(goal).length;
    const files = result.files.map(f=>String(f.path));
    ranks.set(arm,JSON.stringify(files));
    const ten = files.slice(0,10);
    const first = ten.findIndex(p=>paths.has(p));
    if (first>=0) { s.hits++; s.rr+=1/(first+1); if (!first) s.top++; }
    s.hits10+=new Set(ten.filter(p=>paths.has(p))).size;
    s.tokens+=result.budget.usedTokens;
    if (result.budget.usedTokens>result.budget.requestedTokens) s.overBudget++;
    if (result.budget.truncated) s.truncated++;
    if (result.budget.shortened) s.shortened++;
    if (result.warningCount) s.warnings++;
    if (result.files.some(f=>f.excerpt)) s.withExcerpt++;
    if (result.files.some(f=>f.excerpt && paths.has(String(f.path)))) s.excerptHits++;
  }
  for (const arm of arms) if (ranks.get(arm)!==ranks.get('A')) scores[arm].rankingChanges++;
  return eligible;
}

// Standalone CLI only. The temporary configuration is process-wide.
export async function historicalReplay(projectId:string,limit=50) {
  if (!Number.isInteger(limit) || limit<1 || limit>1000) throw new Error('--limit must be an integer between 1 and 1000.');
  const {root,rows,memories} = await readHistory(projectId,limit);
  const resolve = await baseResolver(root);
  const groups = new Map<string,{goal:string;start:number;paths:Set<string>}[]>();
  const excluded = {invalid:0,noBase:0,noIndexedFiles:0};
  for (const row of rows) {
    const paths = (JSON.parse(row.paths ?? '[]') as unknown[]).map(relativePath).filter((p):p is string=>!!p);
    if (!row.goal.trim() || !paths.length) { excluded.invalid++; continue; }
    const sha = resolve(row.created_at);
    if (!sha) { excluded.noBase++; continue; }
    const group = groups.get(sha) ?? [];
    group.push({goal:row.goal,start:Date.parse(row.created_at),paths:new Set(paths)});
    groups.set(sha,group);
  }
  const available = memories.map(m=>({m,at:Math.max(Date.parse(m.createdAt),Date.parse(m.updatedAt))}))
    .filter(x=>Number.isFinite(x.at)).sort((a,b)=>a.at-b.at);
  const scores = {A:metrics(),B:metrics(),C:metrics(),D:metrics()};
  let cases=0, unindexed=0, changed=0, multiGoal=0, memoryCases=0, memoryTotal=0;
  const previous = captureEnvironment();
  const temp = await mkdtemp(join(tmpdir(),'context-replay-'));
  try {
    process.env.PROJECT_CONTEXT_ALLOWED_ROOTS = temp;
    process.env.PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS = temp;
    for (const [sha,group] of groups) {
      const dir = join(temp,sha);
      const dest = join(dir,'repo');
      process.env.PROJECT_CONTEXT_HOME = join(dir,'memory');
      await exportSnapshot(root,sha,dest);
      const app = await ProjectContextApp.create({initializeProjects:false});
      try {
        const {id} = await app.openProject(dest);
        try {
          const status = await app.ensureProjectReady(id);
          if (!status || status.lastError) throw new Error('Snapshot indexing failed');
          const db = app.projects.projectDatabase(id);
          try {
            const indexed = db.prepare('SELECT 1 FROM sources WHERE path=?');
            let cursor=0;
            for (const {goal,start,paths} of group.sort((a,b)=>a.start-b.start)) {
              for (const path of paths) if (!indexed.get(path)) { paths.delete(path); unindexed++; }
              if (!paths.size) { excluded.noIndexedFiles++; continue; }
              while (cursor<available.length && available[cursor]!.at<start) {
                const {m} = available[cursor++]!;
                const copy = remember(db,{type:m.type,title:m.title,content:m.content,...(m.reason ? {reason:m.reason} : {}),
                  confidence:m.confidence,scope:m.scope,sourceKind:'historical'});
                db.prepare('UPDATE memories SET created_at=?,updated_at=? WHERE id=?').run(m.createdAt,m.updatedAt,copy.id);
              }
              if (cursor) memoryCases++;
              memoryTotal+=cursor;
              changed+=paths.size;
              if (await compare(app,id,goal,paths,cases,scores)) multiGoal++;
              cases++;
            }
          } finally { db.close(); }
        } finally { app.watchStop(id); }
      } finally { app.close(); }
      await rm(dir,{recursive:true,force:true,maxRetries:5});
    }
  } finally {
    restoreEnvironment(previous);
    await rm(temp,{recursive:true,force:true,maxRetries:5});
  }
  return {mode:'historical-first-parent-estimate',approximate:true,scanned:rows.length,snapshots:groups.size,cases,excluded,
    unindexed,indexedChangedFiles:changed,multiGoal,memoryCases,memoryTotal,
    arms:Object.fromEntries(arms.map(arm=>[arm,report(scores[arm],changed)]))};
}
