import { readdir, realpath, stat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import { z } from 'zod/v4';
import { RequestCost, UsageTimeline, summarizeCosts } from './request-cost.js';
import { ReadOverlap, overlapStats } from './read-overlap.js';
import { estimateTokens } from '../context/context-service.js';

const rates = z.record(z.string(), z.tuple([z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative()]));
const day = 86400000;
function stats(label: string) {
  return {label, input:0, cached:0, output:0, requests:0, turns:0, contexts:0, reads:0, readRequests:0, consecutiveReads:0, requeries:0, cost:0 as number|null};
}
type Stats = ReturnType<typeof stats>;
type Activity = {label:string;requests:number;uncached:number};
type Turn = Stats & {id:string;start:number; end:number; cwd:string; model:string; calls:number; activity:Record<string,Activity>;
  diagnostics:RequestCost['stats']; phases:RequestCost['phases']; overlap:ReturnType<typeof overlapStats>};
type Scan = {items:Turn[]; partial:boolean; failures?:Turn[]};
function pathKey(path:string) {
  return process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path);
}

// Keep only counters and grouping metadata. Never evaluate logged scripts or retain their text.
// A single bit per activity keeps mixed requests mutually exclusive.
const activityLabels: Record<number,string> = {
  0:'未观察到工具',1:'上下文组装',2:'文件读取',4:'检索',8:'其他工具',
  16:'代码修改',32:'测试与检查',64:'构建与依赖',128:'Git 操作',256:'本地搜索',
  512:'项目与任务管理',1024:'记忆管理',2048:'进程等待',4096:'其他终端命令',8192:'其他 MCP',16384:'脚本执行',
  32768:'多代理协作',
};

