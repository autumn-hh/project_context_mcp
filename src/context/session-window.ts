import { open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { z } from 'zod/v4';

const sample = z.object({
  windowTokens: z.int().positive(), usedTokens: z.int().nonnegative(), sampledAt: z.int().positive(),
  compactions: z.int().nonnegative().optional(),
});
export type WindowSample = z.infer<typeof sample> & {source: 'client' | 'codex'};

function validate(value: unknown, source: WindowSample['source'], now: number): WindowSample | undefined {
  const data = sample.safeParse(value).data;
  if (!data || data.usedTokens > data.windowTokens || data.sampledAt > now || now - data.sampledAt > 120000) return;
  return {...data,source};
}

// Never select a thread by recency or working directory. UUIDv7 encodes its creation date.
async function codexTail(home: string, id: string) {
  if (!z.uuidv7().safeParse(id).success) return;
  const date = new Date(parseInt(id.replaceAll('-','').slice(0,12),16));
  const dir = join(home,'sessions',String(date.getFullYear()),String(date.getMonth()+1).padStart(2,'0'),
    String(date.getDate()).padStart(2,'0'));
  const names = (await readdir(dir)).filter(name => name.startsWith('rollout-') && name.endsWith('-'+id+'.jsonl'));
  if (names.length !== 1) return;
  const path = join(dir,names[0]!);
  if (relative(await realpath(home),await realpath(path)) !== relative(home,path)) return;
  const file = await open(path,'r');
  try {
    const {size} = await file.stat();
    const bytes = Buffer.alloc(Math.min(size,256*1024));
    const {bytesRead} = await file.read(bytes,0,bytes.length,size-bytes.length);
    if (bytesRead !== bytes.length) return;
    const lines = bytes.toString().split('\n');
    return size > bytes.length ? lines.slice(1) : lines;
  } finally { await file.close(); }
}

export async function sessionWindow(meta: Record<string,unknown> | undefined, env = process.env, now = Date.now()) {
  if (env.PROJECT_CONTEXT_SESSION_WINDOW === '0') return;
  const supplied = meta?.['project-context/sessionWindow'];
  if (supplied !== undefined) return validate(supplied,'client',now);
  const id = meta?.threadId;
  if (typeof id !== 'string' || !id) return;
  try {
    const lines = await codexTail(env.CODEX_HOME || join(homedir(),'.codex'),id);
    if (!lines) return;
    let latest: unknown;
    let compactions = 0;
    for (const line of lines) {
      if (/^\{"timestamp":.{1,64}?,"type":"compacted"/.test(line)) {
        compactions++;
        latest = undefined;
        continue;
      }
      if (!/^\{"timestamp":.{1,64}?,"type":"event_msg","payload":\{"type":"(?:token_count|context_compacted)"/.test(line)) continue;
      const {timestamp,payload} = JSON.parse(line);
      if (payload?.type === 'context_compacted') {
        latest = undefined;
      } else if (payload?.type === 'token_count') {
        const info = payload.info;
        latest = {windowTokens:info?.model_context_window,usedTokens:info?.last_token_usage?.total_tokens,
          sampledAt:Date.parse(timestamp)};
      }
    }
    if (latest) return validate({...latest,compactions},'codex',now);
  } catch { /* Optional telemetry must never block retrieval. */ }
}

export function sessionLimit(usage: WindowSample, originalLimit: number) {
  const remainingTokens = usage.windowTokens - usage.usedTokens;
  const fraction = remainingTokens / usage.windowTokens;
  const factor = fraction >= .4 ? 1 : fraction >= .2 ? .75 : fraction >= .1 ? .5 : .25;
  // The recovery envelope may use the reserve, but never exceed the reported remainder.
  const reserve = Math.min(2048,Math.ceil(usage.windowTokens*.05));
  const adjustedLimit = Math.min(remainingTokens, fraction < .05 ? 500 :
    Math.max(500,Math.min(Math.floor(originalLimit*factor),remainingTokens-reserve)));
  return {...usage,remainingTokens,originalLimit,adjustedLimit};
}
