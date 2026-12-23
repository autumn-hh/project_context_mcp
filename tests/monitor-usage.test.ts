import { it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codexUsage, parseUsage } from '../src/monitor/usage.js';

const now = Date.parse('2026-12-15T04:00:00Z');
const event = (type:string, payload:unknown) => JSON.stringify({timestamp:new Date(now-1000),type,payload});
const usage = event('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:99999},
  last_token_usage:{input_tokens:100,cached_input_tokens:70,output_tokens:8,reasoning_output_tokens:5}}});
const lines = [event('event_msg',{type:'task_started',turn_id:'private-id'}),
  event('turn_context',{cwd:'/private-dir',model:'demo'}),usage,usage,
  event('response_item',{type:'custom_tool_call',name:'exec',input:'await tools.mcp__project_context__project_context({})'}),
  event('response_item',{type:'function_call',name:'exec_command',arguments:'Get-Content private-file'}),
  event('response_item',{type:'function_call',name:'project_search'}),
  event('event_msg',{type:'task_complete',turn_id:'private-id'})];

it('separates first input, cache drops, large outputs and explicit retry signals',()=>{
  const request = (n:number,input:number,cached:number)=>event('event_msg',{type:'token_count',info:{
    total_token_usage:{total_tokens:n},last_token_usage:{input_tokens:input,cached_input_tokens:cached,output_tokens:1}}});
  const retry = event('event_msg',{type:'stream_error',message:'Reconnecting 1/3'});
  const out = event('response_item',{type:'custom_tool_call_output',output:[{text:'x'.repeat(32001)}]});
  const scan = parseUsage([lines[0]!,lines[1]!,request(1,148977,0),request(2,150000,147000),out,retry,retry,
    request(3,160000,80000),request(3,160000,80000),lines[7]!]);
  expect(scan.items[0]?.diagnostics).toMatchObject({first:148977,firstCached:0,largeFirst:1,large:2,drops:1,
    peak:148977,peakAt:1,retries:2,afterRetry:80000,largeOutputs:1});
  expect(JSON.stringify(scan)).not.toContain('xxxxxxxx');
});

it('separates cold, resumed, compacted and switched requests without counting replayed usage',async()=>{
  const home=await mkdtemp(join(tmpdir(),'phases-'));
  try {
    const dir=join(home,'sessions','2026','12','15');
    await mkdir(dir,{recursive:true});
    const records:string[]=[];
    let time=now-3600000;
    const emit=(type:string,payload:unknown)=>records.push(JSON.stringify({timestamp:new Date(time),type,payload}));
    const start=(turn_id:string,model='demo')=>{
      emit('event_msg',{type:'task_started',turn_id});
      emit('turn_context',{model});
    };
    const end=(turn_id:string)=>emit('event_msg',{type:'task_complete',turn_id});
    const receipt=(total_tokens:number,cached_input_tokens:number,input_tokens=100)=>emit('event_msg',{type:'token_count',info:{
      total_token_usage:{total_tokens},last_token_usage:{input_tokens,cached_input_tokens,output_tokens:0}}});
    emit('session_meta',{id:'private',timestamp:new Date(time)});
    start('a'); receipt(100,90); end('a');
    time+=10_000;
    start('b'); receipt(100,90); receipt(200,0); receipt(300,95); end('b');
    time+=30*60_000;
    start('c'); receipt(400,0); receipt(500,90); end('c');
    start('d'); receipt(600,0); emit('compacted',{}); receipt(600,0,0); receipt(700,0,0); receipt(800,90); end('d');
    start('e','other'); receipt(900,0); end('e');
    emit('event_msg',{type:'context_compacted'});
    start('f','other'); receipt(1000,0); end('f');
    await writeFile(join(dir,'rollout-test.jsonl'),records.join('\n'));
    const {total,diagnostics}=await codexUsage(2,undefined,now,{CODEX_HOME:home});
    expect(total.requests).toBe(9);
    expect(diagnostics.counts.drops).toBe(1);
    expect(diagnostics.high.map(row=>row.firstPhase)).toEqual(expect.arrayContaining(['闲置后恢复','压缩前相邻请求','短间隔续聊']));
    expect(diagnostics.phases.reduce((n,p)=>n+p.uncached,0)).toBe(total.input-total.cached);
    expect(Object.fromEntries(diagnostics.phases.map(p=>[p.label,[p.requests,p.drops]]))).toEqual({
      新会话首请求:[1,0],短间隔续聊:[1,1],闲置后恢复:[1,0],压缩前相邻请求:[1,0],压缩后首请求:[2,0],模型切换:[1,0],回合内后续:[2,0]
    });
  } finally {await rm(home,{recursive:true,force:true});}
});

