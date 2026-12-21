import type { ProjectContextApp } from '../core/app.js';
import { clearTimeout, setTimeout } from 'node:timers';
import { loadGlobalConfig } from '../config/paths.js';
import { authorizeExistingPath } from '../security/path-policy.js';
import { liveFallback } from '../indexing/live-fallback.js';
import { markStage, recordLiveScan } from '../monitor/trace.js';

export const partialWarning = 'Indexing. Partial live file scan only. Missing hits do not establish absence. Retry after indexing.';

// Time out the reader only. The watcher has its own app and cancellation signal.
export async function retrievalReady(app: ProjectContextApp, id: string, waitMs = 1500) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      app.ensureProjectReady(id, true),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), waitMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    markStage('ready');
  }
}

export async function partialFiles(app: ProjectContextApp, id: string, query: string, limit: number) {
  const project = app.projects.get(id);
  if (project.archivedAt) throw new Error('Archived project: ' + id);
  const { allowedProjectRoots } = await loadGlobalConfig();
  const root = await authorizeExistingPath(project.rootPath, allowedProjectRoots, 'PROJECT_ROOT_NOT_AUTHORIZED', 'Project root');
  const files = await liveFallback(root, query, limit);
  recordLiveScan();
  markStage('search');
  return files;
}

export async function partialHits(app: ProjectContextApp, id: string, query: string, limit = 20) {
  return (await partialFiles(app,id,query,limit)).map(({path,line,excerpt},i) => ({
    kind: 'chunk', id: 'live:' + path + '#' + line, title: path, source: path, startLine: line,
    content: excerpt, score: 1/(i+1), status: 'partial',
  }));
}
