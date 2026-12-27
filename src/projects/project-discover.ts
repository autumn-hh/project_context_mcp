import { z } from 'zod';
import type { SqliteDatabase } from '../storage/database.js';
import type { ProjectRecord } from './project-service.js';
import { recallEntityMemories } from '../memory/knowledge-recall.js';

export const discoverSchema=z.object({query:z.string().trim().min(1).max(1000),limit:z.number().int().min(1).max(20).default(6)});
type Hit={kind:'project'|'task'|'memory'|'entity'|'symbol';id:string;terms:string[];score:number;completedTarget?:string};

// Keep original phrases ahead of overlapping fragments. Do not export source text.
function anchors(query:string){
  const words=query.normalize('NFKC').toLowerCase().replace(/帮我|麻烦|请问|请帮忙|看一下|看看|查询|查一下|之前|上次|那个|这个|关于|项目|需求|继续|处理|一下|相关|的|了|吗|我们|现在|进度|怎么样/g,' ')
    .match(/\p{Script=Han}{2,}|[a-z0-9][a-z0-9_.-]{1,}/gu)??[];
  const terms=new Set(words.filter(w=>w.length<=64));
  for(const n of [4,3,2])for(const w of words)if(/^\p{Script=Han}/u.test(w)){
    for(let i=0;i+n<=w.length && terms.size<64;i++)terms.add(w.slice(i,i+n));
  }
  return [...terms].slice(0,64).sort((a,b)=>b.length-a.length);
}

export function discoverProjects(projects:ProjectRecord[],open:(id:string)=>SqliteDatabase,input:z.input<typeof discoverSchema>){
  const {query,limit}=discoverSchema.parse(input),terms=anchors(query);
  // Preserve an explicit deployment destination even when longer generic words fill the evidence limit.
  const target=query.normalize('NFKC').toLowerCase().match(/(?:部署|推送|发布|上线)(?:到|至|在)\s*([\p{Script=Han}a-z0-9_.-]{2,24}?)的?\s*(?:服务器|主机|云端)/u)?.[1];
  const items:Array<{projectId:string;name:string;score:number;evidence:Hit[]}>=[];
  const warnings:string[]=[];
  let scanned=0;
  for(const p of projects){
    if(p.archivedAt || !terms.length)continue;
    let destination:Hit|undefined;
    const hits=new Map<Hit['kind'],Hit>();
    function match(kind:Hit['kind'],id:string,value:string,weight:number){
      const text=value.normalize('NFKC').toLowerCase(),found:string[]=[];
      for(const term of terms)if(text.includes(term)&&!found.some(t=>t.includes(term))){
        found.push(term);if(found.length===4)break;
      }
      if(!found.length)return;
      const score=weight*found.reduce((s,t)=>s+Math.min(10,t.length)**2,0);
      if(score>(hits.get(kind)?.score??0))hits.set(kind,{kind,id,terms:found,score});
    }
    try{
      const db=open(p.id);
      try{
        match('project',p.id,p.name+' '+p.rootPath,5);
        const entities=recallEntityMemories(db,query,()=>true);
        if(entities.truncated)warnings.push(p.id);
        for(const row of entities.items)match('entity',row.memory.id,row.evidence.matchedName,6);
        for(const kind of ['task','memory'] as const){
          const sql=kind==='task'?"SELECT id,status,goal AS title,json_extract(checkpoint_json,'$.summary') AS body FROM tasks WHERE status<>'cancelled' ORDER BY updated_at DESC,id":
            "SELECT id,title,content AS body FROM memories WHERE status='active' ORDER BY updated_at DESC,id";
          for(const row of db.prepare(sql).iterate() as Iterable<{id:string;title:string;body:string|null;status?:string}>){
            const value=row.title+' '+(row.body??'');
            match(kind,row.id,value,kind==='task'?3:4);
            if(target&&row.status==='completed'&&value.includes('部署')){
              const normalized=value.normalize('NFKC').toLowerCase();
              if(!normalized.includes(target)||!/(服务器|主机|云端)/.test(normalized))continue;
              const matched=terms.filter(t=>t!==target&&normalized.includes(t)&&!t.includes(target)).slice(0,4);
              const score=180+matched.reduce((s,t)=>s+Math.min(10,t.length)**2,0);
              if(!destination||score>destination.score)destination={kind:'task',id:row.id,terms:[target,...matched],score,completedTarget:target};
            }
          }
        }
        const symbol=db.prepare('SELECT id,name FROM symbols WHERE name=? LIMIT 1');
        for(const term of terms)if(term.length>=3){
          const row=symbol.get(term) as {id:string;name:string}|undefined;
          if(row)match('symbol',row.id,row.name,2);
        }
      }finally{db.close();}
    }catch{warnings.push(p.id);continue;}
    scanned++;
    if(destination)hits.set('task',{...destination,score:Math.max(destination.score,(hits.get('task')?.score??0)+180)});
    const evidence=[...hits.values()].sort((a,b)=>b.score-a.score);
    if(evidence.length)items.push({projectId:p.id,name:p.name,score:evidence.reduce((sum,h)=>sum+h.score,0),evidence});
  }
  items.sort((a,b)=>b.score-a.score||a.projectId.localeCompare(b.projectId));
  return {items:items.slice(0,limit),scanned,total:items.length,partial:warnings.length>0,warnings:[...new Set(warnings)]};
}
