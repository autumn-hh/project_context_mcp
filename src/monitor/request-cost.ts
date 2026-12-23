import { overlapStats } from './read-overlap.js';

// A gap in local activity is an observation, not a provider cache expiry rule.
const idleMs = 30 * 60_000;
type Phase = '新会话首请求'|'短间隔续聊'|'闲置后恢复'|'压缩前相邻请求'|'压缩后首请求'|'模型切换'|'回合内后续'|'起点未知';
type Bucket = {label:Phase; requests:number; input:number; cached:number; uncached:number; drops:number};
function addPhase(rows:Bucket[], label:Phase, input:number, cached:number, drops:number, requests=1) {
  let row = rows.find(r=>r.label===label);
  if (!row) {
    row = {label,requests:0,input:0,cached:0,uncached:0,drops:0};
    rows.push(row);
  }
  row.requests += requests;
  row.input += input;
  row.cached += cached;
  row.uncached += input-cached;
  row.drops += drops;
  if (!row.requests) rows.splice(rows.indexOf(row),1);
}

// One timeline per rollout. Missing headers and forked histories cannot prove a cold start.
export class UsageTimeline {
  private last: {at:number; model:string; rate:number|undefined}|undefined;
  private compacted = false;
  constructor(private fresh = false) {}

  compact() { this.compacted = true; }

  classify(index:number, start:number, at:number, model:string, input:number, cached:number) {
    const prior = this.last;
    const gap = prior ? (index ? at : start) - prior.at : -1;
    const rate = input ? cached / input : undefined;
    const known = prior && model !== 'unknown' && prior.model !== 'unknown';
    let label:Phase;
    if (this.compacted) label = '压缩后首请求';
    else if (!prior) label = this.fresh ? '新会话首请求' : '起点未知';
    else if (gap < 0) label = '起点未知';
    else if (known && prior.model !== model) label = '模型切换';
    else if (!index && gap >= idleMs) label = '闲置后恢复';
    else label = index ? '回合内后续' : '短间隔续聊';
    const drop = !!(known && prior.model === model && !this.compacted && gap >= 0 && gap < idleMs &&
      prior.rate !== undefined && rate !== undefined && prior.rate - rate > 0.300000001);
    this.compacted = this.fresh = false;
    this.last = {at,model,rate};
    return {label,drop};
  }
}

export function requestStats() {
  return {first:0, firstCached:0, largeFirst:0, large:0, drops:0, retries:0, afterRetry:0,
    errors:0, restricted:0, largeOutputs:0, readRuns:0, peak:0, peakAt:0};
}

export class RequestCost {
  readonly stats = requestStats();
  readonly phases:Bucket[] = [];
  private adjacent: {at:number; input:number; cached:number; label:Phase; drops:number}|undefined;
  private retryPending = false;
  private streak = 0;

  // A compaction record can follow its usage receipt immediately. Adjacency alone
  // cannot establish the purpose of the request, so keep this category descriptive.
  nextRecord(compactionAt?:number) {
    const prev = this.adjacent;
    this.adjacent = undefined;
    if (!prev || compactionAt===undefined || compactionAt < prev.at || compactionAt-prev.at >= 1000) return;
    addPhase(this.phases,prev.label,-prev.input,-prev.cached,-prev.drops,-1);
    addPhase(this.phases,'压缩前相邻请求',prev.input,prev.cached,0);
    this.stats.drops -= prev.drops;
  }

  request(index:number, input:number, cached:number, read:boolean, at:number, phase:ReturnType<UsageTimeline['classify']>) {
    const s = this.stats;
    const fresh = input - cached;
    if (!index) {
      s.first = fresh;
      s.firstCached = cached;
      if (fresh > 50000) s.largeFirst++;
    }
    if (fresh > 20000) s.large++;
    if (fresh > s.peak) { s.peak = fresh; s.peakAt = index + 1; }
    const drops = Number(phase.drop);
    addPhase(this.phases,phase.label,input,cached,drops);
    this.adjacent = {at,input,cached,label:phase.label,drops};
    s.drops += drops;
    if (this.retryPending) s.afterRetry += fresh;
    this.retryPending = false;
    this.streak = read ? this.streak + 1 : 0;
    if (this.streak === 3) s.readRuns++;
  }

  event(type:string, message:unknown) {
    const text = typeof message === 'string' ? message : '';
    const restricted = /["']code["']\s*:\s*["']codex_byok_restricted_by_api_credit_promo["']/.test(text);
    if (restricted) this.stats.restricted = 1;
    if (type === 'stream_error' || type === 'error' || restricted) this.stats.errors = 1;
    if (type === 'stream_error' && /retry|reconnect|重试|重连/i.test(text)) {
      this.stats.retries++;
      this.retryPending = true;
    }
  }
}

type Sample = {end:number; input:number; cached:number; requests:number; contexts:number; reads:number;
  diagnostics:ReturnType<typeof requestStats>; phases:Bucket[]; overlap:ReturnType<typeof overlapStats>};

export function summarizeCosts(items:Sample[]) {
  const totals = requestStats(), overlap = overlapStats();
  const phases:Bucket[] = [];
  let withoutRead = 0;
  for (const t of items) {
    for (const row of t.phases) addPhase(phases,row.label,row.input,row.cached,row.drops,row.requests);
    if (t.contexts && !t.reads) withoutRead++;
    for (const k of Object.keys(overlap) as (keyof typeof overlap)[]) overlap[k] += t.overlap[k];
    for (const k of Object.keys(totals) as (keyof typeof totals)[]) {
      if (k !== 'peak' && k !== 'peakAt') totals[k] += t.diagnostics[k];
    }
  }
  const high = items.map(t=>({label:new Date(t.end+8*3600000).toISOString().slice(5,19).replace('T',' '),
    requests:t.requests, reads:t.reads, uncached:t.input-t.cached, firstPhase:t.phases[0]?.label, ...t.diagnostics}))
    .sort((a,b)=>b.uncached-a.uncached).slice(0,20);
  const {peak,peakAt,...counts} = totals;
  return {counts,phases,overlap,withoutRead,high};
}
