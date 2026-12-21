import type { MemoryRecord } from '../memory/memory-service.js';
import type { SearchHit } from '../search/search-service.js';
import { analyzeQuery, scopeEvidenceGroups } from '../search/query-analyzer.js';
import { taskTokens } from '../shared/task-relevance.js';
import type { SqliteDatabase } from '../storage/database.js';

// A memory can suggest where to look, but only current indexed content is evidence.
export function recoverScopedHit(db: SqliteDatabase, task: string, memory: MemoryRecord): SearchHit | undefined {
  if (memory.status !== 'active' || /[/\\]|[.][a-z0-9]{1,8}\b/i.test(task)) return;
  const exact = task.trim() === memory.title.trim();
  const titleTerms = new Set(taskTokens(memory.title));
  const terms = taskTokens(task).filter(t => titleTerms.has(t) && !/^(怎么|如何|什么|是否|请问|可以|这个|我们|帮我)$/.test(t)).slice(0, 16);
  if (!exact && (terms.length < 2 || !/[一-龥]/.test(task))) return;
  const scopes = memory.scope.filter(s => /^[\w.一-龥/-]+$/.test(s) && !s.includes('..') && !s.startsWith('/'))
    .map(s => s.replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean).slice(0, 3);
  if (!scopes.length) return;
  const aliases = analyzeQuery(task).expandedTerms.filter(t => t.length >= 5);
  const groups = exact || terms.length >= 3 ? scopeEvidenceGroups(task, memory.title) : [];
  const lookup = db.prepare(
    'WITH paths AS (SELECT id FROM sources WHERE path = ? OR path GLOB ? ORDER BY path LIMIT 32) ' +
    'SELECT c.id, c.source_path AS source, c.start_line AS startLine, substr(c.content,1,8192) AS content ' +
    'FROM paths p CROSS JOIN chunks c ON c.source_id=p.id LIMIT 64');
  let best: SearchHit | undefined;
  let highest = 0;
  for (const scope of scopes) {
    const rows = lookup.all(scope, scope + '/*') as Pick<SearchHit,'id'|'source'|'startLine'|'content'>[];
    for (const row of rows) {
      if (!row.source) continue;
      const text = row.content.toLowerCase();
      const direct = terms.filter(t => text.includes(t)).length;
      const translated = aliases.filter(t => text.includes(t.toLowerCase())).length;
      const corroborated = direct > 0 && [...titleTerms].some(term =>
        !terms.includes(term) && term.length >= 4 && text.includes(term));
      const concepts = new Set(groups.map(group => group.find(alias => text.includes(alias))).filter(Boolean));
      if (direct < 2 && !corroborated && concepts.size < 2) continue;
      const weight = direct * 2 + translated;
      if (weight <= highest) continue;
      highest = weight;
      best = {...row, kind:'chunk', title:row.source, status:null, score:0.65};
    }
  }
  return best;
}