it('does not infer a new session or comparable cache rates from missing metadata or forks',()=>{
  for (const prefix of [[],[event('session_meta',{id:'f',forked_from_id:'parent'})],[event('session_meta',{id:'s',source:{subagent:{}}})]]) {
    const row=parseUsage([...prefix,lines[0]!,usage,usage.replace('99999','100001').replace(':70',':0'),lines[7]!]).items[0]!;
    expect(row.phases[0]?.label).toBe('起点未知');
    expect(row.diagnostics.drops).toBe(0);
  }
});

it('keeps unmetered provider errors outside usage totals and respects project filtering',async()=>{
  const home=await mkdtemp(join(tmpdir(),'failed-'));
  try {
    const dir=join(home,'sessions','2026','12','15');
    await mkdir(dir,{recursive:true});
    const failed=event('event_msg',{type:'task_complete',turn_id:'err',error:{message:
      JSON.stringify({error:{code:'codex_byok_restricted_by_api_credit_promo'}})}});
    const records=[...lines,event('event_msg',{type:'task_started',turn_id:'err'}),lines[1]!,failed];
    for (const f of ['a','b']) await writeFile(join(dir,'rollout-'+f+'.jsonl'),records.join('\n'));
    const result=await codexUsage(24,'/private-dir',now,{CODEX_HOME:home});
    expect(result.total.turns).toBe(1);
    expect(result.diagnostics).toMatchObject({missingUsage:1,missingRestricted:1,counts:{first:30},high:[{uncached:30}]});
    expect((await codexUsage(24,'/other',now,{CODEX_HOME:home})).diagnostics.missingUsage).toBe(0);
    expect(JSON.stringify(result)).not.toContain('private');
  } finally { await rm(home,{recursive:true,force:true}); }
});

it('matches wrapped tool outputs within a single turn and clears excerpts across edits',()=>{
  const call=(id:string,input:string)=>event('response_item',{call_id:id,type:'custom_tool_call',name:'exec',input});
  const output=(id:string,result:unknown)=>event('response_item',{call_id:id,type:'custom_tool_call_output',
    output:[{text:'Script completed\nWall time 0.2 seconds\nOutput:\n'+JSON.stringify(result)}]});
  const read='await tools.exec_command({cmd:"Get-Content src/a.ts"})';
  const result={exit_code:0,output:'const a = 1;\n'};
  const scan=parseUsage([...lines.slice(0,3),call('a','tools.mcp__project_context__project_context({})'),
    output('a',{files:[{path:'src/a.ts',excerpt:{startLine:1,endLine:1,content:'const a = 1;'}}]}),
    call('b',read),output('b',result),call('c','tools.apply_patch("edit")'),call('d',read),output('d',result),lines[7]!]);
  expect(scan.items[0]?.overlap).toMatchObject({verifiedReads:1,unknownReads:1,overlapLines:1});
});

it('skips unfinished, aborted and malformed samples',()=>{
  expect(parseUsage(lines.slice(0,-1)).items).toHaveLength(0);
  expect(parseUsage([...lines.slice(0,-1),event('event_msg',{type:'turn_aborted'}),lines.at(-1)!]).items).toHaveLength(0);
  expect(parseUsage(['{"type":"token_count"'])).toEqual({partial:true,items:[]});
});

