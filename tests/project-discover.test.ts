import Database from 'better-sqlite3';
import {expect,it} from 'vitest';
import {migrateProject} from '../src/storage/schema.js';
import {discoverProjects} from '../src/projects/project-discover.js';
import type {ProjectRecord} from '../src/projects/project-service.js';

function project(id:string):ProjectRecord{
  return {id,name:id,rootPath:'/'+id,remoteUrl:null,archivedAt:null,createdAt:'',updatedAt:'',lastOpenedAt:''};
}
function open(id:string){
  if(id==='broken')throw Error('private path');
  const db=new Database(':memory:');migrateProject(db);
  db.prepare('INSERT INTO tasks(id,goal,status,checkpoint_json,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('t','历史记录','completed',JSON.stringify({summary:id==='exact'?'湖南大仪内部说明':'湖南'}),'','');
  db.prepare("INSERT INTO memories(id,type,title,content,status,confidence,scope_json,source_kind,created_at,updated_at) VALUES ('m','fact','记录','仪表联动敏感正文',?,1,'[]','user','','')")
    .run(id==='exact'?'active':'stale');
  return db;
}
it('ranks phrase evidence above fragments and isolates unavailable and archived projects',()=>{
  const page=discoverProjects([project('weak'),project('exact'),project('broken'),{...project('old'),archivedAt:'yesterday'}],open,{query:'看一下湖南大仪的项目'});
  expect(page.items.map(p=>p.name)).toEqual(['exact','weak']);
  expect(page.items[0]?.evidence[0]).toMatchObject({kind:'task',id:'t',terms:['湖南大仪']});
  expect(page.warnings).toEqual(['broken']);expect(page.partial).toBe(true);
  expect(JSON.stringify(page)).not.toContain('内部说明');
});
it('retains completed deployment evidence across projects without exporting private text',()=>{
  const page=discoverProjects([project('project-context-mcp'),project('workbench')],id=>{
    const db=open(id);
    if(id==='workbench'){
      db.prepare('UPDATE tasks SET goal=?').run('在毅哥服务器部署 Workbench 和 Project Context MCP，内部凭据');
      db.prepare('INSERT INTO tasks(id,goal,status,checkpoint_json,created_at,updated_at) VALUES (?,?,?,?,?,?)')
        .run('new','project context mcp 部署到毅哥的服务器','in_progress','{}','','');
    }
    return db;
  },{query:'你把最近的project context mcp 部署到毅哥的服务器'});
  expect(page.items.find(p=>p.name==='workbench')?.evidence).toContainEqual(expect.objectContaining({kind:'task',id:'t',completedTarget:'毅哥'}));
  expect(JSON.stringify(page)).not.toContain('内部凭据');
});
it('uses only active memories, omits body and does not guess for generic requests',()=>{
  const projects=[project('weak'),project('exact')];
  const page=discoverProjects(projects,open,{query:'之前的仪表联动项目'});
  expect(page.items.map(p=>p.name)).toEqual(['exact']);
  expect(page.items[0]?.evidence[0]?.kind).toBe('memory');
  expect(JSON.stringify(page)).not.toContain('敏感正文');
  expect(discoverProjects(projects,open,{query:'看看上次的项目'}).items).toEqual([]);
});
