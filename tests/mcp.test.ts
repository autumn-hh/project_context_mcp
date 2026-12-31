import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createMcpServer } from "../src/mcp/server.js";
import { createCompactReader } from '../src/mcp/compact-client.js';
import { startUiServer } from "../src/ui/server.js";
import { measureCall } from "../src/monitor/capture.js";
import { readCalls } from "../src/monitor/store.js";
import { estimateTokens } from '../src/context/context-service.js';
import { readRecovery } from '../src/context/window-watch.js';
import { ProjectContextApp } from "../src/core/app.js";

const execFileAsync = promisify(execFile);

describe("Project Context MCP", () => {
  let tempRoot: string;
  let projectRoot: string;
  let previousEnvironment: Record<string, string | undefined>;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "project-context-mcp-test-"));
    projectRoot = join(tempRoot, "project");
    await mkdir(join(projectRoot, "docs"), { recursive: true });
    await writeFile(join(projectRoot, "README.md"), "# Project\n", "utf8");
    await writeFile(join(projectRoot, "docs", "adr.md"), "# ADR\n", "utf8");
    await execFileAsync("git", ["init"], { cwd: projectRoot });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: projectRoot });
    await execFileAsync("git", ["config", "user.name", "MCP Test"], { cwd: projectRoot });
    await execFileAsync("git", ["add", "."], { cwd: projectRoot });
    await execFileAsync("git", ["commit", "-m", "baseline"], { cwd: projectRoot });
    await writeFile(join(projectRoot, "README.md"), "# Project\n\nDecision: memory must remain local.\n", "utf8");
    await writeFile(join(projectRoot, "docs", "adr.md"), "# ADR\n\nConstraint: exports must be authorized.\n", "utf8");
    previousEnvironment = {
      CODEX_HOME: process.env.CODEX_HOME,
      PROJECT_CONTEXT_HOME: process.env.PROJECT_CONTEXT_HOME,
      PROJECT_CONTEXT_ALLOWED_ROOTS: process.env.PROJECT_CONTEXT_ALLOWED_ROOTS,
      PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS: process.env.PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS,
      PROJECT_CONTEXT_TEST_PASSPHRASE: process.env.PROJECT_CONTEXT_TEST_PASSPHRASE,
    };
    process.env.PROJECT_CONTEXT_HOME = join(tempRoot, "memory");
    process.env.PROJECT_CONTEXT_ALLOWED_ROOTS = tempRoot;
    process.env.PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS = tempRoot;
    process.env.PROJECT_CONTEXT_TEST_PASSPHRASE = "test-only-mcp-passphrase";
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });

  it('creates Git projects once and refuses collisions, changed requests and invalid paths',async()=>{
    const server=createMcpServer(),client=new Client({name:'create',version:'1'});
    const [a,b]=InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b),client.connect(a)]);
    const params={mode:'create',name:'demo',requestId:'wb:demo:1'};
    const open=async(args:Record<string,unknown>)=>object(await call(client,'project_open',args));
    try {
      const first=await open(params);
      const root=join(tempRoot,'demo');
      expect(first.rootPath).toBe(root);
      expect((await execFileAsync('git',['status','--porcelain'],{cwd:root})).stdout).toBe('');
      await writeFile(join(root,'test.txt'),'user work');
      expect((await open(params)).id).toBe(first.id);
      expect((await open({root})).id).toBe(first.id);
      for(const args of [{name:'other'},{initializeGit:false},{root},{requestId:'other'},
        ...['project','../external','NUL.txt','a/b','a:b','example.'].map(name=>({name,requestId:'bad'}))]){
        expect((await client.callTool({name:'project_open',arguments:{...params,...args}})).isError).toBe(true);
      }
      expect(await readFile(join(root,'test.txt'),'utf8')).toBe('user work');
      const plain=await open({...params,name:'plain',requestId:'plain',initializeGit:false});
      await expect(readFile(join(String(plain.rootPath),'.git','HEAD'))).rejects.toMatchObject({code:'ENOENT'});
    }finally{await client.close();await server.close();}
  });

  it('reports local tool calls through the authenticated monitor without exposing arguments', async () => {
    const server = createMcpServer();
    const client = new Client({ name: 'monitor-test', version: '1' });
    const [a,b] = InMemoryTransport.createLinkedPair();
    const ui = await startUiServer({ openBrowser: false, monitor: true });
    const previous = process.env.PROJECT_CONTEXT_MONITOR;
    try {
      expect(new URL(ui.launchUrl).searchParams.get('view')).toBe('monitor');
      process.env.PROJECT_CONTEXT_MONITOR = '1';
      await Promise.all([server.connect(b), client.connect(a)]);
      const projectId = object(await call(client, 'project_open', { root: projectRoot, mode:'fresh' })).id;
      const stages = readCalls(join(tempRoot, 'memory'), 0).find(e => e.tool === 'project_open')?.trace?.stages;
      expect(stages).toMatchObject({lease:expect.any(Number),scan:expect.any(Number),
        finalize:expect.any(Number),vcs:expect.any(Number),serialize:expect.any(Number)});
      const query = 'privatequerymarkertest';
      for (let i = 0; i < 2; i++) await call(client, 'project_search', { projectId, query });
      const compact = object(await call(client, 'project_context', { projectId, task: query, format: 'compact' }));
      const error = await client.callTool({name:'project_context', arguments:{projectId,task:query,format:'full',intent:'debug'}});
      expect(error.isError).toBe(true);
      await expect(measureCall('project_list', {}, () => { throw new Error(query); })).rejects.toThrow(query);
      process.env.PROJECT_CONTEXT_MONITOR = '0';
      await call(client, 'project_list', {});
      const headers = {Origin: ui.url, 'X-Project-Context-UI': '1', 'Content-Type':'application/json'};
      const url = ui.url + '/api/monitor';
      expect((await fetch(url, {headers})).status).toBe(401);
      const token = new URLSearchParams(new URL(ui.launchUrl).hash.slice(1)).get('token');
      const session = await fetch(ui.url + '/api/session', {method:'POST', headers, body:JSON.stringify({token})});
      const cookie = session.headers.get('set-cookie')!.split(';')[0]!;
      const read = (suffix = '') => fetch(url + suffix, {headers:{...headers, cookie}});
      const report = await (await read()).json();
      expect(report.summary).toMatchObject({calls:6, failed:2, queries:4, repeats:1, contexts:1, compact:1,
        tokens:object(compact.budget).usedTokens});
      expect(JSON.stringify(report)).not.toMatch(/privatequerymarkertest|fingerprint|README/);
      expect((await (await read('?hours=1&projectId=' + projectId)).json()).summary.calls).toBe(5);
      expect((await read('?hours=2')).status).toBe(400);
      const details = (options: object, authenticated = true) => fetch(url+'/details', {
        method:'POST', headers:authenticated ? {...headers,cookie} : headers, body:JSON.stringify({projectId,...options}),
      });
      expect((await details({enabled:true},false)).status).toBe(401);
      expect((await details({id:'bad'})).status).toBe(400);
      process.env.PROJECT_CONTEXT_MONITOR = '1';
      expect((await (await details({enabled:true})).json()).expires).toBeGreaterThan(Date.now());
      const actual = await call(client,'project_context',{projectId,task:query,format:'compact'});
      const updated = await (await read()).json();
      expect(JSON.stringify(updated)).not.toContain(query);
      const id = updated.recent.find((row:{detailId?:string})=>row.detailId)?.detailId;
      expect(id).toBeTruthy();
      const captured = await (await details({id})).json();
      expect(captured.detail.snapshot.result).toEqual(actual);
      expect(captured.detail.snapshot.request.task).toBe(query);
      expect(await (await details({enabled:false,id})).json()).toEqual({expires:null,detail:null});
      process.env.CODEX_HOME = tempRoot;
      expect((await read('/usage?hours=2')).status).toBe(400);
      expect(await (await read('/usage?hours=1&projectId=' + projectId)).json()).toMatchObject({total:{turns:0,cost:null}});
    } finally {
      if (previous === undefined) delete process.env.PROJECT_CONTEXT_MONITOR;
      else process.env.PROJECT_CONTEXT_MONITOR = previous;
      await client.close();
      await server.close();
      await ui.close();
    }
  });

  it('uses the current thread bookmark before more recent tasks and honors explicit IDs', async () => {
    process.env.CODEX_HOME = tempRoot;
    const dir = join(tempRoot,'sessions','2025','01','02');
    await mkdir(dir,{recursive:true});
    const prefix = new Date(2025,0,2,12).getTime().toString(16).padStart(12,'0');
    const threadId = prefix.slice(0,8)+'-'+prefix.slice(8)+'-7000-8000-000000000001';
    const file = join(dir,'rollout-date-'+threadId+'.jsonl');
    await writeFile(file,JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',payload:{
      type:'token_count',info:{model_context_window:100000,last_token_usage:{total_tokens:97000}}}}));
    const server = createMcpServer();
    const client = new Client({name:'codex-mcp-client',version:'1'});
    const [a,b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b),client.connect(a)]);
    try {
      const projectId = String(object(await call(client,'project_open',{root:projectRoot})).id);
      const start = await client.callTool({name:'task_start',arguments:{projectId,goal:'First'},_meta:{threadId}});
      const first = object(start.structuredContent?.result).id;
      await expect.poll(async () => (await readRecovery(join(tempRoot,'memory'),projectId,threadId))?.taskId).toBe(first);
      for (let i=0;i<4;i++) await call(client,'task_start',{projectId,goal:'Later '+i});
      const other = object(await call(client,'task_start',{projectId,goal:'Latest'})).id;
      await writeFile(file,JSON.stringify({timestamp:new Date().toISOString(),type:'compacted'}));
      const recover = async (task:string) => {
        const r = await client.callTool({name:'project_context',arguments:{projectId,task,format:'compact'},_meta:{threadId}});
        return array(object(r.structuredContent?.result).evidence).map(object).filter(x=>x.kind==='active').map(x=>x.id);
      };
      expect(await recover('继续')).toEqual([first]);
      expect(await recover('继续推进')).toEqual([first]);
      expect(await recover('继续 '+other)).toEqual([other]);
    } finally { await client.close(); await server.close(); }
  });

  it('reuses ranked files only with a retained baseline and refreshes edits at the same line', async () => {
    const server = createMcpServer();
    const client = new Client({name:'reuse-test',version:'1'});
    const [a,b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b),client.connect(a)]);
    try {
      for (let i=0;i<6;i++) await writeFile(join(projectRoot,'billing'+i+'.md'),'# billing ledger');
      const projectId = object(await call(client,'project_open',{root:projectRoot})).id;
      const args = {projectId,task:'billing ledger',format:'compact',budgetTokens:2000};
      const read = async (reuse:string,threadId='one') => {
        const response = await client.callTool({name:'project_context',arguments:{...args,reuse},_meta:{threadId}});
        const result = object(response.structuredContent?.result);
        expect(object(result.budget).usedTokens).toBe(estimateTokens(JSON.stringify(result)));
        return result;
      };
      const first = await read('start');
      const id = String(object(first.reuse).id);
      const same = await read(id);
      expect(same.files).toEqual([]);
      expect(object(same.reuse).order).toEqual(array(first.files).map((_,i)=>i+1));
      expect(same.warnings).toEqual(first.warnings);
      expect(same.evidence).toEqual(first.evidence);
      expect(object(same.budget).usedTokens).toBeLessThan(Number(object(first.budget).usedTokens));
      expect((await read(id,'two')).files).toEqual(first.files);
      expect((await read('missing')).files).toEqual(first.files);
      await writeFile(join(projectRoot,'billing1.md'),'# billing ledger updated');
      await call(client,'project_index',{projectId});
      const edited = await read(String(object(same.reuse).id));
      expect(edited.files).toEqual([expect.objectContaining({path:'billing1.md'})]);
      const rebuilt = array(object(edited.reuse).order).map(n=>Number(n)>0 ? array(first.files)[Number(n)-1] : array(edited.files)[-Number(n)-1]);
      const plain = object(await call(client,'project_context',args));
      expect(plain.reuse).toBeUndefined();
      expect(rebuilt).toEqual(plain.files);
      const reader = createCompactReader(client);
      const query = {...args,projectId:String(projectId)};
      const initial = await reader(query);
      initial.files.length = 0;
      const repeat = await reader(query);
      expect(repeat.files).toEqual(plain.files);
      expect(object(repeat.budget).usedTokens).toBeLessThan(Number(object(initial.budget).usedTokens));
      expect((await reader({...query,task:'unmatchedxyz'})).files).not.toEqual(plain.files);
      if (process.env.PROJECT_CONTEXT_MONITOR !== '0') {
        const events = readCalls(join(tempRoot,'memory'),0).filter(e=>e.tool==='project_context');
        expect(events.some(e=>(e.trace?.reuseSavedTokens ?? 0)<0)).toBe(true);
        expect(events.some(e=>e.trace?.reuseFiles===repeat.files.length && (e.trace?.reuseSavedTokens ?? 0)>0)).toBe(true);
      }
    } finally { await client.close(); await server.close(); }
  });

  it('puts cross-project evidence first and preserves the full context contract', async () => {
    const server = createMcpServer();
    const client = new Client({ name: 'compact-test', version: '1' });
    const [a,b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b),client.connect(a)]);
    const ids: string[] = [];
    try {
      const task = 'locker deployment';
      for (const side of ['web','api']) {
        const root = join(tempRoot,side);
        await mkdir(root);
        await writeFile(join(root,side+'-deploy.md'), '# locker deployment guide');
        ids.push(String(object(await call(client,'project_open',{root})).id));
      }
      const projectId = ids[0]!;
      const taskId = object(await call(client,'task_start',{projectId, goal:'locker release'})).id;
      const page = object(await call(client,'task_query',{projectId}));
      expect(object(array(page.items)[0]).activity).toBeDefined();
      await call(client,'task_checkpoint',{projectId,taskId,summary:'locker rollout',next:[],
        acceptance:[{criterion:'backup',status:'passed',evidence:'verified'}]});
      await call(client,'task_complete',{projectId,taskId});
      if (process.env.PROJECT_CONTEXT_MONITOR !== '0') {
        const event = readCalls(join(tempRoot, 'memory'), 0).find(e => e.tool === 'task_complete');
        expect(event?.trace?.stages).toMatchObject({flush:expect.any(Number),finish:expect.any(Number),serialize:expect.any(Number)});
      }
      const args = {projectId, task, relatedProjectIds:ids, budgetTokens:1200};
      const result = object(await call(client,'project_context',args));
      expect(object(result.budget).requestedTokens).toBe(1200);
      expect(object(result.budget).automatic).not.toBe(true);
      expect(estimateTokens(JSON.stringify(result))).toBeLessThanOrEqual(1200);
      expect(result.projects).toEqual(ids);
      expect(result.intent).toBe('release');
      expect(result.evidence).toContainEqual(expect.objectContaining({id:taskId,projectId}));
      for (const length of [450,650]) for (const side of ['web','api']) {
        expect(JSON.stringify({result}).slice(0,length)).toContain(side+'-deploy.md');
      }
      expect(object(await call(client,'project_context',args)).metrics).toMatchObject({calls:2});
      const chinese = {...args, task:'物品柜前后端生产更新 部署路径及发布包'};
      const cn = object(await call(client,'project_context',chinese));
      expect(cn.intent).toBe('release');
      expect(array(cn.files).map(f=>object(f).path)).toEqual(['web-deploy.md','api-deploy.md']);
      expect(cn.evidence).not.toContainEqual(expect.objectContaining({id:taskId}));
      const resumed = object(await call(client,'project_context',{...args,task:'继续 '+taskId}));
      expect(resumed.intent).toBe('resume');
      expect(resumed.evidence).toContainEqual(expect.objectContaining({projectId,id:taskId,summary:'locker rollout'}));
      const scoped = object(await call(client,'project_context',{...args,task:'排查部署失败'}));
      expect(scoped.intent).toBe('debug');
      expect(scoped.evidence).not.toContainEqual(expect.objectContaining({id:taskId}));
      await writeFile(join(tempRoot,'web','仓库盘点七章操作说明.md'),'仓库盘点');
      await writeFile(join(tempRoot,'web','teacher-deployment.md'),'部署路径及发布包');
      await call(client,'project_open',{root:join(tempRoot,'web')});
      const topical = object(await call(client,'project_context',{
        projectId,task:'仓库盘点Word七章前后端生产更新 部署路径及发布包',format:'compact',
      }));
      expect(object(array(topical.files)[0]).path).toBe('仓库盘点七章操作说明.md');
      const automatic = object(topical.budget);
      const low = await client.callTool({name:'project_context',arguments:{projectId,task,format:'compact'},
        _meta:{'project-context/sessionWindow':{windowTokens:100000,usedTokens:97000,sampledAt:Date.now()}}});
      expect(low.structuredContent?.result).toMatchObject({budget:{requestedTokens:500,
        session:{source:'client',remainingTokens:3000,adjustedLimit:500}}});
      expect(automatic.session).toBeUndefined();
      const first = object(await call(client,'task_start',{projectId,goal:'Restore previous progress on task_query'}));
      await call(client,'task_checkpoint',{projectId,taskId:first.id,summary:'Saved progress',next:['Verify build']});
      await call(client,'task_start',{projectId,goal:'Other active work'});
      const resumeTask = async (task:string) => array(object(await call(client,'project_context',{
        projectId,task,format:'compact',
      })).evidence).map(object).filter(e=>e.kind==='active');
      expect(await resumeTask('继续昨天的任务')).toContainEqual(expect.objectContaining({id:first.id,next:['Verify build']}));
      const lookup = object(await call(client,'project_context',{projectId,task:'查看 task_query 的实现',format:'compact'}));
      expect(lookup.intent).not.toBe('resume');
      expect(await resumeTask('继续 task_query 优化')).toEqual([expect.objectContaining({id:first.id,next:['Verify build']})]);
      expect(await resumeTask('继续 '+first.id)).toEqual([expect.objectContaining({id:first.id,summary:'Saved progress'})]);
      await call(client,'task_cancel',{projectId,taskId:first.id});
      expect(await resumeTask('继续 '+first.id)).toEqual([]);
      expect(automatic.automatic).toBe(true);
      expect(automatic.usedTokens).toBe(estimateTokens(JSON.stringify(topical)));
      expect(automatic.usedTokens).toBeLessThanOrEqual(Number(automatic.requestedTokens));
      const small = object(await call(client,'project_context',{...args,budgetTokens:500,intent:'impact'}));
      expect(object(small.budget).requestedTokens).toBe(500);
      expect(object(small.budget).automatic).not.toBe(true);
      expect(small.intent).toBe('impact');
      expect(estimateTokens(JSON.stringify(small))).toBeLessThanOrEqual(500);
      expect(object(small.budget).usedTokens).toBe(estimateTokens(JSON.stringify(small)));
      const full = object(await call(client,'project_context',{projectId,task}));
      expect(full).toHaveProperty('relevant');
      expect(object(full.budget).requestedTokens).toBe(3000);
      expect(object(full.budget).automatic).not.toBe(true);
      expect(JSON.stringify(full)).not.toContain('api-deploy.md');
      await call(client,'project_watch',{action:'stop', projectId});
      const app = await ProjectContextApp.create();
      try {
        const db = app.projects.projectDatabase(projectId);
        try { db.prepare("UPDATE index_runs SET errors_json = '[{}]' WHERE status='completed'").run(); }
        finally { db.close(); }
      } finally { app.close(); }
      const partial = object(await call(client,'project_context',{projectId,task,format:'compact'}));
      expect(JSON.stringify(partial.warnings)).toContain('completed with errors');
      expect(JSON.stringify(partial.warnings)).toContain('Tracking unavailable');
      await call(client,'project_open',{root:join(tempRoot,'web'),mode:'verify'});
      expect((await client.callTool({name:'project_context',arguments:{...args,relatedProjectIds:['missing']}})).isError).toBe(true);
    } finally {
      for (const projectId of ids) await client.callTool({name:'project_watch',arguments:{action:'stop',projectId}});
      await client.close();
      await server.close();
    }
  });

  it('isolates code before ranking and returns only locations to a model', async () => {
    const server = createMcpServer();
    const client = new Client({name:'workbench',version:'1'});
    const [a,b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a),client.connect(b)]);
    try {
      expect(await call(client,'project_build_info',{})).toMatchObject({
        name:'project-context-mcp', version:client.getServerVersion()?.version,
        capabilities:{codeOnlySearch:true,modelView:true,verifyContent:true,expectedRevision:true,
          memoryLookup:true,idempotentMemoryWrite:true},
      });
      const search = (await client.listTools()).tools.find(t => t.name === 'project_search');
      expect(search?.inputSchema.properties).toMatchObject({codeOnly:{type:'boolean'},view:{enum:['full','model']}});
      await writeFile(join(projectRoot,'billing.ts'),'export function billingRoute() { return "privateBody"; }');
      await writeFile(join(projectRoot,'guide.md'),'请核对网关运维记录。');
      const projectId = object(await call(client,'project_open',{root:projectRoot,mode:'fresh'})).id;
      const args = {projectId,query:'billingRoute'};
      const before = array(await call(client,'project_search',{...args,codeOnly:true}));
      expect(before).toContainEqual(expect.objectContaining({kind:'chunk',content:expect.stringContaining('privateBody')}));
      expect(before).toContainEqual(expect.objectContaining({kind:'symbol'}));
      await call(client,'memory_remember',{projectId,type:'decision',title:'billingRoute',
        content:'billingRoute privateDecisionXYZ',sourceKind:'user',status:'active'});
      expect(await call(client,'project_search',args)).toContainEqual(expect.objectContaining({kind:'memory'}));
      expect(await call(client,'project_search',{...args,codeOnly:true,view:'full'})).toEqual(before);
      expect(await call(client,'project_search',{projectId,query:'privateDecisionXYZ',codeOnly:true})).toEqual([]);
      const memoryOnly = await client.callTool({name:'project_search',arguments:{projectId,query:'privateDecisionXYZ',view:'model'}});
      expect(memoryOnly.structuredContent?.result).toEqual([]);
      expect(JSON.stringify(memoryOnly)).not.toContain('privateDecisionXYZ');
      const fuzzy = await call(client,'project_search',{projectId,query:'网关运维',view:'model'});
      expect(fuzzy).toEqual([{projectId,kind:'chunk',source:'guide.md',startLine:1,related:false,matchType:'approximate'}]);
      for (const flags of [{},{codeOnly:true},{codeOnly:false}]) {
        const reply = await client.callTool({name:'project_search',arguments:{...args,...flags,view:'model'}});
        expect(reply.structuredContent?.result).toEqual(before.map(row => ({
          projectId,kind:object(row).kind,source:'billing.ts',startLine:1,related:false,
        })));
        expect(JSON.stringify(reply)).not.toMatch(/privateBody|privateDecisionXYZ|billingRoute/);
      }
    } finally { await client.close(); await server.close(); }
  });

  it("executes all tools and exposes structured outputs, resources, and prompts", async () => {
    const server = createMcpServer();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(55);
      for (const path of ['README.md', 'README.en.md', 'docs/project-introduction.md']) {
        const readme = await readFile(path, 'utf8');
        const heading = /^## MCP (?:工具|Tools).*$/m.exec(readme);
        expect(heading, path + ' must contain a tool section').not.toBeNull();
        const section = readme.slice(heading!.index + heading![0].length).split(/^## /m)[0]!;
        const documented = [...section.matchAll(/`((?:storage|project|memory|user_memory|task|sync)_[a-z_]+)`/g)].map(match => match[1]);
        expect([...new Set(documented)].sort(), path + ' tool inventory').toEqual(tools.tools.map(tool => tool.name).sort());
        const claimedCount = (heading![0] + section).match(/(?:MCP (?:工具|Tools)\s*[（(]|项目当前提供\s*)(\d+)/u);
        expect(claimedCount, path + ' must declare its tool count').not.toBeNull();
        expect(Number(claimedCount![1]), path + ' declared tool count').toBe(tools.tools.length);
      }
      expect(tools.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["project_backup_remote", "project_restore_remote"]));
      expect(tools.tools.every((tool) => tool.outputSchema !== undefined)).toBe(true);

      await call(client, "storage_status", {});
      let sawManagedIndexProgress = false;
      const openResult = await client.callTool({ name: "project_open", arguments: { root: projectRoot, mode:'fresh' } }, undefined, {
        onprogress: () => {
          sawManagedIndexProgress = true;
        },
      });
      const opened = object(openResult.structuredContent).result;
      const projectId = object(opened).id as string;
      expect(sawManagedIndexProgress).toBe(true);
      expect(object(object(opened).managedIndex).generatedCandidates).toHaveLength(2);
      expect(object(opened).watch).toMatchObject({ projectId, debounceMs: 300, pending: false });
      await mkdir(join(projectRoot, "src"), { recursive: true });
      await writeFile(join(projectRoot, "src", "managed.ts"), "export const managedRefresh = 'fresh managed search';\n", "utf8");
      const located = object(await call(client, "project_find_files", { projectId, query: "managed.ts", limit: 1 }));
      expect(located.files).toMatchObject([{ path: "src/managed.ts", ranges: [{ startLine: 1 }] }]);
      const managedSearch = array(await call(client, "project_search", { projectId, query: "fresh managed search" }));
      expect(managedSearch).not.toHaveLength(0);
      await call(client, "project_list", {});
      await call(client, "project_update", { projectId, name: "MCP Project" });
      await call(client, "project_watch", { action: "start", projectId, initialIndex: false, debounceMs: 100 });
      expect(array(await call(client, "project_watch", { action: "list" }))).toHaveLength(1);
      // Drain any late filesystem events before the maintenance portion of this test.
      await call(client, "project_search", { projectId, query: "fresh managed search" });
      await call(client, "project_watch", { action: "stop", projectId });
      const usage = object(await call(client, "project_storage", { projectId }));
      expect(usage.databaseBytes).toBeGreaterThan(0);
      expect(object(usage.policy).enabled).toBe(true);
      expect(object(await call(client, "project_cleanup", { projectId })).dryRun).toBe(true);
      const unconfirmed = await client.callTool({ name: "project_cleanup", arguments: { projectId, dryRun: false } });
      expect(unconfirmed.isError).toBe(true);
      expect(object(await call(client, "project_cleanup", { projectId, dryRun: false, confirmProjectId: projectId })).vacuumCompleted).toBe(true);
      // Saved process logs, error text and per-run details stay out of MCP responses.
      const cleaned = object(await call(client, "project_storage", { projectId }));
      expect(array(cleaned.cleanupHistory)[0]).toMatchObject({ trigger: "manual", detailCount: expect.any(Number) });
      expect(array(cleaned.cleanupHistory)[0]).not.toHaveProperty("details");
      expect(array(cleaned.recentIndexRuns).length).toBeGreaterThan(0);
      for (const run of array(cleaned.recentIndexRuns)) expect(run).not.toHaveProperty("processLog");
      expect(JSON.stringify(cleaned).length).toBeLessThan(15_000);
      expect(object(await call(client, "project_maintenance_configure", { projectId, enabled: false })).enabled).toBe(false);
      const indexed = await call(client, "project_index", { projectId });
      expect(object(indexed).errors).toHaveLength(0);
      await call(client, "project_search", { projectId, query: "memory local" });
      await call(client, "project_context", { projectId, task: "review local memory", budgetTokens: 1_000 });

      const event = {
        projectId, type: "decision", title: "Local memory", content: "Memory stays local.", sourceKind: "user",
        externalEventId: 'delivery-1',
      };
      const remembered = await call(client, "memory_remember", event);
      const memoryId = object(remembered).id as string;
      expect(object(await call(client, 'memory_remember', event)).id).toBe(memoryId);
      expect(await call(client, 'memory_lookup', {projectId, sourceKind:'user', externalEventId:'delivery-1'}))
        .toMatchObject({found:true, complete:true, memoryId});
      expect((await client.callTool({name:'memory_remember', arguments:{...event, content:'Changed'}})).isError).toBe(true);
      await call(client, "memory_list", { projectId, status: "active" });
      await call(client, "memory_update_status", { projectId, memoryId, status: "stale" });
      const userMemory = await call(client, "user_memory_remember", {
        type: "constraint", title: "Typecheck", content: "Run typecheck before tests.",
        sourceKind: "user", scopeLevel: "project", projectId,
      });
      await call(client, "user_memory_list", { status: "active" });
      await call(client, "user_memory_update_status", {
        memoryId: object(userMemory).id, status: "superseded",
      });
      const candidates = array(await call(client, "memory_candidates", { projectId }));
      expect(await call(client, 'memory_candidates', { projectId, offset: 1, limit: 1 })).toEqual(candidates.slice(1, 2));
      await call(client, "memory_candidate_accept", { projectId, candidateId: object(candidates[0]).id });
      await call(client, "memory_candidate_reject", { projectId, candidateId: object(candidates[1]).id });

      const startInput={projectId,goal:'Finish MCP contract tests',requestId:'wb:case1'};
      const started = await call(client, 'task_start', startInput);
      expect(await call(client,'task_start',startInput)).toEqual(started);
      expect((await client.callTool({name:'task_start',arguments:{...startInput,goal:'changed'}})).isError).toBe(true);
      const taskId = object(started).id as string;
      await call(client, "task_checkpoint", {
        projectId, taskId, summary: "In progress", completed: ["Tools"], next: ["Resources"],
        changedFiles: [], verification: [], blockers: [], risks: [],
      });
      await call(client, "task_list", { projectId, status: "in_progress" });
      const checkpointRetry = { projectId, taskId, summary: "Ready for resources", requestId: "mcp-checkpoint-1", acceptance:[{criterion:'Fixture contract',status:'passed',evidence:'test:mcp-fixture'}] };
      await call(client, "task_checkpoint", checkpointRetry);
      await call(client, "task_checkpoint", { ...checkpointRetry, requestId: "mcp-checkpoint-2", summary: "Newer progress" });
      const replayed = object(await call(client, "task_checkpoint", checkpointRetry));
      expect(object(replayed.checkpoint).summary).toBe("Newer progress");
      expect(object(object(await call(client,'task_start',startInput)).checkpoint).summary).toBe('Newer progress');
      expect(object(replayed.checkpoint).next).toEqual(['Resources']);
      const premature=await client.callTool({name:'task_complete',arguments:{projectId,taskId}});
      expect(premature.isError).toBe(true);
      const history = object(await call(client, "task_history", { projectId, taskId, limit: 2 }));
      expect(history.total).toBe(4);
      expect(array(history.items)).toHaveLength(2);
      expect(object(array(history.items)[0]).source).toBe("mcp");
      const taskPage = object(await call(client, "task_query", { projectId, q: "contract", status: "all", limit: 1 }));
      expect(taskPage.total).toBe(1);
      expect(object(array(taskPage.items)[0]).projectId).toBe(projectId);
      const matches=object(await call(client,'project_discover',{query:'contract'}));
      expect(array(matches.items)).toContainEqual(expect.objectContaining({projectId}));
      const conflict = await client.callTool({ name: "task_checkpoint", arguments: { ...checkpointRetry, summary: "Different request payload" } });
      expect(conflict.isError).toBe(true);
      expect(JSON.stringify(conflict.content)).toContain("TASK_REQUEST_CONFLICT");
      await call(client, "project_watch", { action: "start", projectId, initialIndex: false, debounceMs: 100 });
      await writeFile(join(projectRoot, "src", "completion.ts"), "export const finalRefresh = 'task completion refresh';\n", "utf8");
      await call(client,'task_checkpoint',{projectId,taskId,next:[]});
      for(const name of ['task_complete','task_cancel']) {
        const stale=await client.callTool({name,arguments:{projectId,taskId,expectedRevision:0}});
        expect(stale.isError).toBe(true);expect(JSON.stringify(stale.content)).toContain('TASK_UPDATE_CONFLICT');
      }
      await call(client, "task_complete", { projectId, taskId });
      const doneHistory=object(await call(client,'task_history',{projectId,taskId}));
      const reopening={projectId,taskId,reason:'required launch validation',requestId:'reopen-mcp',expectedRevision:object(array(doneHistory.items)[0]).sequence};
      await call(client,'task_reopen',reopening);
      await call(client,'task_checkpoint',{projectId,taskId,next:[],acceptance:[{criterion:'launch',status:'passed',evidence:'fixture:launch'}]});
      await call(client,'task_complete',{projectId,taskId});
      expect(object(await call(client,'task_reopen',reopening)).status).toBe('completed');
      const completionVerifier = await ProjectContextApp.create();
      try {
        expect(completionVerifier.search(projectId, "task completion refresh")).not.toHaveLength(0);
      } finally {
        completionVerifier.close();
      }
      const cancelled = await call(client, "task_start", { projectId, goal: "Cancel obsolete MCP work" });
      await call(client, "task_cancel", { projectId, taskId: object(cancelled).id });
      await call(client, "project_watch", { action: "stop", projectId });
      const healthReport = object(await call(client, "project_health", { projectId }));
      expect(object(healthReport.contentProtection)).toMatchObject({ skippedTotal: expect.any(Number), redactedTotal: expect.any(Number), skippedByReason: expect.any(Object) });
      expect(object(healthReport.lastIndexRun)).toMatchObject({ status: "completed", errorCount: 0 });
      expect(object(healthReport.lastIndexRun)).not.toHaveProperty("log_json");
      const doctor = object(await call(client, "project_doctor", { projectId, repair: false }));
      expect(object(doctor.contentProtection)).toMatchObject({ skippedTotal: expect.any(Number), redactedTotal: expect.any(Number) });
      const backup = join(tempRoot, "backup", "project.db");
      await call(client, "project_backup", { projectId, destination: backup });
      const restoredRoot = join(tempRoot, "restored");
      await mkdir(restoredRoot, { recursive: true });
      await call(client, "project_restore", { source: backup, root: restoredRoot });
      const encrypted = join(tempRoot, "backup", "project.pcmb");
      await call(client, "project_backup_encrypted", {
        projectId, destination: encrypted, passphraseEnv: "PROJECT_CONTEXT_TEST_PASSPHRASE",
      });
      const encryptedRoot = join(tempRoot, "restored-encrypted");
      await mkdir(encryptedRoot, { recursive: true });
      await call(client, "project_restore_encrypted", {
        source: encrypted, passphraseEnv: "PROJECT_CONTEXT_TEST_PASSPHRASE", root: encryptedRoot,
      });
      await call(client, "project_export", { projectId, outputDirectory: join(tempRoot, "export") });
      const relocated = join(tempRoot, "relocated");
      await mkdir(relocated, { recursive: true });
      await call(client, "project_relocate", { projectId, newRoot: relocated });
      await call(client, "project_archive", { projectId });
      await call(client, "project_list", { includeArchived: true });
      await call(client, "project_delete", { projectId, confirmProjectId: projectId, purge: false });
      await call(client, "project_archive", { projectId, archived: false });

      const templates = await client.listResourceTemplates();
      expect(templates.resourceTemplates).toHaveLength(4);
      const registry = await client.readResource({ uri: "project-context://projects" });
      expect(JSON.stringify(registry.contents)).toContain(projectId);
      const health = await client.readResource({ uri: `project-context://projects/${projectId}/health` });
      expect(JSON.stringify(health.contents)).toContain("schemaVersion");
      const prompts = await client.listPrompts();
      expect(prompts.prompts.map((prompt) => prompt.name)).toEqual(expect.arrayContaining([
        "resume-project-task", "review-memory-candidates",
      ]));
      const prompt = await client.getPrompt({ name: "resume-project-task", arguments: { projectId, task: "continue" } });
      expect(prompt.messages).toHaveLength(1);
      const promptContext = JSON.parse(prompt.messages[0].content.text) as {
        budget: { requestedTokens: number };
      };
      expect(promptContext.budget.requestedTokens).toBe(3_000);

      const invalid = await client.callTool({ name: "project_health", arguments: { projectId: "missing" } });
      expect(invalid.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
    const verifier = await ProjectContextApp.create();
    try {
      expect(verifier.watchList()).toHaveLength(0);
    } finally {
      verifier.close();
    }
  });

  it("negotiates and calls tools over a real stdio transport", async () => {
    const environment = Object.fromEntries(Object.entries(process.env).filter((item): item is [string, string] => (
      item[1] !== undefined
    )));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["node_modules/tsx/dist/cli.mjs", "src/mcp/server.ts"],
      cwd: process.cwd(),
      env: environment,
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools).toHaveLength(55);
      const status = await client.callTool({ name: "storage_status", arguments: {} });
      expect(status.structuredContent).toMatchObject({ result: { configured: true } });
    } finally {
      await client.close();
    }
  });

  it('atomically confirms only the reviewed native revision and preserves completion gates', async () => {
    const server = createMcpServer();
    const client = new Client({name:'review',version:'1'});
    const [frontend,backend] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(backend),client.connect(frontend)]);
    const app = await ProjectContextApp.create();
    try {
      const {id:projectId} = await app.openProject(projectRoot);
      const {taskId} = object(await call(client,'task_instruction',{projectId,action:'dispatch',requestId:'review',text:'test and wait for review'})) as {taskId:string};
      const sessionId='664690b3-e670-4b41-838d-d9d66e8512db';
      expect(app.localSessionProvisionReserve(projectId,taskId,'lease')).toBe(true);
      expect(app.localSessionProvisionBind(projectId,taskId,'lease',sessionId)).toBe(true);
      const target={projectId:'local-codex',sessionId,deliveryId:'review',instructionId:app.taskDetail(projectId,taskId).instructions[0]!.id};
      expect(app.sessionRunnerReserve(projectId,target).granted).toBe(true);
      app.sessionRunnerAck(projectId,{...target,turnId:'review',outcome:'started'});
      const args={projectId,taskId,confirmReview:true};
      const acceptance=[{criterion:'tested',status:'passed',evidence:'test run'}, {criterion:'等待用户验收',status:'pending'}];
      await call(client,'task_checkpoint',{projectId,taskId,stage:'acceptance',summary:'ready',acceptance,
        verification:[{command:'test',status:'passed'}],expectedDeliveries:[{kind:'artifact',path:'review.txt'}],deliveries:[{kind:'artifact',path:'review.txt'}]});
      const prior=app.taskDetail(projectId,taskId).revision;
      app.sessionRunnerFinish(projectId,{...target,observedCommands:[{command:'test',exitCode:0}],outcome:'completed',turnId:'review',result:'ready'});
      const status=object(await call(client,'task_instruction',{projectId,taskId,action:'status'}));
      expect(status.awaitingUser).toBe(true);
      const expectedRevision=status.revision;
      const confirm={...args,expectedRevision};
      for(const input of [args,{...args,expectedRevision:prior},confirm]) {
        expect((await client.callTool({name:'task_complete',arguments:input})).isError).toBe(true);
        expect(app.taskDetail(projectId,taskId)).toMatchObject({status:'in_progress',revision:expectedRevision,checkpoint:{acceptance}});
      }
      await writeFile(join(projectRoot,'review.txt'),'review');
      expect((await client.callTool({name:'task_complete',arguments:{projectId,taskId,expectedRevision}})).isError).toBe(true);
      const done=await call(client,'task_complete',confirm);
      expect(done).toMatchObject({status:'completed',checkpoint:{acceptance:[acceptance[0],{criterion:'等待用户验收',status:'passed',evidence:expect.stringContaining(String(expectedRevision))}]}});
      expect(await call(client,'task_complete',confirm)).toEqual(done);
      expect(app.taskHistory(projectId,taskId).items.slice(0,2)).toMatchObject([{source:'mcp:review',kind:'completed'},{sequence:expectedRevision}]);
      const latest=()=>app.taskDetail(projectId,taskId).revision;
      app.reopenTask(projectId,taskId,'等待用户验收',{requestId:'recheck',expectedRevision:latest()});
      app.checkpoint(projectId,taskId,{next:[],acceptance:[{criterion:'等待用户验收',status:'pending'}]});
      expect(app.taskDetail(projectId,taskId).awaitingUser).toBeUndefined();
      expect(()=>app.completeTask(projectId,taskId,undefined,{confirmReview:true,expectedRevision:latest()})).toThrow('本轮已交接');
      await call(client,'task_instruction',{projectId,taskId,action:'append',requestId:'revision',text:'review the revision'});
      const retry={...target,deliveryId:'revision',instructionId:app.taskDetail(projectId,taskId).instructions[0]!.id};
      expect(app.sessionRunnerReserve(projectId,retry).granted).toBe(true);
      app.sessionRunnerAck(projectId,{...retry,turnId:'revision',outcome:'started'});
      await call(client,'task_checkpoint',{projectId,taskId,stage:'acceptance',acceptance,blockers:['unresolved issue'],verification:[{command:'test',status:'passed'}]});
      app.sessionRunnerFinish(projectId,{...retry,outcome:'completed',turnId:'revision',result:'blocked'});
      expect(app.taskDetail(projectId,taskId).awaitingUser).toBeUndefined();
      expect(()=>app.completeTask(projectId,taskId,undefined,{confirmReview:true,expectedRevision:latest()})).toThrow('本轮已交接');
    } finally {
      app.close();
      await client.close();
      await server.close();
    }
  });

  it("routes native execution through dedicated sessions and releases only accepted dependencies", async () => {
    const server = createMcpServer();
    const client = new Client({ name: 'native', version: '1' });
    const [frontend, backend] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(backend), client.connect(frontend)]);
    const app = await ProjectContextApp.create();
    try {
      const { id: projectId } = await app.openProject(projectRoot);
      const invoke = async (args: Record<string, unknown>) => object(await call(client, 'task_instruction', {projectId, ...args}));
      const dispatch = {action:'dispatch', requestId:'native-first', text:'update code'};
      const first = await invoke(dispatch);
      expect(await invoke(dispatch)).toEqual(first);
      const taskId = first.taskId as string;
      expect(await invoke({action:'status', taskId})).toMatchObject({ id:taskId, localExecution:{mode:'new'}, instructions:[{status:'pending'}] });
      const thread = '664690b3-e670-4b41-838d-d9d66e8512db';
      const bind = (id:string, sessionId:string) => {
        expect(app.localSessionProvisionReserve(projectId,id,'lease')).toBe(true);
        expect(app.localSessionProvisionBind(projectId,id,'lease',sessionId)).toBe(true);
      };
      const start = (id:string, sessionId:string, deliveryId:string) => {
        const target = {projectId:'local-codex',sessionId,deliveryId,instructionId:app.taskDetail(projectId,id).instructions[0]!.id};
        expect(app.sessionRunnerReserve(projectId,target)).toMatchObject({granted:true,text:expect.stringContaining(id)});
        app.sessionRunnerAck(projectId,{...target,turnId:deliveryId,outcome:'started'});
        return {...target,turnId:deliveryId,result:'finished',outcome:'completed' as const};
      };
      const pass = (id:string) => app.checkpoint(projectId,id,{stage:'acceptance',summary:'verified',
        acceptance:[{criterion:'passes',status:'passed',evidence:'test run'}],verification:[{command:'test',status:'passed'}]});
      bind(taskId,thread);
      const initial = start(taskId,thread,'first');
      pass(taskId);
      app.checkpoint(projectId,taskId,{deliveries:[{kind:'artifact',path:'out.png'}]});
      await invoke({action:'append',taskId,requestId:'next',text:'extra work'});
      app.sessionRunnerFinish(projectId,initial);
      expect(app.task(projectId,taskId).status).toBe('in_progress');
      const next = start(taskId,thread,'second');
      expect(await invoke({action:'status',taskId})).toMatchObject({
        previousEvidence:{deliveries:[{kind:'artifact',path:'out.png'}],verificationSummary:{total:1,unresolved:0}},
        checkpoint:{verification:[],deliveries:[]},progress:{active:false,passed:0,total:1},
      });
      app.sessionRunnerFinish(projectId,next);
      expect(app.task(projectId,taskId).status).toBe('in_progress');
      expect(app.task(projectId,taskId).checkpoint.blockers[0]).toContain('缺少实际验证记录');
      const route={action:'route',taskId,requestId:'route-1',text:'new instruction'};
      const routed=await invoke(route);
      expect(routed).toMatchObject({taskId,append:true});
      const running=start(taskId,thread,'run-control');
      const expectedDeliveries=[{kind:'artifact',path:'demo.exe',launch:true}];
      await call(client,'task_checkpoint',{projectId,taskId,expectedDeliveries});
      const pause={action:'pause',taskId,requestId:'pause-1'};
      expect(await invoke(pause)).toMatchObject({stage:'paused',stopping:true});
      expect(app.pipelineStopRequested(projectId,taskId)).toBe(true);
      expect(()=>pass(taskId)).toThrow();
      expect(()=>app.completeTask(projectId,taskId,{stage:'acceptance'})).toThrow('原生任务已暂停');
      expect(()=>app.controlPipeline(projectId,taskId,'cancel','pause-1')).toThrow('该请求已用于其他操作');
      const resume={action:'resume',taskId,requestId:'resume-1'};
      expect((await client.callTool({name:'task_instruction',arguments:{...resume,projectId}})).isError).toBe(true);
      app.sessionRunnerFinish(projectId,{...running,outcome:'interrupted'});
      expect(await invoke(resume)).toMatchObject({stage:'executing'});
      await invoke(resume);
      expect(await invoke(pause)).toMatchObject({stage:'executing'});
      expect(app.taskDetail(projectId,taskId).instructions.filter(i=>i.status==='pending')).toHaveLength(1);
      const resumed=start(taskId,thread,'resumed');
      expect(app.task(projectId,taskId).checkpoint.expectedDeliveries).toEqual(expectedDeliveries);
      app.sessionRunnerFinish(projectId,{...resumed,outcome:'failed'});
      await invoke({action:'cancel',taskId,requestId:'stop-1'});
      expect(await invoke(route)).toMatchObject({taskId,append:true});
      const child=await invoke({...route,requestId:'child'});
      expect(child.taskId).not.toBe(taskId);
      expect(await invoke({...route,requestId:'child'})).toEqual(child);
      const expectedRevision=app.taskHistory(projectId,taskId).items[0]!.sequence;
      app.reopenTask(projectId,taskId,'verify retry',{expectedRevision,requestId:'reopen-control'});
      expect(await invoke({action:'cancel',taskId,requestId:'stop-1'})).toMatchObject({status:'in_progress'});
      const other = join(tempRoot,'other');
      await mkdir(other);
      const downstream = (await app.openProject(other)).id;
      const graph = async () => array(object(await call(client,'task_plan',{requestId:'native-graph',nativeExecution:true,
        nodes:[{projectId,goal:'build',after:[]},{projectId:downstream,goal:'consume',after:[projectId]}]})).items).map(object);
      const nodes = await graph();
      expect(await graph()).toEqual(nodes);
      const upstream = nodes[0]!.taskId as string;
      expect(app.taskDetail(projectId,upstream).instructions).toHaveLength(1);
      expect(app.localSessionProvisionList(downstream)).toEqual([]);
      const session = 'ee829df5-652b-4280-944f-ccdff32d1c13';
      bind(upstream,session);
      const failed = start(upstream,session,'failed');
      pass(upstream);
      app.sessionRunnerFinish(projectId,{...failed,outcome:'failed'});
      expect(()=>app.completeTask(projectId,upstream)).toThrow('尚未收到原生会话成功回执');
      expect((await graph())[1]).toMatchObject({blockedBy:[projectId]});
      await invoke({action:'append',taskId:upstream,requestId:'retry',text:'try again'});
      const finish = start(upstream,session,'last');
      pass(upstream);
      const revision=(await execFileAsync('git',['rev-parse','HEAD'],{cwd:projectRoot})).stdout.trim();
      const delivery={projectId,taskId:upstream,changedFiles:['README.md','old.txt'],deliveries:[
        {kind:'artifact',path:'build.zip'},{kind:'commit',revision},{kind:'deleted',path:'old.txt'}]};
      await call(client,'task_checkpoint',delivery);
      expect(await invoke({action:'status',taskId:upstream})).toMatchObject({verificationSummary:{total:1,unresolved:0}});
      app.sessionRunnerFinish(projectId,{...finish,observedCommands:[{command:'test',exitCode:0}]});
      expect(app.task(projectId,upstream).checkpoint.blockers[0]).toContain('build.zip');
      expect((await graph())[1]).toMatchObject({blockedBy:[projectId]});
      expect(app.localSessionProvisionList(downstream)).toEqual([]);
      await writeFile(join(projectRoot,'build.zip'),'');
      expect(()=>app.completeTask(projectId,upstream,{blockers:[]})).toThrow('产物缺失');
      await writeFile(join(projectRoot,'build.zip'),'test fixture');
      expect(()=>app.completeTask(projectId,upstream,{blockers:[],deliveries:[{kind:'commit',revision:'0'.repeat(40)}]})).toThrow('HEAD');
      for(const path of ['../project/README.md','missing.txt','docs']) {
        expect(()=>app.completeTask(projectId,upstream,{blockers:[],deliveries:[],changedFiles:[path]})).toThrow('变更文件');
      }
      expect(()=>app.completeTask(projectId,upstream,{blockers:[],deliveries:[{kind:'deleted',path:'README.md'}]})).toThrow('删除结果');
      await invoke({action:'append',taskId:upstream,requestId:'fixed',text:'verify artifact'});
      const fixed=start(upstream,session,'verified');
      expect(app.task(projectId,upstream).checkpoint.deliveries).toEqual([]);
      await writeFile(join(projectRoot,'old.txt'),'old');
      await call(client,'task_checkpoint',{projectId,taskId:upstream,expectedDeliveries:[{kind:'artifact',path:'build.zip'},
        {kind:'source',path:'README.md'},{kind:'deleted',path:'old.txt'}]});
      await writeFile(join(projectRoot,'README.md'),'real change');
      await (await import('node:fs/promises')).unlink(join(projectRoot,'old.txt'));
      expect(()=>app.checkpoint(projectId,upstream,{expectedDeliveries:[]})).toThrow('交付目标');
      await writeFile(join(projectRoot,'build.zip'),'rebuilt test fixture');
      pass(upstream);
      await call(client,'task_checkpoint',{...delivery,blockers:[]});
      app.sessionRunnerFinish(projectId,{...fixed,observedCommands:[{command:'test',exitCode:0}]});
      expect(await graph()).toMatchObject([{status:'completed'},{blockedBy:[]}]);
      expect(app.localSessionProvisionList(downstream)).toEqual([nodes[1]!.taskId]);
    } finally {
      app.close();
      await client.close();
      await server.close();
    }
  });

  it("routes the compact instruction calls and validates action-specific arguments", async () => {
    const server = createMcpServer();
    const client = new Client({ name: "compact", version: "1" });
    const [frontend, backend] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(backend), client.connect(frontend)]);
    const app = await ProjectContextApp.create();
    try {
      const project = await app.openProject(projectRoot);
      const { taskId, instruction } = app.dispatchTask(project.id, { text: "Verify compact calls", requestId: "mcp-test" });
      const context = { projectId: project.id, workerId: "test-worker" };
      const hint = object(await call(client, "task_checkpoint", { projectId: project.id, taskId }));
      expect(hint.instructionInbox).toMatchObject({ claimTool: "task_instruction", action: "claim" });
      for (const args of [
        { ...context, action: "resolve" }, { ...context, action: "claim", result: "unexpected" },
      ]) expect((await client.callTool({ name: "task_instruction", arguments: args })).isError).toBe(true);
      expect(await call(client, "task_instruction", { ...context, action: "claim" })).toMatchObject({ id: instruction.id, status: "claimed" });
      expect(await call(client, "task_instruction", { ...context, action: "resolve", taskId, instructionId: instruction.id, result: "verified" }))
        .toMatchObject({ id: instruction.id, status: "done", result: "verified" });
      const append={action:'append',projectId:project.id,taskId,text:'verify again',requestId:'follow-1'};
      const receipt=await call(client,'task_instruction',append);
      expect(await call(client,'task_instruction',append)).toEqual(receipt);
      for(const args of [{...append,text:'changed'},{...append,taskId:undefined},{...append,workerId:'invalid'}])
        expect((await client.callTool({name:'task_instruction',arguments:args})).isError).toBe(true);
      const plan={requestId:'plan-1',nodes:[{projectId:project.id,after:[],goal:'verify'}]};
      expect(await call(client,'task_plan',plan)).toMatchObject({items:[{stage:'backlog'}]});
      const secondRoot=join(tempRoot,'second');
      await mkdir(secondRoot);
      const second=await app.openProject(secondRoot);
      const pair={requestId:'pair',nodes:[{projectId:second.id,goal:'consumer',after:[project.id]},...plan.nodes]};
      const graph=async()=>array(object(await call(client,'task_plan',pair)).items).map(object);
      const initial=await graph();
      expect(initial).toMatchObject([{stage:'backlog'},{stage:'waiting',blockedBy:[project.id]}]);
      expect(await graph()).toEqual(initial);
      const upstream=initial[0]!.taskId as string;
      const stale={projectId:project.id,taskId:upstream,expectedRevision:0,stage:'executing'};
      expect((await client.callTool({name:'task_checkpoint',arguments:stale})).isError).toBe(true);
      app.completeTask(project.id,upstream,{summary:'ok',stage:'acceptance',acceptance:[{criterion:'check',status:'passed',evidence:'tests'}]});
      expect(await graph()).toMatchObject([{status:'completed'},{stage:'backlog',blockedBy:[]}]);
      app.reopenTask(project.id,upstream,'revision',{requestId:'rev',expectedRevision:app.taskDetail(project.id,upstream).revision});
      expect((await graph())[1]).toMatchObject({stage:'waiting',blockedBy:[project.id]});
      expect(await call(client,'task_instruction',{action:'list',projectId:project.id,taskId})).toMatchObject([{status:'pending'},{status:'done'}]);
      expect((await client.callTool({name:'task_plan',arguments:{...plan,nodes:[{...plan.nodes[0],after:[project.id]}]}})).isError).toBe(true);
      for (const args of [{ action: "stop" }, { action: "list", projectId: project.id }, { action: "stop", projectId: project.id, initialIndex: false }]) {
        expect((await client.callTool({ name: "project_watch", arguments: args })).isError).toBe(true);
      }
    } finally { app.close(); await client.close(); await server.close(); }
  });

  it("enables legacy tool names for stdio clients that explicitly request them", async () => {
    const transport = new StdioClientTransport({ command: process.execPath,
      args: ["node_modules/tsx/dist/cli.mjs", "src/mcp/server.ts", "--legacy-tools"], cwd: process.cwd(), stderr: "pipe" });
    const client = new Client({ name: "legacy-stdio", version: "1" });
    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map(tool => tool.name);
      expect(names).toHaveLength(63);
      expect(await call(client,'project_build_info',{})).toMatchObject({
        version:client.getServerVersion()?.version,capabilities:{codeOnlySearch:true,modelView:true},
      });
      expect(names).toEqual(expect.arrayContaining(["task_instruction_claim", "task_instruction_resolve", "project_watch_start",
        "project_watch_stop", "project_watch_list", "project_unarchive", "sync_push", "sync_pull", "task_instruction", "sync_transfer"]));
    } finally { await client.close(); }
  });

  it("returns consolidated sourced knowledge through MCP while retaining original memories", async () => {
    const server = createMcpServer();
    const client = new Client({ name: "memory-recall-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const projectId = object(await call(client, "project_open", { root: projectRoot })).id as string;
      const ids: string[] = [];
      for (const sourceRef of ["meeting:one", "meeting:two"]) {
        const record = await call(client, "memory_remember", {
          projectId, type: "decision", title: "数据库备份保留期",
          content: "数据库备份保存七天，每天创建一个快照。", sourceKind: "user", sourceRef,
        });
        ids.push(object(record).id as string);
      }
      const context = object(await call(client, "project_context", {
        projectId, task: "请帮我查一下我们之前关于数据库备份保存多久的决定是什么",
      }));
      const decisions = context.decisions as Array<Record<string, unknown>>;
      expect(decisions).toHaveLength(1);
      const supports = decisions[0]!.supportingMemories as Array<Record<string, unknown>>;
      expect([decisions[0]!.id, ...supports.map((item) => item.id)].sort()).toEqual(ids.sort());
      expect((context.relevant as Array<Record<string, unknown>>).some((item) => ids.includes(item.id as string))).toBe(false);
      expect((await call(client, "memory_list", { projectId }) as unknown[])).toHaveLength(2);
      const knowledge = object(await call(client, "memory_graph", { projectId, query: "备份保留期" }));
      expect(knowledge.view).toBe("knowledge");
      expect((knowledge.nodes as Array<Record<string, unknown>>).every((node) => node.nodeType === "memory")).toBe(true);
      const graph = object(await call(client, "memory_graph", { projectId, view: "evidence", query: "备份保留期", depth: 2 }));
      const nodes = graph.nodes as Array<Record<string, unknown>>;
      expect(nodes.filter((node) => node.nodeType === "memory")).toHaveLength(2);
      expect((graph.edges as Array<Record<string, unknown>>).every((edge) => edge.relationType === "SOURCED_FROM")).toBe(true);
      expect(object(await call(client, "memory_graph_node", { projectId, nodeId: `memory:${ids[0]}` })))
        .toMatchObject({ nodeType: "memory", memory: { id: ids[0], title: "数据库备份保留期" } });
      expect((await client.callTool({ name: "memory_graph", arguments: { projectId, depth: 3 } })).isError).toBe(true);
      expect((await client.callTool({ name: "memory_graph_node", arguments: { projectId, nodeId: "memory:missing" } })).isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("bounds implicit context results and avoids duplicating large text payloads", async () => {
    const server = createMcpServer();
    const client = new Client({ name: "context-size-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const opened = await call(client, "project_open", { root: projectRoot });
      const projectId = object(opened).id as string;
      await call(client, "memory_remember", {
        projectId,
        type: "decision",
        title: "Large context fixture",
        content: "上下文大小回归测试。".repeat(1_000),
        sourceKind: "user",
      });

      const result = await client.callTool({
        name: "project_context",
        arguments: { projectId, task: "检查上下文大小" },
      });
      expect(result.isError).not.toBe(true);
      const context = object(object(result.structuredContent).result);
      expect(object(context.budget)).toMatchObject({ requestedTokens: 3_000 });

      const largeResult = await client.callTool({
        name: "project_context",
        arguments: { projectId, task: "检查上下文大小", budgetTokens: 8_000 },
      });
      expect(largeResult.isError).not.toBe(true);
      const largeText = largeResult.content?.[0]?.type === "text" ? largeResult.content[0].text : "";
      expect(largeText).toContain("structuredContentAvailable");
      expect(largeText.length).toBeLessThanOrEqual(500);
      const budget = object(object(largeResult.structuredContent?.result).budget);
      expect(JSON.parse(largeText)).toMatchObject({
        requestedTokens: 8_000, usedTokens: budget.usedTokens, truncated: budget.truncated,
        warnings: expect.any(Number), structuredContentAvailable: true,
      });
      expect(largeText).not.toContain('Large context fixture');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps compact previews readable without duplicating code excerpts', async () => {
    const server = createMcpServer();
    const client = new Client({name: 'preview-test', version: '1'});
    const [a,b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      for (let i = 0; i < 10; i++) {
        await writeFile(join(projectRoot, 'ledger' + i + '.ts'),
          'export function billingLedger() {\n' + '  // excerptOnly account balance details\n'.repeat(24) + '}');
      }
      const projectId = object(await call(client, 'project_open', {root: projectRoot})).id;
      const response = await client.callTool({name:'project_context',
        arguments:{projectId, task:'billingLedger', format:'compact', intent:'modify'}});
      const result = object(response.structuredContent?.result);
      const files = array(result.files).map(object);
      expect(files.some(f => f.excerpt)).toBe(true);
      const text = response.content?.[0]?.type === 'text' ? response.content[0].text : '';
      expect(text.length).toBeLessThanOrEqual(500);
      expect(text).not.toContain('excerptOnly');
      expect(JSON.parse(text)).toMatchObject({
        elapsedMs: object(result.metrics).elapsedMs, fileCount: files.length,
        files: expect.arrayContaining([{path: files[0]!.path, line: files[0]!.line}]),
        warnings: result.warningCount, shortened: object(result.budget).shortened,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("propagates MCP request cancellation into a batched search-index rebuild", async () => {
    await Promise.all(Array.from({ length: 80 }, (_, index) => writeFile(
      join(projectRoot, "docs", `${index}.md`),
      `跨会话 MCP 取消测试 ${index}。\n`,
      "utf8",
    )));
    const server = createMcpServer();
    const client = new Client({ name: "cancellation-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      // Isolate the cancelled run from background watcher retries, which can
      // otherwise become the latest run before the assertion reads it.
      const opened = await call(client, "project_open", { root: projectRoot, mode: "fresh" });
      const projectId = object(opened).id as string;
      await call(client, "project_watch", { action: "stop", projectId });

      const app = await ProjectContextApp.create();
      const db = app.projects.projectDatabase(projectId);
      db.exec("DELETE FROM search_ngrams; DELETE FROM metadata WHERE key = 'ngram_schema_version';");
      db.close();
      app.close();

      const controller = new AbortController();
      let sawSearchIndexProgress = false;
      const pending = client.callTool({ name: "project_index", arguments: { projectId } }, undefined, {
        signal: controller.signal,
        onprogress: (progress) => {
          if (progress.message?.includes("search index")) {
            sawSearchIndexProgress = true;
            controller.abort();
          }
        },
      });
      await expect(pending).rejects.toThrow(/AbortError/);
      expect(sawSearchIndexProgress).toBe(true);

      // The client rejects before the server finishes recording cancellation.
      const verifier = await ProjectContextApp.create();
      try {
        await vi.waitFor(() => {
          expect(object(verifier.health(projectId).lastIndexRun).status).toBe("failed");
        }, { timeout: 2000 });
      } finally {
        verifier.close();
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  expect(result.structuredContent).toHaveProperty("result");
  return (result.structuredContent as { result: unknown }).result;
}

function object(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf("object");
  expect(value).not.toBeNull();
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  expect(Array.isArray(value)).toBe(true);
  return value as unknown[];
}