it('groups complete turns once across forks and prices only known models',async()=>{
  const home = await mkdtemp(join(tmpdir(),'usage-'));
  try {
    const dir = join(home,'sessions','2026','12','15');
    await mkdir(dir,{recursive:true});
    for (const file of ['rollout-a.jsonl','rollout-b.jsonl']) await writeFile(join(dir,file),lines.join('\n'));
    const env = {CODEX_HOME:home};
    const result = await codexUsage(24,'/private-dir',now,env);
    expect(result.total).toMatchObject({turns:1,requests:1,input:100,cached:70,output:8,contexts:1,reads:1,requeries:1,cost:null});
    expect(result.assisted.input).toBe(100);
    expect(result.recheckedTurns).toBe(1);
    expect(result.days[0]?.label).toBe('2026-12-15');
    expect(JSON.stringify(result)).not.toContain('private');
    expect((await codexUsage(1,undefined,now,{...env,PROJECT_CONTEXT_MODEL_PRICES:'{"demo":[2,1,5]}'})).total.cost).toBe(170/1e6);
    expect((await codexUsage(1,'/other',now,env)).total.turns).toBe(0);
    expect((await codexUsage(1,undefined,now,{...env,PROJECT_CONTEXT_MONITOR:'0'})).total.turns).toBe(0);
  } finally { await rm(home,{recursive:true,force:true}); }
});

it('counts adjacent equal windows from one snapshot without leaking across the boundary',async()=>{
  const home = await mkdtemp(join(tmpdir(),'usage-period-'));
  try {
    const dir = join(home,'sessions','2026','12','15');
    await mkdir(dir,{recursive:true});
    const split = now-3600000;
    for (const [id,start,end] of [['a',split-1000,split],['b',split,now],['c',split-1000,split+1]] as const) {
      const content = lines.map((line,i)=>JSON.stringify({...JSON.parse(line),timestamp:new Date(i===lines.length-1?end:start)}).replace('private-id',id));
      await writeFile(join(dir,'rollout-'+id+'.jsonl'),content.join('\n'));
    }
    const data = await codexUsage(1,'/private-dir',now,{CODEX_HOME:home});
    expect(data.baseline).toMatchObject({total:{turns:1,cost:null,input:100},assistedTurns:1,recheckedTurns:1,crossing:1});
    expect(data.total.turns).toBe(1);
    expect(data.recheckedTurns).toBe(1);
    expect(data.turns).toHaveLength(1);
    expect((await codexUsage(1,'/other',now,{CODEX_HOME:home})).baseline.total).toMatchObject({turns:0,cost:null});
  } finally { await rm(home,{recursive:true,force:true}); }
});

it('keeps raw totals while matching only shared project and model pairs',async()=>{
  const home = await mkdtemp(join(tmpdir(),'usage-mix-'));
  try {
    const dir = join(home,'sessions','2026','12','15');
    await mkdir(dir,{recursive:true});
    async function sample(id:string, minutesAgo:number, cwd:string, model:string, ...inputs:number[]) {
      const timestamp = new Date(now-minutesAgo*60000);
      const record = (type:string,payload:unknown)=>JSON.stringify({timestamp,type,payload});
      let total_tokens = 0;
      const content = [record('event_msg',{type:'task_started',turn_id:id}),record('turn_context',{cwd,model}),
        ...inputs.map(input_tokens=>{
          total_tokens += input_tokens+10;
          return record('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens},
            last_token_usage:{input_tokens,cached_input_tokens:20,output_tokens:10}}});
        }),record('event_msg',{type:'task_complete',turn_id:id})];
      await writeFile(join(dir,'rollout-'+id+'.jsonl'),content.join('\n'));
    }
    await sample('a',90,'/private-a','demo',100,100);
    await sample('b',90,'/private-b','other',400);
    await sample('c',90,'/private-b','other',600);
    await sample('d',90,'/private-c','demo',900);
    await sample('e',10,'/private-a','demo',80);
    await sample('f',10,'/private-a','demo',120);
    await sample('g',10,'/private-b','other',200,200);
    await sample('h',10,'/private-c','other',800);
    const env = {CODEX_HOME:home};
    const data = await codexUsage(1,undefined,now,env);
    expect(data.total).toMatchObject({turns:4,requests:5,input:1400});
    expect(data.baseline.total).toMatchObject({turns:4,requests:5,input:2100});
    // At the current mix of two A turns and one B, prior uncached input is 2*160+480 over 2*2+1 requests.
    expect(data.baseline.matched).toMatchObject({groups:2,currentTurns:3,previousTurns:3,
      currentPerTurn:520/3,previousPerTurn:800/3,currentPerRequest:520/4,previousPerRequest:800/5});
    const unmatched = await codexUsage(1,'/private-c',now,env);
    expect(unmatched.baseline.matched).toMatchObject({groups:0,currentTurns:0,previousTurns:0,
      currentPerTurn:null,previousPerTurn:null,currentPerRequest:null,previousPerRequest:null});
    expect(JSON.stringify(data)).not.toContain('private');
  } finally { await rm(home,{recursive:true,force:true}); }
});

