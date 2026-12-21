import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { intents } from '../context/compact-context.js';

type Query = {projectId:string; task:string; taskId?:string; relatedProjectIds?:string[];
  intent?:typeof intents[number]; budgetTokens?:number};

// One reader per conversation. Only the last ranking is retained. Concurrent
// requests capture their own immutable baseline before crossing the transport.
export function createCompactReader(client: Pick<Client,'callTool'>) {
  let last: {key:string; id:string; files:unknown[]} | undefined;
  return async (query:Query): Promise<Record<string,unknown> & {files:unknown[]}> => {
    const key = JSON.stringify([query.projectId,query.taskId,query.task,query.intent,query.relatedProjectIds,query.budgetTokens]);
    const previous = last?.key === key ? last : undefined;
    const response = await client.callTool({name:'project_context',arguments:{...query,format:'compact',reuse:previous?.id ?? 'start'}});
    if (response.isError) throw new Error('project_context failed', {cause:response.content});
    const data = response.structuredContent as Record<string,unknown> | undefined;
    const result = data?.result as Record<string,unknown> | undefined;
    if (!result || !Array.isArray(result.files)) throw new Error('Missing compact files');
    const {reuse,files,...rest} = result;
    const snapshot = reuse as {id?:string; order?:number[]} | undefined;
    const ranked = snapshot?.order?.map(n => {
      const file = n > 0 ? previous?.files[n-1] : files[-n-1];
      if (!Number.isSafeInteger(n) || !file) {
        last = undefined;
        throw new Error('Invalid compact file reference');
      }
      return file;
    }) ?? files;
    last = snapshot?.id ? {key,id:snapshot.id,files:structuredClone(ranked)} : undefined;
    return {...rest,files:ranked};
  };
}
