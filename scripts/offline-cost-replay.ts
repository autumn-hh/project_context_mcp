import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compactContext } from '../src/context/compact-context.js';
import { estimateTokens } from '../src/context/context-service.js';
import { ProjectContextApp } from '../src/core/app.js';
import { captureEnvironment, restoreEnvironment } from '../src/evaluation/evaluator.js';
import { evaluateFiles } from '../src/evaluation/file-suite.js';
import { taskTokens } from '../src/shared/task-relevance.js';

type Observation = { paths:string[]; tokens:number };
type Pair = { expected:string; keyword:Observation; compact:Observation };

export function pairedReport(pairs:Pair[]) {
  const hit = (arm:Observation, expected:string) => arm.paths.slice(0,10).includes(expected);
  const both = pairs.filter(p=>hit(p.keyword,p.expected) && hit(p.compact,p.expected));
  function measure(key:'keyword'|'compact') {
    const hits = pairs.filter(p=>hit(p[key],p.expected)).length;
    const mean = (rows:Pair[]) => rows.length ? rows.reduce((sum,p)=>sum+p[key].tokens,0)/rows.length : null;
    return { hits, hitRateAt10:pairs.length ? hits/pairs.length : null,
      meanEstimatedResultTokens:mean(pairs), pairedHitMeanEstimatedResultTokens:mean(both) };
  }
  return {mode:'offline-file-fixtures', cases:pairs.length, bothHitAt10:both.length,
    keyword:measure('keyword'),compact:measure('compact'),measuredSavings:null};
}

// Standalone process only. The existing file suite builds one temporary repository.
export async function offlineCostReplay() {
  const temp = await mkdtemp(join(tmpdir(),'cost-replay-'));
  const previous = captureEnvironment();
  try {
    process.env.PROJECT_CONTEXT_HOME = join(temp,'memory');
    process.env.PROJECT_CONTEXT_ALLOWED_ROOTS = temp;
    process.env.PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS = temp;
    const app = await ProjectContextApp.create({initializeProjects:false});
    try {
      const root = join(temp,'repo');
      const {results} = await evaluateFiles(app,root);
      const {id} = await app.openProject(root);
      const db = app.projects.projectDatabase(id,{readonly:true});
      try {
        const query = db.prepare<[string],{path:string;line:number;content:string}>(
          'SELECT c.source_path AS path,c.start_line AS line,c.content FROM chunks_fts '
          + 'JOIN chunks c ON c.id=chunks_fts.chunk_id WHERE chunks_fts MATCH ? '
          + 'ORDER BY bm25(chunks_fts,0,2,1),c.source_path,c.start_line LIMIT 10');
        const pairs:Pair[] = [];
        for (const {query:goal,expected} of results) {
          const terms = taskTokens(goal).slice(0,32).map(t=>'"'+t+'"').join(' OR ');
          const rows = terms ? query.all(terms) : [];
          const result = await compactContext(app,[id],goal,undefined,'auto',new Map());
          pairs.push({expected,
            keyword:{paths:rows.map(r=>r.path),tokens:estimateTokens(JSON.stringify(rows))},
            compact:{paths:result.files.map(f=>String(f.path)),tokens:result.budget.usedTokens}});
        }
        return pairedReport(pairs);
      } finally {
        db.close();
        app.watchStop(id);
      }
    } finally { app.close(); }
  } finally {
    restoreEnvironment(previous);
    await rm(temp,{recursive:true,force:true,maxRetries:5});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await offlineCostReplay();
  console.log(JSON.stringify(report,null,2));
  if (!report.cases || !report.bothHitAt10) process.exitCode = 1;
}
