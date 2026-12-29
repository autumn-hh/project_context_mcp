import { it, expect } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';

it('restarts after a crash, drains on upgrade and backs out a broken child',async()=>{
  const root=await mkdtemp(join(process.cwd(),'.local-runtime-test-'));
  const runtime=join(root,'.local-runtime');
  const record=join(root,'record');
  const pointer=join(runtime,'current.json');
  const events=async()=>readFile(record,'utf8').catch(()=>'');
  try {
    await mkdir(join(root,'scripts'));
    for(const name of ['executor-guard','local-release'])await copyFile('scripts/'+name+'.mjs',join(root,'scripts',name+'.mjs'));
    // Shorten only the fixture's retry delays.
    const guard=join(root,'scripts','executor-guard.mjs');
    await writeFile(guard,(await readFile(guard,'utf8')).replace('1000*2**','25*2**'));
    for(const release of ['one','two','bad']){
      const dir=join(runtime,'releases',release);
      await mkdir(join(dir,'runtime'),{recursive:true});
      await mkdir(join(dir,'mcp'));
      await writeFile(join(dir,'package.json'),JSON.stringify({type:'module',version:'1'}));
      await writeFile(join(dir,'runtime/executor.js'),[
        "import {appendFileSync,existsSync} from 'node:fs';",
        "const first=!existsSync('record'),name=process.env.PCM_RELEASE;",
        "appendFileSync('record',name+' ');",
        "if(first||name==='bad')process.exit(1);",
        "process.on('message',()=>{appendFileSync('record','drain ');process.exit(0)});",
        "process.once('disconnect',()=>process.exit(0));process.send('ready');"
      ].join('\n'));
      await writeFile(join(dir,'mcp/server.js'),[
        "import {createInterface} from 'node:readline';",
        "for await(const line of createInterface({input:process.stdin})){",
        "const {id,method,params}=JSON.parse(line);if(id===undefined)continue;",
        "const info={name:'project-context-mcp',version:'1'};",
        "const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:info}:{content:[],structuredContent:{result:info}};",
        "console.log(JSON.stringify({jsonrpc:'2.0',id,result}));}"
      ].join('\n'));
    }
    await writeFile(pointer,JSON.stringify({release:'one'}));
    const child=spawn(process.execPath,[guard],{cwd:root,windowsHide:true,stdio:'ignore'});
    try {
      await expect.poll(events,{timeout:7000}).toBe('one one ');
      await writeFile(pointer,JSON.stringify({release:'two',previous:'one'}));
      await expect.poll(events,{timeout:7000}).toBe('one one drain two ');
      await writeFile(pointer,JSON.stringify({release:'bad',previous:'two'}));
      await expect.poll(events,{timeout:10000}).toBe('one one drain two drain bad bad bad two ');
      expect(JSON.parse(await readFile(pointer,'utf8')).release).toBe('two');
    } finally {
      if(child.exitCode===null){const end=once(child,'exit');child.kill();await end;}
    }
  } finally {await rm(root,{recursive:true,force:true,maxRetries:6});}
},30000);