it('extends sparse historical groups only within the same project, model and tool band',async()=>{
  const home = await mkdtemp(join(tmpdir(),'usage-adaptive-'));
  try {
    const dir = join(home,'sessions','2026','12','15');
    await mkdir(dir,{recursive:true});
    const content:string[] = [];
    let total_tokens = 0;
    function add(cwd:string, count:number, minutesAgo:number, tools:number, uncached:number, model='demo', duration=0) {
      const timestamp = now-minutesAgo*60000;
      for (let i=0;i<count;i++) {
        const turn_id = 'private-'+content.length;
        const emit = (type:string,payload:unknown,at=timestamp)=>content.push(JSON.stringify({type,payload,timestamp:new Date(at)}));
        emit('event_msg',{type:'task_started',turn_id});
        emit('turn_context',{cwd,model});
        for (let j=0;j<tools;j++) emit('response_item',{type:'function_call',name:'read_file',arguments:'private-path'});
        total_tokens += uncached+30;
        emit('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens},
          last_token_usage:{input_tokens:uncached+20,cached_input_tokens:20,output_tokens:10}}});
        emit('event_msg',{type:'task_complete',turn_id},timestamp+duration*60000);
      }
    }
    const grow = '/private-grow', sparse = '/private-sparse';
    add(sparse,1,14*24*60+5,5,999);
    add(grow,5,210,1,999); // Stop extending as soon as five historical turns qualify.
    add(grow,3,150,5,200);
    add(sparse,1,121,5,999,'demo',2); // Crosses a historical window boundary.
    add(grow,2,90,1,100);
    add(sparse,4,90,5,200);
    add(sparse,5,90,0,999);
    add(sparse,5,90,6,999);
    add(sparse,5,90,5,999,'other');
    add(grow,5,10,1,80);
    add(sparse,5,10,5,100);
    add(sparse,4,10,6,100);
    await writeFile(join(dir,'rollout-adaptive.jsonl'),content.join('\n'));
    const env = {CODEX_HOME:home};
    const data = await codexUsage(1,undefined,now,env);
    expect(data.total.turns).toBe(14);
    expect(data.baseline.total.turns).toBe(21);
    expect(data.baseline.adaptive).toMatchObject({minTurns:5,groups:1,extendedGroups:1,excludedTurns:9,historyHours:2,
      currentTurns:5,previousTurns:5,currentPerTurn:80,previousPerTurn:160,currentPerRequest:80,previousPerRequest:160});
    expect(data.workloads).toHaveLength(2);
    expect(data.workloads).toContainEqual(expect.objectContaining({turns:10,uncached:900,median:90,p75:100,p90:100}));
    expect(data.activity).toEqual([{label:'文件读取',requests:14,uncached:1300}]);
    expect(JSON.stringify(data)).not.toContain('private');
    const insufficient = await codexUsage(1,sparse,now,env);
    expect(insufficient.baseline.adaptive).toMatchObject({groups:0,excludedTurns:9,quality:'样本不足',
      currentPerTurn:null,previousPerTurn:null,currentPerRequest:null,previousPerRequest:null});
  } finally { await rm(home,{recursive:true,force:true}); }
});

