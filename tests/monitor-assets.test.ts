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

it("highlights failures, missed warnings and slow tools with enough observations", () => {
  const tips = new Function(MONITOR_JS + " return monitorTips;")();
  expect(tips({}, {}, [])).toEqual([]);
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
  ]);
  let resolveFirst!: (value: unknown) => void;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  const fetchJson = vi.fn().mockReturnValueOnce(first).mockResolvedValue({ enabled: true, summary: { calls: 0 } });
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
  resolveFirst({ summary: { calls: 5 } });
  await oldRead;
  expect(message.textContent).toContain("暂无记录");
  expect(schedule).toHaveBeenCalledExactlyOnceWith(refresh, 15000);
  view.hidden = true;
  await refresh();
  expect(cancel).toHaveBeenLastCalledWith(123);
  expect(fetchJson).toHaveBeenCalledTimes(2);
});
