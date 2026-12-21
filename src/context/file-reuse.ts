import { createHash, randomBytes } from 'node:crypto';
import type { compactContext } from './compact-context.js';
import { estimateTokens } from './context-service.js';

type Compact = Awaited<ReturnType<typeof compactContext>>;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Per MCP server. Each ID describes an immutable, reconstructed ranking, so
// concurrent requests can branch from the same baseline without racing.
export class FileReuse {
  private readonly snapshots = new Map<string, {scope:string; expires:number; ranks:Map<string,number>}>();

  encode(result: Compact, versions: Map<object,string>, base: string, binding: unknown, now = Date.now()) {
    if (!result.files.length || result.files.length > 128 || result.next === 'task_checkpoint') return result;
    const scope = digest([result.projects, result.intent, binding]);
    const snapshot = this.snapshots.get(base);
    const prior = snapshot && snapshot.scope === scope && snapshot.expires > now ? snapshot.ranks : undefined;
    const ranks = new Map<string,number>();
    const changed: Compact['files'] = [];
    const order = result.files.map((file,index) => {
      const version = versions.get(file);
      if (!version) return -changed.push(file);
      const key = digest([file,version]);
      ranks.set(key,index+1);
      return prior?.get(key) ?? -changed.push(file);
    });
    if (!ranks.size) return result;
    const id = randomBytes(12).toString('hex');
    const build = (delta:boolean) => {
      const value = {...result, files:delta ? changed : result.files, budget:{...result.budget},
        reuse:delta ? {id,order} : {id}};
      const size = () => estimateTokens(JSON.stringify(value));
      while (value.budget.usedTokens !== size()) value.budget.usedTokens = size();
      return value;
    };
    let value = build(!!prior);
    if (prior && value.budget.usedTokens >= result.budget.usedTokens) value = build(false);
    if (value.budget.usedTokens > result.budget.requestedTokens) return result;
    this.snapshots.set(id,{scope,expires:now+15*60_000,ranks});
    if (this.snapshots.size > 64) this.snapshots.delete(this.snapshots.keys().next().value!);
    return value;
  }
}