it('counts each request once even with mixed tools or repeated usage events',()=>{
  const next = (total:number)=>usage.replace('99999',String(total));
  const result = parseUsage([...lines.slice(0,5),usage,next(100100),lines[5]!,lines[6]!,next(100200),lines[7]!]);
  expect(result.items[0]).toMatchObject({requests:3,calls:3,input:300,cached:210,activity:{
    '未观察到工具':{requests:1,uncached:30},'上下文组装':{requests:1,uncached:30},'多类工具':{requests:1,uncached:30}
  }});
});
it('splits tool activities without storing commands or double counting mixed requests',()=>{
  const cases = [
    ['spawn_agent','','多代理协作'], ['exec','[IO.File]::ReadAllText(path)','文件读取'],
    ['exec_command','npm run typecheck','测试与检查'], ['exec','await tools.exec_command({cmd:"npm run build"})','构建与依赖'],
    ['shell_command','git status','Git 操作'], ['exec','tools.apply_patch("git status")','代码修改'],
    ['exec_command','rg needle','本地搜索'], ['mcp__project_context__task_start','','项目与任务管理'],
    ['exec',"pc('memory_candidates',{})",'记忆管理'], ['write_stdin','','进程等待'],
    ['exec_command','pwd','其他终端命令'], ['mcp__demo__get','','其他 MCP'], ['exec','text(1)','脚本执行'],
    ['unknown','','其他工具'], ['exec_command','git status && npm test','多类工具'],
  ] as const;
  const events = cases.flatMap(([name,input],i)=>[
    event('response_item',{type:'function_call',name,arguments:input+' private-path'}),
    usage.replace('99999',String(100000+i)),
  ]);
  const row = parseUsage([lines[0]!,...events,lines[7]!]).items[0]!;
  expect(row.requests).toBe(cases.length);
  for (const [,,label] of cases) expect(row.activity[label]).toEqual({label,requests:1,uncached:30});
  expect(Object.values(row.activity).reduce((sum,a)=>sum+a.uncached,0)).toBe(row.input-row.cached);
  expect(JSON.stringify(row)).not.toContain('private-path');
});

it('groups post-context reads by request and breaks streaks on idle requests',()=>{
  const next = (total:number)=>usage.replace('99999',String(total));
  const read = lines[5]!;
  const result = parseUsage([...lines.slice(0,4),read,lines[4]!,next(100000),read,read,next(100001),
    next(100001),read,lines[6]!,next(100002),next(100003),read,next(100004),lines[7]!]);
  expect(result.items[0]).toMatchObject({reads:4,readRequests:3,consecutiveReads:1});
});

it.each([
  ['exec_command','rg ReadAllText src',0], ['exec','tools.apply_patch("+ ReadAllText")',0],
  ['exec','tools.apply_patch("+ Get-Content a; cat b; readFileSync(a)")',0],
  ['shell','git rev-parse HEAD',0], ['shell','git log | head -n 3',0],
  ['shell','git log | head --lines=5 | cat -n',0], ['shell','cat > file <<EOF\ncat a\nEOF',0],
  ['exec','function readFile(name) {}',0], ['shell',{cmd:['bash','-lc','cat a']},1],
  ['shell','pwsh -Command "Get-Content a; Get-Content b"',2],
  ['exec',"await eval(load('run'))(`$a=Get-Content a; Get-Content b`)",2],
  ['exec',"await eval(load('run'))(load('base')+String.raw`Path(p).read_text()`)",1],
  ['exec',"store('payload',`Get-Content a`)",0],
  ['shell','echo "Get-Content a; cat b"',0], ['shell','Get-Content a',1],
  ['exec_command',JSON.stringify({cmd:'Get-Content a; Get-Content b'}),2],
  ['shell',{command:['bash','-c','cat a && cat b']},2],
  ['shell_command',{args:['cat','a']},1], ['exec','tools.exec_command({cmd:"cat a; head b"})',2],
  ['exec','tools.apply_patch("+ cat b"); tools.exec_command({cmd:"cat a"})',1],
  ['exec','fs.readFileSync(path); await fs.readFile(path)',2],
  ['shell',"python -c 'Path(p).read_text()'",1], ['shell','[IO.File]::ReadAllBytes(p)',1],
] as const)('counts visible operations in %s %j', (name,input,reads)=>{
  const call = event('response_item',{type:'function_call',name,arguments:input});
  const next = usage.replace('99999','100000');
  const row = parseUsage([...lines.slice(0,5),call,usage,next,next,lines[7]!]).items[0]!;
  expect(row).toMatchObject({reads,readRequests:reads ? 1 : 0,consecutiveReads:0,requests:2});
});