function activityMask(name:string, input:string, mask:number) {
  const wrapped = name === 'exec';
  if (/^(?:collaboration__)?(?:send_message|spawn_agent|list_agents|followup_task|wait_agent|interrupt_agent)$/.test(name)) return 32768;
  const code = wrapped ? input : '';
  const shell = ['exec_command','shell_command','shell'].includes(name) || /\b(?:exec_command|shell_command)\s*\(/.test(code);
  if (name === 'apply_patch') return 16;
  if (/\bapply_patch\s*\(/.test(code)) mask |= 16;
  if (name === 'write_stdin' || name === 'wait' || /\bwrite_stdin\s*\(/.test(code)) mask |= 2048;
  const tool = name.replace(/^mcp__project_context__/, '');
  if (/^(?:task_|project_(?:open|watch|index|health|list|storage)|storage_status)/.test(tool) ||
      /(?:mcp__project_context__|\(\s*['"])(?:task_\w+|project_(?:open|watch|index|health|list|storage)|storage_status)\b/.test(code)) mask |= 512;
  if (/^(?:user_)?memory_/.test(tool) || /(?:mcp__project_context__|\(\s*['"])(?:user_)?memory_\w+/.test(code)) mask |= 1024;
  if (shell || (wrapped && !(mask & 16))) {
    if (/\b(?:vitest|jest|pytest|tsc|eslint|prettier|vue-tsc)\b|\b(?:npm|pnpm|yarn|bun|cargo|go|dotnet|mvn)\s+(?:run\s+)?(?:test|lint|typecheck|check)\b/i.test(input)) mask |= 32;
    if (/\b(?:npm|pnpm|yarn|bun|cargo|go|dotnet|mvn)\s+(?:run\s+)?(?:build|install|ci|add|package)\b/i.test(input)) mask |= 64;
    if (/\bgit(?:\.exe)?\s+[-\w]/i.test(input)) mask |= 128;
    if (/\b(?:rg|grep|Select-String|Get-ChildItem|findstr)\s/i.test(input)) mask |= 256;
    if (/\b(?:Set-Content|Add-Content|Out-File|writeFileSync|writeFile|WriteAllText|WriteAllLines|WriteAllBytes|write_text|write_bytes)\b/i.test(input)) mask |= 16;
  }
  if (mask) return mask;
  if (shell) return 4096;
  if (name.startsWith('mcp__') || /\bmcp__\w+/.test(code)) return 8192;
  return wrapped ? 16384 : 8;
}

// Count visible operations, never evaluate scripts or infer how many files a glob matched.
function commandText(input:string):string {
  if (!/^[\s]*[\[{"]/.test(input)) return input;
  try {
    const data = JSON.parse(input);
    const command = data?.cmd ?? data?.command ?? data?.args ?? data;
    if (typeof command === 'string') return command;
    if (Array.isArray(command)) {
      const args = command.filter(x=>typeof x === 'string');
      const flag = args.findIndex(x=>/^-(?:lc|c|command|e)$/i.test(x));
      if (flag > 0 && /(?:bash|sh|zsh|pwsh|powershell|node|python3?)(?:\.exe)?$/i.test(args[0]!)) return args[flag+1] ?? '';
      return args.join(' ');
    }
  } catch { /* Raw shell or JS. */ }
  return input;
}

function countReads(name:string, input:string):number {
  if (name === 'read_file') return 1;
  if (!['exec','exec_command','shell_command','shell','literal'].includes(name)) return 0;
  // Mask strings before matching command positions. Inspect literal wrapper commands once.
  let reads = 0;
  input = input.replace(/<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?^\t*\2\r?$/gm,'');
  const script = input.replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60/g,
    (quoted:string, offset:number)=>{
      const prefix = input.slice(Math.max(0,offset-96),offset);
      const wrapper = name === 'exec' && (
        /(?:\b(?:cmd|command)|["'](?:cmd|command)["'])\s*:\s*(?:String\.raw)?\s*$/.test(prefix) ||
        /\beval\(load\(['"][\w.-]+['"]\)\)\(\s*(?:load\(['"][\w.-]+['"]\)\s*\+\s*)?(?:String\.raw)?\s*$/.test(prefix)
      );
      const interpreter = /\b(?:python3?|node|bash|sh|zsh|pwsh|powershell)(?:\.exe)?\s+-(?:lc|c|e|command)\s+$/i.test(prefix);
      if (name !== 'literal' && (wrapper || interpreter)) {
        reads += countReads('literal',quoted.slice(1,-1).replace(/\\n/g,'\n'));
      }
      return ' ARG ';
    });
  const visible = script.replace(/(?:^|\s)(?:#|\/\/).*$/gm,'');
  for (const match of visible.matchAll(/(^|[;\n(&|]|\$\w+\s*=)\s*(?:(?:bash|sh|pwsh|powershell)(?:\.exe)?\s+-(?:c|command)\s+)?(Get-Content|cat|head|tail)\b([^;\n&|)]*)/gi)) {
    if (!/^Get-Content$/i.test(match[2]!)) {
      const operands = match[3]!.replace(/\d?>>?\s*\S+/g,'').trim().split(/\s+/);
      if (!operands.some((arg,i)=>arg && !arg.startsWith('-') && !(i && /^(?:-[nc]|--lines|--bytes)$/.test(operands[i-1]!)))) continue;
    }
    reads++;
  }
  reads += Array.from(visible.matchAll(/(?<!\b(?:function|def|fn)\s+)(?:\b(?:readFileSync|readFile|read_file|read_text|read_bytes)|::ReadAll(?:Text|Lines|Bytes))\s*\(/gi)).length;
  return reads;
}

function observe(t:Turn, name:string, input:string) {
  input = commandText(input);
  if (name === 'exec') input = input.replace(/\bapply_patch\s*\(\s*(?:String\.raw)?(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60)/g,'apply_patch(');
  const code = name === 'exec' ? input : '';
  const context = /^(?:mcp__project_context__)?project_context$/.test(name) ||
    /(?:mcp__project_context__project_context\s*\(|\(\s*['"]project_context['"]\s*,)/.test(code);
  const query = /^(?:mcp__project_context__)?project_(?:find_files|search|search_enhanced)$/.test(name) ||
    /(?:mcp__project_context__project_(?:find_files|search|search_enhanced)\s*\(|\(\s*['"]project_(?:find_files|search|search_enhanced)['"]\s*,)/.test(code);
  const read = countReads(name,input);
  if (t.contexts) {
    if (context || query) t.requeries++;
    t.reads += read;
  }
  if (context) t.contexts++;
  t.calls++;
  return activityMask(name,input,(context ? 1 : 0) | (read ? 2 : 0) | (query ? 4 : 0));
}

export function parseUsage(lines: Iterable<string>): Scan {
  const items:Turn[] = [];
  const failures:Turn[] = [];
  let cost = new RequestCost(), overlap = new ReadOverlap();
  let timeline = new UsageTimeline();
  let partial = false, previous = -1, id = '', sessionStart = 0;
  let turn:Turn|undefined;
  let pending = 0, pendingRead = false, previousRead = false;
  for (const line of lines) {
    if (!/"(?:session_meta|turn_context|task_started|task_complete|turn_aborted|token_count|compacted|context_compacted|custom_tool_call|function_call|custom_tool_call_output|function_call_output|error|stream_error)"/.test(line)) {
      cost.nextRecord();
      continue;
    }
    try {
      const {type,timestamp,payload:p} = JSON.parse(line);
      const at = Date.parse(timestamp);
      const compact = type==='compacted' || (type==='event_msg' && p?.type==='context_compacted');
      cost.nextRecord(compact && p && at>=sessionStart ? at : undefined);
      if (!p || !Number.isFinite(at)) continue;
      if (type === 'session_meta') {
        sessionStart = Date.parse(p.timestamp) || at;
        timeline = new UsageTimeline(!!(p.id || p.session_id) && !p.forked_from_id && !p.source?.subagent && p.thread_source!=='subagent');
        previous = -1;
        turn = undefined;
        continue;
      }
      if (at < sessionStart) continue;
      if (compact) {
        timeline.compact();
        continue;
      }
      if (type === 'event_msg' && p.type === 'task_started') {
        id = p.turn_id;
        pending = 0;
        pendingRead = previousRead = false;
        cost = new RequestCost();
        overlap = new ReadOverlap();
        turn = {...stats(''),id,start:at,end:0,cwd:'',model:'unknown',turns:1,calls:0,activity:{},diagnostics:cost.stats,phases:cost.phases,overlap:overlap.stats};
      } else if (turn && type === 'event_msg' && ['error','stream_error'].includes(p.type) && (!p.turn_id || p.turn_id===id)) {
        cost.event(p.type,p.message);
      } else if (type === 'event_msg' && p.type === 'token_count') {
        const total = p.info?.total_token_usage?.total_tokens;
        if (!Number.isSafeInteger(total) || total === previous) continue;
        previous = total;
        const u = p.info?.last_token_usage;
        if (u?.input_tokens===0 && u.cached_input_tokens===0 && u.output_tokens===0) continue;
        if (!turn) { timeline = new UsageTimeline(); continue; }
        const label = activityLabels[pending] ?? '多类工具';
        pending = 0;
        if (!u || ![u.input_tokens,u.cached_input_tokens,u.output_tokens].every(n=>Number.isSafeInteger(n) && n>=0) || u.cached_input_tokens>u.input_tokens) {
          partial = true;
          timeline = new UsageTimeline();
          pendingRead = previousRead = false;
          continue;
        }
        const phase = timeline.classify(turn.requests,turn.start,at,turn.model,u.input_tokens,u.cached_input_tokens);
        cost.request(turn.requests,u.input_tokens,u.cached_input_tokens,pendingRead,at,phase);
        if (pendingRead) {
          turn.readRequests++;
          if (previousRead) turn.consecutiveReads++;
        }
        previousRead = pendingRead;
        pendingRead = false;
        turn.input += u.input_tokens;
        turn.cached += u.cached_input_tokens;
        turn.output += u.output_tokens;
        turn.requests++;
        const bucket = turn.activity[label] ??= {label,requests:0,uncached:0};
        bucket.requests++;
        bucket.uncached += u.input_tokens-u.cached_input_tokens;
      } else if (turn && type === 'turn_context' && (!p.turn_id || id === p.turn_id)) {
        if (typeof p.cwd === 'string' && p.cwd.trim()) turn.cwd = pathKey(p.cwd);
        if (typeof p.model === 'string' && /^[\w.:-]{1,100}$/.test(p.model)) turn.model = p.model;
      } else if (turn && type === 'response_item' && ['custom_tool_call_output','function_call_output'].includes(p.type)) {
        overlap.observe(p);
        const blocks = Array.isArray(p.output) ? p.output : [{text:p.output}];
        let size = 0;
        for (const block of blocks) {
          if (typeof block?.text !== 'string') continue;
          size += block.text.length>32000 ? 8001 : estimateTokens(block.text);
          if (size>8000) { cost.stats.largeOutputs++; break; }
        }
      } else if (turn && type === 'response_item' && ['custom_tool_call','function_call'].includes(p.type)) {
        overlap.observe(p);
        const before = turn.reads;
        const input = p.input ?? p.arguments ?? '';
        pending |= observe(turn,p.name,typeof input === 'string' ? input : JSON.stringify(input));
        if (turn.reads > before) pendingRead = true;
      } else if (type === 'event_msg' && p.type === 'turn_aborted') {
        turn = undefined;
      } else if (turn && type === 'event_msg' && p.type === 'task_complete') {
        if (p.error) cost.event('error',p.error.message ?? p.error);
        if (id && id === p.turn_id && turn.requests && at >= turn.start) {
          turn.end = at;
          items.push(turn);
        } else if (id && id===p.turn_id && !turn.requests && cost.stats.errors && at>=turn.start) {
          turn.end = at;
          failures.push(turn);
          partial = true;
        } else partial = true;
        turn = undefined;
      }
    } catch { cost.nextRecord(); partial = true; }
  }
  return {items,partial,...(failures.length ? {failures} : {})};
}

// Bound the work per snapshot. Reuse parsed counters for unchanged files across refreshes.
const cache = new Map<string,{mtime:number;size:number;result:Scan}>();
async function scan(home:string, now:number):Promise<Scan> {
  const items:Turn[] = [];
  const failures:Turn[] = [];
  let partial = false;
  const files:{path:string;mtime:number;size:number}[] = [];
  const base = await realpath(join(home,'sessions'));
  if (base !== join(await realpath(home),'sessions')) throw Error('Unexpected directory');
  for (let i=0;i<15;i++) {
    const date = new Date(now-i*day);
    const dir = join(base,String(date.getFullYear()),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0'));
    try {
      if (await realpath(dir) !== dir) { partial=true; continue; }
      for (const entry of await readdir(dir,{withFileTypes:true})) {
        if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue;
        const path = join(dir,entry.name);
        const {size,mtimeMs:mtime} = await stat(path);
        if (mtime >= now-14*day) files.push({path,mtime,size});
      }
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') partial=true; }
  }
  let left = 192*1024*1024;
  const keep = new Set<string>();
  for (const {path,mtime,size} of files.sort((a,b)=>b.mtime-a.mtime)) {
    if (keep.size>=256 || !left) { partial=true; break; }
    keep.add(path);
    const bytes = Math.min(size,left,32*1024*1024);
    left -= bytes;
    if (bytes<size) partial=true;
    const old = cache.get(path);
    if (old && old.mtime===mtime && old.size===size && bytes===size) {
      items.push(...old.result.items);
      failures.push(...(old.result.failures ?? []));
      partial ||= old.result.partial;
      continue;
    }
    try {
      const file = await open(path,'r');
      try {
        const buf = Buffer.alloc(bytes);
        const {bytesRead} = await file.read(buf,0,bytes,size-bytes);
        if (bytesRead!==bytes) partial=true;
        const lines = buf.toString('utf8',0,bytesRead).split('\n');
        if (size>bytes) lines.shift();
        const result = parseUsage(lines);
        if (bytes===size && bytesRead===bytes) cache.set(path,{mtime,size,result});
        items.push(...result.items);
        failures.push(...(result.failures ?? []));
        partial ||= result.partial;
      } finally { await file.close(); }
    } catch { partial=true; }
  }
  for (const path of cache.keys()) if (!keep.has(path)) cache.delete(path);
  return {items,partial,failures};
}

function matchedBaseline(current:Map<string,Stats>, previous:Map<string,Stats>) {
  let groups = 0, currentTurns = 0, previousTurns = 0;
  let input = 0, requests = 0, expectedInput = 0, expectedRequests = 0;
  for (const [key,row] of current) {
    const prior = previous.get(key);
    if (!prior) continue;
    groups++;
    currentTurns += row.turns;
    previousTurns += prior.turns;
    input += row.input-row.cached;
    requests += row.requests;
    // Apply the current turn mix to both prior totals before computing ratios.
    const weight = row.turns/prior.turns;
    expectedInput += (prior.input-prior.cached)*weight;
    expectedRequests += prior.requests*weight;
  }
  return {groups,currentTurns,previousTurns,
    currentRequestsPerTurn:currentTurns ? requests/currentTurns : null,
    previousRequestsPerTurn:currentTurns ? expectedRequests/currentTurns : null,
    currentPerTurn:currentTurns ? input/currentTurns : null,
    previousPerTurn:currentTurns ? expectedInput/currentTurns : null,
    currentPerRequest:requests ? input/requests : null,
    previousPerRequest:expectedRequests ? expectedInput/expectedRequests : null};
}

function evaluateUsage(items:Turn[], start:number, span:number, total:Stats, partial:boolean) {
  const minTurns = 5;
  const groups = new Map<string,Map<number,Stats>>();
  const samples = new Map<string,number[]>();
  const activity = new Map<string,Activity>();
  for (const t of items) {
    const index = t.start>=start ? 0 : Math.ceil((start-t.start)/span);
    if (index && t.end>start-(index-1)*span) continue;
    const tier = !t.calls ? '无工具调用' : t.calls<=5 ? '1–5 次调用' : '6 次及以上';
    if (!index) {
      const values = samples.get(tier) ?? [];
      values.push(t.input-t.cached);
      samples.set(tier,values);
      for (const counts of Object.values(t.activity)) {
        const row = activity.get(counts.label) ?? {label:counts.label,requests:0,uncached:0};
        row.requests += counts.requests;
        row.uncached += counts.uncached;
        activity.set(row.label,row);
      }
    }
    if (!t.cwd || t.model==='unknown') continue;
    const key = JSON.stringify([t.cwd,t.model,tier]);
    const periods = groups.get(key) ?? new Map<number,Stats>();
    const row = periods.get(index) ?? stats(tier);
    for (const field of ['turns','input','cached','requests'] as const) row[field]+=t[field];
    periods.set(index,row);
    groups.set(key,periods);
  }
  const current = new Map<string,Stats>(), history = new Map<string,Stats>();
  let extendedGroups = 0, depth = 0;
  for (const [key,periods] of groups) {
    const row = periods.get(0);
    if (!row || row.turns<minTurns) continue;
    const prior = stats(row.label);
    // Include the entire last window, even if it exceeds the minimum.
    for (const index of [...periods.keys()].sort((a,b)=>a-b)) {
      if (!index) continue;
      const period = periods.get(index)!;
      for (const field of ['turns','input','cached','requests'] as const) prior[field]+=period[field];
      if (prior.turns<minTurns) continue;
      current.set(key,row);
      history.set(key,prior);
      if (index>1) extendedGroups++;
      depth = Math.max(depth,index);
      break;
    }
  }
  const matched = matchedBaseline(current,history);
  const adaptive = {...matched,minTurns,extendedGroups,historyHours:depth*span/3600000,
    excludedTurns:total.turns-matched.currentTurns,
    quality:!matched.groups ? '样本不足' : partial || matched.currentTurns<total.turns ? '仅供参考' : '样本覆盖完整'};
  const workloads = [...samples].map(([label,values])=>{
    values.sort((a,b)=>a-b);
    const percentile = (p:number)=>values[Math.ceil(values.length*p)-1]!;
    return {label,turns:values.length,uncached:values.reduce((a,b)=>a+b,0),
      median:(percentile(.5)+values[Math.floor(values.length/2)]!)/2,p75:percentile(.75),p90:percentile(.9)};
  });
  return {adaptive,workloads,activity:[...activity.values()].sort((a,b)=>b.uncached-a.uncached)};
}

let snapshot:{home:string;at:number;scan:Promise<Scan>}|undefined;
export async function codexUsage(hours:number, root?:string, now=Date.now(), env=process.env) {
  const enabled = env.PROJECT_CONTEXT_MONITOR!=='0' && env.PROJECT_CONTEXT_SESSION_WINDOW!=='0' && env.PROJECT_CONTEXT_CODEX_USAGE!=='0';
  const home = resolve(env.CODEX_HOME || join(homedir(),'.codex'));
  let source:Scan = {items:[],partial:false};
  if (enabled) {
    if (!snapshot || snapshot.home!==home || now<snapshot.at || now-snapshot.at>=60000) {
      snapshot = {home,at:now,scan:scan(home,now).catch(()=>({items:[],partial:true}))};
    }
    source = await snapshot.scan;
  }
  let prices:z.infer<typeof rates> = {};
  try { prices = rates.parse(JSON.parse(env.PROJECT_CONTEXT_MODEL_PRICES || '{}')); } catch { /* Missing prices leave estimates unavailable. */ }
  const total = stats('合计'), assisted = stats('有组装'), other = stats('未观察到组装');
  const models = new Map<string,Stats>(), days = new Map<string,Stats>(), turns:Stats[] = [];
  function group(map:Map<string,Stats>,label:string) {
    if (!map.has(label)) map.set(label,stats(label));
    return map.get(label)!;
  }
  const span = hours*3600000, start = now-span;
  const previous = stats('前一等长时段');
  const currentGroups = new Map<string,Stats>(), previousGroups = new Map<string,Stats>();
  let previousAssisted = 0, previousRechecked = 0, crossing = 0;
  const cwd = root && pathKey(root);
  // Forked rollouts may repeat an earlier turn verbatim.
  const unique = new Map(source.items.map(t=>[t.id,t]));
  const available = [...unique.values()].filter(t=>t.start>=now-14*day && t.end<=now && (!cwd || t.cwd===cwd));
  const selected = available.filter(t=>t.start>=start-span);
  let recheckedTurns = 0;
  for (const t of selected.sort((a,b)=>b.end-a.end)) {
    const price = Object.hasOwn(prices,t.model) ? prices[t.model] : undefined;
    const cost = price ? ((t.input-t.cached)*price[0]+t.cached*price[1]+t.output*price[2])/1e6 : null;
    const rows:Stats[] = [];
    if (t.start < start) {
      if (t.end > start) { crossing++; continue; }
      rows.push(previous);
      if (t.contexts) previousAssisted++;
      if (t.requeries) previousRechecked++;
    } else {
      if (t.requeries) recheckedTurns++;
      const date = new Date(t.end+8*3600000).toISOString();
      rows.push(total,t.contexts ? assisted : other,group(models,t.model),group(days,date.slice(0,10)));
      if (turns.length<20) {
        const row = stats(date.slice(5,19).replace('T',' '));
        turns.push(row);
        rows.push(row);
      }
    }
    if (t.cwd && t.model !== 'unknown') {
      rows.push(group(t.start < start ? previousGroups : currentGroups,JSON.stringify([t.cwd,t.model])));
    }
    for (const row of rows) {
      for (const key of ['input','cached','output','requests','turns','contexts','reads','readRequests','consecutiveReads','requeries'] as const) row[key]+=t[key];
      row.cost = row.cost===null || cost===null ? null : row.cost+cost;
    }
  }
  for (const row of [total,assisted,other,previous]) if (!row.turns) row.cost=null;
  const {adaptive,workloads,activity} = evaluateUsage(available,start,span,total,source.partial);
  const baseline = {total:previous, assistedTurns:previousAssisted, recheckedTurns:previousRechecked, crossing,adaptive,
    matched:matchedBaseline(currentGroups,previousGroups)};
  const missing = new Map((source.failures ?? []).filter(t=>!unique.has(t.id) && t.start>=start && t.end<=now && (!cwd || t.cwd===cwd)).map(t=>[t.id,t]));
  const diagnostics = {...summarizeCosts(selected.filter(t=>t.start>=start)), missingUsage:missing.size,
    missingRestricted:[...missing.values()].filter(t=>t.diagnostics.restricted).length};
  return {enabled,partial:source.partial,total,assisted,other,recheckedTurns,baseline,workloads,activity,diagnostics,models:[...models.values()],days:[...days.values()],turns};
}
