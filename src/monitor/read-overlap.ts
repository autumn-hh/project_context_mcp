import { sha256 } from '../shared/ids.js';
import { estimateTokens } from '../context/context-service.js';

export function overlapStats() {
  return { verifiedReads:0, unknownReads:0, excerptReads:0, readLines:0, overlapLines:0, readTokens:0, overlapTokens:0,
    noContext:0, noExcerpt:0, edited:0, ambiguous:0, missingOutput:0, truncated:0,
    ranges:0, rankedRanges:0, repeatedRanges:0, batchedCalls:0 };
}

type Read = { path:string; start:number; limit:number };
function decode(value:string) {
  try { return JSON.parse(value); } catch { return undefined; }
}
function pathKey(value:unknown) {
  if (typeof value !== 'string' || value.length > 1024) return;
  const path = value.replaceAll('\\','/').replace(/^\.\//,'');
  if (!path || /[:$*?\r\n,\[\]]/.test(path) || path.split('/').some(s=>!s || s==='.' || s==='..')) return;
  return sha256(path);
}

// Only single commands with an unambiguous line mapping. Never execute logged input.
function range(name:string, raw:string):Read|undefined {
  const args = decode(raw);
  if (args?.workdir || args?.cwd) return;
  if (name === 'read_file') {
    const path = pathKey(args?.file_path ?? args?.path);
    const start = args?.offset ?? 1, limit = args?.limit ?? 4096;
    if (path && (!args.mode || args.mode === 'slice') && Number.isSafeInteger(start) && start>0 && Number.isSafeInteger(limit) && limit>0)
      return {path,start,limit};
    return;
  }
  let cmd = args?.cmd ?? args?.command ?? raw;
  if (typeof cmd !== 'string') return;
  if (name === 'exec') {
    const literal = cmd.match(/\bcmd\s*:\s*("(?:[^"\\]|\\.)*"|'[^'\\]*'|\x60[^\x60\\$]*\x60)\s*(?=[,}])/);
    if (!literal || /workdir|\bcwd\b|\bexec_command\b[\s\S]*\bexec_command\b/.test(cmd)) return;
    cmd = literal[1]!.startsWith('"') ? decode(literal[1]!) : literal[1]!.slice(1,-1);
    if (typeof cmd !== 'string') return;
  }
  const match = cmd.trim().match(/^(?:cat|Get-Content(?:\s+-(?:Literal)?Path)?)\s+(?:'([^']+)'|"([^"]+)"|([^\s;|&<>]+))(?:\s+-(?:TotalCount|First)\s+(\d+)|\s*\|\s*Select-Object\s+(?:-Index\s+\((\d+)\.\.(\d+)\)|(?:-Skip\s+(\d+)\s+)?-First\s+(\d+)))?$/i);
  if (!match) return;
  const path = pathKey(match[1] ?? match[2] ?? match[3]);
  const start = Number(match[5] ?? match[7] ?? 0)+1;
  const limit = match[6] ? Number(match[6])-start+2 : Number(match[4] ?? match[8] ?? 4096);
  if (path && Number.isSafeInteger(start) && Number.isSafeInteger(limit) && limit>0) return {path,start,limit};
}

// One instance per turn. Only aggregate counters are cached; hashes never leave this object.
export class ReadOverlap {
  readonly stats = overlapStats();
  private readonly lines = new Map<string,string>();
  private readonly pending = new Map<string,Read|'context'>();
  private active = false;
  private absent:'noContext'|'edited'|'noExcerpt' = 'noContext';
  private readonly ranked = new Set<string>();
  private readonly requested = new Set<string>();

  // A requested range is only intent. It never establishes that bytes were returned.
  private trackRanges(name:string, raw:string) {
    if (/\b(?:workdir|cwd)\b/i.test(raw)) return;
    const args = decode(raw);
    let cmd = args?.cmd ?? args?.command ?? raw;
    if (typeof cmd!=='string') return;
    if (name==='exec') {
      const literal = raw.match(/(?:\bcmd\s*:\s*|eval\(load\(['"][\w.-]+['"]\)\)\(\s*)([\x60'"])([^\r\n]*?)\1/);
      if (!literal || /\$\{/.test(literal[2]!)) return;
      cmd = literal[2]!;
    }
    let count=0;
    const parts = name==='read_file' ? [raw] : cmd.split(';',64);
    for (const part of parts) {
      if (name!=='read_file' && !/^\s*(?:Get-Content|cat)\b/i.test(part)) continue;
      const r = range(name==='read_file' ? name : 'shell',part);
      if (!r) continue;
      count++;
      this.stats.ranges++;
      if (this.ranked.has(r.path)) this.stats.rankedRanges++;
      const key = [r.path,r.start,r.limit].join(':');
      if (this.requested.has(key)) this.stats.repeatedRanges++;
      if (this.requested.size<4096) this.requested.add(key);
    }
    if (count>1) this.stats.batchedCalls++;
  }
  observe(p:any) {
    const id = p?.call_id;
    if (typeof id !== 'string' || !id || id.length>256) return;
    if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      const raw = p.arguments ?? p.input ?? '';
      if (typeof raw !== 'string') return;
      if (p.name==='apply_patch' || /\b(?:apply_patch|writeFileSync|writeFile|Set-Content|Add-Content|Out-File|write_text)\b/i.test(raw)) {
        this.lines.clear();
        this.pending.clear();
        this.requested.clear();
        this.absent='edited';
        return;
      }
      if (this.pending.size>=64 || raw.length>262144) return;
      if (/^(?:mcp__project_context__)?project_context$/.test(p.name) || (p.name==='exec' && /project_context(?:\s*\(|['"]\s*,)/.test(raw))) {
        this.active = true;
        this.pending.set(id,'context');
      } else if (this.active && (p.name==='read_file' || (['exec','exec_command','shell','shell_command'].includes(p.name) && /\b(?:Get-Content|cat|head|tail|readFileSync|readFile|read_text)\b/i.test(raw)))) {
        this.stats.unknownReads++;
        this.trackRanges(p.name,raw);
        if (!this.lines.size) { this.stats[this.absent]++; return; }
        const read = range(p.name,raw);
        if (!read) { this.stats.ambiguous++; return; }
        this.stats.missingOutput++;
        this.pending.set(id,read);
      }
      return;
    }
    if (p.type!=='function_call_output' && p.type!=='custom_tool_call_output') return;
    const op = this.pending.get(id);
    this.pending.delete(id);
    if (!op) return;
    const blocks = Array.isArray(p.output) ? p.output.slice(0,12).map((b:any)=>b?.text) : [p.output];
    if (op!=='context' && blocks.filter((s:unknown)=>typeof s==='string' && !/^Script completed\r?\nWall time [^\n]+\nOutput:\s*$/.test(s)).length>1) return;
    let truncated = false;
    for (const body of blocks) {
      if (typeof body !== 'string' || body.length>262144) continue;
      const value = decode(body.replace(/^Script completed\r?\nWall time [^\n]+\nOutput:\r?\n/,''));
      if (op === 'context') {
        let data = value?.structuredContent?.result ?? value?.result ?? value;
        if (Array.isArray(data) && data.length && data.every(f=>typeof f?.path==='string')) data={files:data};
        if (Array.isArray(data) && Array.isArray(data[3]) && data[3].every((f:any)=>typeof f?.path==='string')) data={files:data[3]};
        const pairs = Array.isArray(data) && Array.isArray(data[0]) && typeof data[1]==='string' && Array.isArray(data[3]) ? data[3] : undefined;
        if (pairs?.length && pairs.every((p:any)=>Array.isArray(p) && typeof p[0]==='string' && Number.isSafeInteger(p[1]))) {
          this.absent='noExcerpt';
          for (const [file] of pairs.slice(0,64)) {
            const key=pathKey(file);
            if (key) this.ranked.add(key);
          }
        }
        if (!Array.isArray(data?.files)) continue;
        this.absent='noExcerpt';
        const files = data.files.slice(0,64);
        if (new Set(files.map((f:any)=>f?.projectId)).size>1) continue;
        for (const file of files) {
          const path = pathKey(file?.path), e = file?.excerpt;
          if (path && this.ranked.size<4096) this.ranked.add(path);
          if (!path || file.partial || !Number.isSafeInteger(e?.startLine) || e.startLine<1 || typeof e.content !== 'string' || e.content.length>8192) continue;
          const lines = e.content.split(/\r?\n/);
          if (e.startLine+lines.length-1!==e.endLine || lines.length+this.lines.size>4096) continue;
          lines.forEach((line:string,i:number)=>this.lines.set(path+String(e.startLine+i),sha256(line)));
        }
      } else {
        const exit = value?.exit_code ?? value?.metadata?.exit_code;
        const output = exit===0 ? value?.output : body.match(/^(?:Chunk ID: [^\n]+\r?\n)?Wall time: [^\n]+\r?\nProcess exited with code 0\r?\nOutput:\r?\n([\s\S]*)$/)?.[1];
        if (/truncated output|tokens truncated/i.test(body)) { truncated=true; continue; }
        if (typeof output !== 'string' || !output) continue;
        const rows = output.replace(/\r?\n$/,'').split(/\r?\n/);
        if (rows.length>Math.min(op.limit,4096)) continue;
        this.stats.unknownReads--;
        this.stats.missingOutput--;
        this.stats.verifiedReads++;
        let matched = false;
        rows.forEach((line:string,i:number)=>{
          if (!line.trim()) return;
          const tokens = estimateTokens(line);
          this.stats.readLines++;
          this.stats.readTokens+=tokens;
          const prior = this.lines.get(op.path+String(op.start+i));
          if (prior && prior===sha256(line)) {
            matched = true;
            this.stats.overlapLines++;
            this.stats.overlapTokens+=tokens;
          }
        });
        if (matched) this.stats.excerptReads++;
        return;
      }
    }
    if (op!=='context' && truncated) { this.stats.missingOutput--; this.stats.truncated++; }
  }
}
