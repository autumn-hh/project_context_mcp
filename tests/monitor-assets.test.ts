import { expect, it, vi } from "vitest";
import { UI_HTML, UI_JS } from "../src/ui/assets.js";
import { MONITOR_CSS, MONITOR_JS } from "../src/ui/monitor-assets.js";

it("keeps an accessible heading without repeating the active navigation label", () => {
  const headings = UI_HTML.match(/<h1\b[^>]*>/g) ?? [];
  expect(headings).toHaveLength(5);
  const primary = UI_HTML.match(/<nav class="view-tabs"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "";
  expect([...primary.matchAll(/data-view="(\w+)"/g)].map(m => m[1])).toEqual(["task", "portrait", "knowledge", "monitor"]);
  expect(UI_HTML).not.toContain('id="context-view"');
  expect(UI_HTML.match(/id="team-review-share"/g)).toHaveLength(1);
  expect(UI_HTML).toMatch(/<dialog id="connection-dialog"[\s\S]*?id="connection-save"[\s\S]*?<\/dialog>/);
  expect(UI_HTML).toContain('aria-controls="context-drawer"');
  for (const heading of headings) expect(heading).toContain('class="sr-only"');
});

it("remembers the knowledge section and keeps only one workspace visible", () => {
  const views = Object.fromEntries(["knowledge-nav", "rules-view", "team-view", "task-view", "portrait-view", "monitor-view"].map(id => [id, {hidden:true}]));
  const inserted: string[] = [];
  const document = {
    getElementById:(id:string) => views[id], querySelectorAll:() => [],
    querySelector:(selector:string) => ({querySelector:() => null, insertBefore:() => inserted.push(selector)}),
  };
  const source = UI_JS.slice(UI_JS.indexOf("var knowledgeView ="), UI_JS.indexOf("async function fetchJson(path"));
  const change = new Function("els", "document", "location", "state", "refreshMonitor", "loadConnectionStatus", "loadTeamShares", "loadTaskView", source + "return switchView;")(
    {"open-context":{}}, document, {href:"http://localhost/"}, {rulesLoaded:true}, vi.fn(), async () => {}, vi.fn(), vi.fn());
  change("knowledge");
  expect(views["rules-view"]?.hidden).toBe(false);
  change("team");
  change("task");
  expect(views["knowledge-nav"]?.hidden).toBe(true);
  change("knowledge");
  expect(inserted).toEqual(["#knowledge-nav", "#knowledge-nav", ".task-toolbar-actions", "#knowledge-nav"]);
  expect(Object.keys(views).filter(id => !views[id]?.hidden)).toEqual(["knowledge-nav", "team-view"]);
});

it("prefills from the selected task and preserves a draft on reopening", () => {
  const input = {value:"", focus:vi.fn()};
  const select = {value:""};
  const open = new Function("document", "els", "state", "projectById", UI_JS.slice(UI_JS.indexOf("function openContext()"), UI_JS.indexOf("async function previewContext()")) + "return openContext;")(
    {querySelector:() => null, getElementById:() => ({hidden:false})},
    {"context-task":input, "context-project":select, "context-drawer":{showModal:vi.fn()}},
    {selectedTaskId:"a", taskDetailCache:{key:"a",task:{goal:"original",projectId:"p"}}}, () => true);
  open();
  expect([input.value,select.value]).toEqual(["original","p"]);
  input.value = "draft";
  open();
  expect(input.value).toBe("draft");
});

it("shows a baseline for zero and a gap for missing samples", () => {
  const host = {replaceChildren:vi.fn()};
  const element = () => ({style:{setProperty:vi.fn()}, append:vi.fn(), setAttribute:vi.fn(), replaceChildren:vi.fn()});
  const render = new Function('document','element','formatDate', MONITOR_JS +
    ' drawMonitorTrend = function() {}; renderToolRanking = function() {}; monitorTable = function() {}; return renderMonitor;')(
    {getElementById:(id:string)=>id==='mon-metrics'?host:element()}, element, String);
  const sample = {calls:1,failed:0,queries:1,repeats:0,contexts:1,tokens:0,p95:12,compact:1};
  render({summary:sample,trend:[{calls:0,queries:0,contexts:0},sample],tools:[{tool:'project_context',calls:1}],recent:[]});
  const cards = host.replaceChildren.mock.calls[0]!;
  expect(cards).toHaveLength(5);
  const bars = cards[3].append.mock.calls[0][3].append.mock.calls;
  expect(bars[0][0].style.height).toBe('0');
  expect(bars[1][0].title).toContain('0%');
  expect(bars[1][0].style.height).not.toBe('0');
});

it("renders estimated window and budget limits and clears missing snapshots", () => {
  const host = { hidden:true, append:vi.fn(), replaceChildren:vi.fn() };
  const render = new Function("document", "element", "projectById", "formatDate", MONITOR_JS + "return renderSession;")(
    {getElementById:()=>host}, (_tag:string,_cls:string,value:string)=>value, ()=>({name:"demo"}), String);
  render({source:"codex",sampledAt:222,windowTokens:20000,usedTokens:18000,remainingTokens:2000,
    originalLimit:6000,adjustedLimit:1500,requestedTokens:1000,tokens:700,compactions:0});
  expect(host.hidden).toBe(false);
  expect(host.append.mock.calls[0]!.join(" ")).toMatch(/10.0%.*上限.*→.*组装约 700 Token.*demo.*Codex.*222.*压缩 0 次/);
  render(null);
  expect(host.hidden).toBe(true);
  expect(host.replaceChildren).toHaveBeenCalledTimes(2);
});

it("renders ranked feedback without treating missing cost as zero", () => {
  const host = {hidden:false, textContent:""};
  const table = vi.fn();
  const render = new Function("document", "formatDate", "table", MONITOR_JS + "monitorTable = table; return renderFeedback;")(
    {getElementById:()=>host}, String, table);
  render({tasks:1, zeroHitTasks:1, firstCoverage:0, cumulativeCoverage:0, mrr:0, recallAt5:0, recallAt10:0, tokensPerHit:null,
    samples:[{at:2,firstHits:0,changed:3,firstRank:null,laterHits:0,misses:3,contexts:1,tokensPerHit:null}]});
  expect(host.textContent).toMatch(/首次覆盖 0.0%.*MRR 0.000.*零命中 1\/1.*Token —/);
  expect(table.mock.calls[0]![2]).toEqual([["2","0/3",null,0,3,1,"—"]]);
  render({tasks:0});
  expect(host.hidden).toBe(true);
});

it("highlights failures, missed warnings and slow tools with enough observations", () => {
  const tips = new Function(MONITOR_JS + " return monitorTips;")();
  expect(tips({}, {}, [])).toEqual([]);
  expect(tips({}, {}, [], {budgets:[],feedback:{tasks:0,excluded:2}})[0]).toMatch(/等待.*已排除 2/);
  expect(tips({}, {}, [], {budgets:[],feedback:{tasks:0,excluded:2,exclusions:{missingContext:2},unlinkedCompletions:1}}).join(' '))
    .toMatch(/关联任务可评 0\/2.*时段内无关联组装 2.*1 次完成调用缺少任务标识/);
  const feedback = {tasks:1,changed:3,firstHits:1,laterHits:1,misses:1,contexts:2,repeats:1,tokens:159,memories:4};
  expect(tips({}, {}, [], {budgets:[],feedback})[0]).toMatch(/覆盖 1\/3.*补齐 1.*未覆盖 1.*159 Token.*4 条/);
  const reuseTip = (requests: number, hits: number, savedTokens: number) =>
    tips({}, {}, [], {budgets:[],reuse:{requests,hits,files:2,savedTokens}})[0];
  expect(reuseTip(0,0,-11)).toContain("净增加约 11 Token");
  expect(reuseTip(2,1,19)).toContain("命中 1/2 次（50%），复用 2 条，计入时段内快照开销后响应净减少约 19 Token");
  expect(reuseTip(1,0,0)).toContain("持平");
  const lines = tips({p95:100,failed:1,omittedWarnings:2,repeats:3,same:1,changed:0,unknown:2},
    {sameContexts:1,sameTokens:450},[{tool:"rare",calls:1,p95:999},{tool:"open",failed:1,calls:8,p95:500}]).join('');
  expect(lines).toMatch(/open × 1.*遗漏 2 条警告.*open 500 ms.*相同 1，变化 0，未知 2.*450 Token/);
  expect(lines).not.toContain('rare');
});

it("labels measured phases, budget groups and linked tasks only when observed", () => {
  const tips = new Function(MONITOR_JS + " return monitorTips;")();
  expect(tips({}, {}, [], { budgets: [], timedCalls: 0, linkedQueries: 0 })).toEqual([]);
  const lines = tips({}, {}, [], { timedCalls: 3, slowest: { tool: "project_context", ms: 170, phase: {stage:"ready", ms:152.34} },
    budgets: [{source:"manual",calls:4,cuts:2},{source:"session",calls:2,cuts:0}], linkedQueries:5,linkedTasks:3,contextTasks:2 });
  expect(lines.join(" ")).toMatch(/索引准备 152.3 ms.*手动 2\/4.*窗口调整 0\/2.*5 次检索关联到 3 个任务，其中 2 个成功组装/);
});

it("uses paired budgets and only known usage samples on the dashboard", () => {
  const element = (_tag?:string,_cls?:string,text?:string) => ({text,style:{setProperty:vi.fn()}, append:vi.fn(), setAttribute:vi.fn(), replaceChildren:vi.fn()});
  const metrics = element(), quality = element();
  const render = new Function('document','element','formatDate', MONITOR_JS +
    ' drawMonitorTrend = renderToolRanking = renderRecent = function() {}; return renderMonitor;')(
    {getElementById:(id:string)=>id==='mon-metrics'?metrics:id==='mon-quality'?quality:element()}, element, String);
  render({summary:{calls:10,failed:0,queries:8,same:2,contexts:4,tokens:900},quality:{first:4,complete:3},
    efficiency:{tokenSamples:3,budgetUsed:200,budgetTotal:500,budgetSamples:1,cutSamples:2,cuts:0},trend:[{calls:10}],tools:[],recent:[]});
  const values = (host:ReturnType<typeof element>)=>host.replaceChildren.mock.calls[0]!.map(card=>card.append.mock.calls[0][1].text);
  expect(values(metrics).slice(2)).toEqual(['75.0%','25.0%','300']);
  expect(values(quality).slice(0,3)).toEqual(['0.0%','—','40.0%']);
});

it('renders the retained file ranking separately from the actual response using text nodes', () => {
  const labels: string[] = [];
  const element = (_tag:string,_class:string,text?:string) => {
    if (text) labels.push(text);
    return {append:vi.fn()};
  };
  const render = new Function('element', MONITOR_JS+' return renderSnapshot;')(element);
  const result = {files:[],reuse:{order:[1]},warnings:['example']};
  render({append:vi.fn()},{snapshot:{request:{task:'demo'},result,rankedFiles:[{path:'a.ts',line:8,excerpt:'<example>'}]}});
  expect(labels).toEqual(expect.arrayContaining(['demo','1 · a.ts L8','<example>',JSON.stringify(result,null,2)]));
  expect(labels).not.toContain('检索诊断');
  const retrieval = {initialFiles:0,addedFiles:3,scopeRejected:2,scopeRecovered:1,selectedMemories:4};
  render({append:vi.fn()},{snapshot:{request:{task:'demo'},result,retrieval}});
  expect(labels).toEqual(expect.arrayContaining(['检索诊断','候选文件 · 首次命中 0 · 补检新增 3',
    '项目记忆 · 作用域过滤 2 · 补检恢复 1 · 预算裁剪前入选 4']));
});

it("filters recent calls without counting a failed search as empty", () => {
  const table = vi.fn();
  const filter = {value:'empty'};
  const rows = [{tool:'project_search',failed:true,returned:0},{tool:'project_context',returned:0},{tool:'task_start',returned:0}];
  const render = new Function('document','table','rows','projectById','formatDate',MONITOR_JS +
    ' monitorRecent=rows; monitorTable=table; return renderRecent;')({getElementById:(id:string)=>id==='mon-filter'?filter:{}},table,rows,()=>null,String);
  render();
  expect(table.mock.calls[0]![2]).toHaveLength(1);
  expect(table.mock.calls[0]![2][0][2]).toBe('project_context');
  filter.value='failed';
  render();
  expect(table.mock.calls[1]![2][0][2]).toBe('project_search');
  filter.value='context';
  render();
  expect(table.mock.calls[2]![2].map((row:string[])=>row[2])).toEqual(['project_context']);
});

it("sorts latency without changing the call order", () => {
  const tools = Array.from({length:6}, (_,i) => ({tool:"tool"+i,calls:6-i,p95:i*10}));
  const render = vi.fn();
  new Function("document", "render", "tools", MONITOR_JS +
    " monitorTools=tools; monitorTable=render; renderToolRanking();")(
    {getElementById:()=>({value:"p95"})},render,tools);
  expect(render.mock.calls[0]![2][0][0]).toBe("tool5");
  expect(tools[0]!.tool).toBe("tool0");
});


it("inherits the workspace theme without a monitor-specific switch", () => {
  expect(UI_HTML).not.toContain('id="mon-theme"');
  expect(MONITOR_JS).not.toContain("monitor.theme");
  expect(MONITOR_CSS).not.toContain("data-theme");
});

it("handles Escape in native and fallback fullscreen modes", async () => {
  const handlers = new Map();
  const classes = new Set<string>();
  const panel = {dataset:{},classList:{contains:classes.has.bind(classes),add:classes.add.bind(classes),remove:classes.delete.bind(classes)}};
  const button = {setAttribute:vi.fn(),onclick:vi.fn()};
  const doc = {getElementById:(id:string)=>id==='monitor-view'?panel:id==='mon-full'?button:{},
    addEventListener:(name:string,fn:unknown)=>handlers.set(name,fn)};
  new Function('document', MONITOR_JS + '\nbindMonitor();')(doc);
  await button.onclick();
  expect(classes.has('mon-expanded')).toBe(true);
  handlers.get('keydown')({key:'Escape'});
  expect(classes.size).toBe(0);
  const exitFullscreen = vi.fn().mockResolvedValue(undefined);
  Object.assign(doc, {fullscreenElement:panel, exitFullscreen});
  handlers.get('keydown')({key:'Escape'});
  expect(exitFullscreen).toHaveBeenCalledOnce();
  expect(button.setAttribute).toHaveBeenLastCalledWith('aria-pressed','false');
});

it("exposes the local monitor and cancels stale reads when filters or views change", async () => {
  expect(UI_HTML).toContain('data-view="monitor"');
  expect(() => new Function(UI_JS)).not.toThrow();
  const view = { hidden: false };
  const project = { value: "" };
  const message = { hidden: true, textContent: "" };
  const elements = new Map<string, unknown>([
    ["monitor-view", view], ["mon-project", project], ["mon-hours", { value: "24" }],
    ["mon-auto", { checked: true }], ["mon-status", {}], ["mon-content", {}], ["mon-message", message],
    ["mon-usage", {}], ["mon-usage-summary", {}], ["mon-usage-body", {}], ["mon-usage-group", {}], ["mon-usage-table", {replaceChildren:vi.fn()}],
  ]);
  let resolveFirst!: (value: unknown) => void;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  const fetchJson = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce({ enabled: true, summary: { calls: 0 } }).mockRejectedValue(new Error("offline"));
  const schedule = vi.fn().mockReturnValue(123);
  const cancel = vi.fn();
  const refresh = new Function("document", "fetchJson", "formatDate", "setTimeout", "clearTimeout", MONITOR_JS + "\nreturn refreshMonitor;")(
    { getElementById: (id: string) => elements.get(id) }, fetchJson, () => "now", schedule, cancel,
  );
  const oldRead = refresh();
  project.value = "p1";
  await refresh();
  expect(fetchJson.mock.calls[0]![1].signal.aborted).toBe(true);
  expect(fetchJson.mock.calls[1]![0]).toBe("/api/monitor?hours=24&projectId=p1");
  expect(fetchJson.mock.calls[2]![0]).toBe("/api/monitor/usage?hours=24&projectId=p1");
  expect(fetchJson.mock.calls[2]![1].signal).toBe(fetchJson.mock.calls[1]![1].signal);
  expect(elements.get("mon-usage-summary")).toMatchObject({textContent:"用量读取失败"});
  resolveFirst({ summary: { calls: 5 } });
  await oldRead;
  expect(message.textContent).toContain("暂无记录");
  expect(schedule).toHaveBeenCalledExactlyOnceWith(refresh, 15000);
  view.hidden = true;
  await refresh();
  expect(cancel).toHaveBeenLastCalledWith(123);
  expect(fetchJson).toHaveBeenCalledTimes(3);
});

it("shows Codex usage per completed turn, switches groups and clears stale totals", () => {
  const group = {value:"comparison",onchange:vi.fn()};
  const summary = {textContent:""};
  const body = {hidden:true};
  const elements = new Map<string,unknown>([["mon-usage",{}],["mon-usage-group",group],["mon-usage-summary",summary],
    ["mon-usage-body",body],["mon-usage-table",{replaceChildren:vi.fn()}]]);
  const table = vi.fn();
  const render = new Function("document","table",MONITOR_JS+"monitorTable=table; return renderUsage;")(
    {getElementById:(id:string)=>elements.get(id)},table);
  const total = {input:100,cached:40,output:7,requests:5,turns:2,contexts:1,reads:2,requeries:3,cost:null};
  render({enabled:true,partial:true,total,assisted:total,other:{...total,input:0,cached:0,turns:0},models:[{...total,label:"model A",cost:.000123}]});
  expect(summary.textContent).toContain("每回合未缓存输入 30 Token · 缓存命中 40.0%");
  expect(summary.textContent).toContain("估算费用 — · 部分样本");
  expect(table.mock.calls[0]![2][2]).toContain("—");
  group.value="models";
  group.onchange();
  expect(table.mock.calls[1]![2][1]).toEqual(["model A","2","5","100","40.0%","60","30","7","1","2","3","$0.000123"]);
  const period = {textContent:"",hidden:true};
  elements.set("mon-usage-period",period);
  group.value="periods";
  render({enabled:true,partial:true,total,assisted:total,recheckedTurns:1,baseline:{total:{...total,input:160},assistedTurns:1,recheckedTurns:0,crossing:2}});
  expect(table.mock.calls[2]![2][0]).toEqual(["本期","2","5","30","12","40.0%","50.0% (1/2)","4","—","—"]);
  expect(period.textContent).toContain("-50.0%");
  expect(period.textContent).toContain("日志采样不完整");
  const matched = {groups:1,currentTurns:1,previousTurns:2,currentPerTurn:30,previousPerTurn:20,currentPerRequest:10,previousPerRequest:8};
  const baseline = {total:{...total,input:160},assistedTurns:1,recheckedTurns:0,crossing:2,matched};
  render({enabled:true,partial:true,total,assisted:total,recheckedTurns:1,baseline});
  expect(period.textContent).toContain("本期 1/2、前期 2/2");
  expect(period.textContent).toContain("+50.0%");
  expect(period.textContent).toContain("+25.0%");
  expect(period.textContent).toContain("日志采样不完整");
  expect(table.mock.calls[3]![2]).toEqual(table.mock.calls[2]![2]);
  matched.previousPerTurn = matched.previousPerRequest = 0;
  render({enabled:true,total,assisted:total,baseline});
  expect(period.textContent).toContain("基数为零");
  expect(period.textContent).not.toContain("%");
  matched.groups = 0;
  render({enabled:true,total,assisted:total,baseline});
  expect(period.textContent).toContain("暂无法比较");
  expect(period.textContent).not.toContain("%");
  render({enabled:true,total,assisted:total,recheckedTurns:0,baseline:{total:{turns:0}}});
  expect(period.textContent).toContain("暂无法比较");
  const adaptive = {quality:"仅供参考",groups:1,minTurns:5,currentTurns:5,previousTurns:6,extendedGroups:1,historyHours:48,
    previousPerTurn:60,currentPerTurn:30,previousPerRequest:12,currentPerRequest:10,previousRequestsPerTurn:5,currentRequestsPerTurn:3};
  const sample = {enabled:true,total:{...total,turns:5,readRequests:2,consecutiveReads:1},assisted:total,baseline:{total:{turns:0},adaptive},
    workloads:[{label:"无工具调用",turns:5,uncached:60,median:10,p75:15,p90:20}],
    activity:[{label:"文件读取",requests:2,uncached:30}]};
  render(sample);
  expect(period.textContent).toContain("最长回看 48 小时");
  expect(period.textContent).toContain("5.00 → 3.00");
  expect(period.textContent).toContain("-50.0%");
  render({...sample,baseline:{...baseline,adaptive:{...adaptive,groups:0,quality:"样本不足"}}});
  expect(period.textContent).toContain("样本不足");
  expect(period.textContent).not.toContain("%");
  group.value="workloads";
  group.onchange();
  expect(table.mock.calls.at(-1)![2][0]).toEqual(["无工具调用","5","60","12","10","15","20"]);
  group.value="activity";
  group.onchange();
  expect(table.mock.calls.at(-1)![2][0]).toEqual(["文件读取","2","30","50.0%","15"]);
  expect(period.textContent).toContain("关联 2 次请求（含混合活动），其中 1 次");
  const diagnostics={counts:{first:45,largeFirst:0,large:0,drops:1,retries:0,afterRetry:0,largeOutputs:0,readRuns:1},
    high:[],withoutRead:1,missingUsage:2,missingRestricted:1,overlap:{verifiedReads:2,unknownReads:3,excerptReads:1,readLines:5,overlapLines:2,readTokens:10,overlapTokens:4}};
  group.value="diagnostics";
  render({...sample,diagnostics});
  expect(period.textContent).toContain("首请求未缓存输入 45，后续 15");
  expect(summary.textContent).toContain("BYOK 限制 1 个");
  group.value="overlap";
  group.onchange();
  expect(table.mock.calls.at(-1)![2][0]).toEqual(["2","3","1","5","2","10","4","6","40.0%"]);
  group.value="phases";
  render({...sample,diagnostics:{...diagnostics,phases:[{label:'闲置后恢复',requests:2,input:60,cached:30,uncached:30,drops:0}]}});
  expect(table.mock.calls.at(-1)![2][0]).toEqual(['闲置后恢复','2','60','50.0%','30','50.0%','0']);
  render({enabled:true,total:{turns:0}});
  expect(body.hidden).toBe(true);
  expect(summary.textContent).toContain("没有符合条件");
});
