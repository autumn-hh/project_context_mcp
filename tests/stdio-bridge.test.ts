import { it, expect } from 'vitest';
import { mkdtemp, mkdir, copyFile, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

it('rotates idle children, preserves in-flight calls and never retries an ambiguous write', async () => {
  const root = await mkdtemp(join(tmpdir(),'bridge-'));
  const runtime = join(root,'.local-runtime');
  const bridge = join(root,'scripts','stdio-bridge.mjs');
  const writes = join(root,'writes');
  const select = (release:string) => writeFile(join(runtime,'current.json'),JSON.stringify({release}));
  const client = new Client({name:'test-client',version:'1'});
  const call = async (name:string) => {
    const reply = await client.callTool({name,arguments:{}});
    return (reply.content as {text:string}[])[0]?.text;
  };
  try {
    await mkdir(join(root,'scripts'));
    await copyFile('scripts/stdio-bridge.mjs', bridge);
    for (const version of ['dev','v2','broken']) {
      const dir = join(version === 'dev' ? join(root,'dist') : join(runtime,'releases',version,version === 'v2' ? 'dist':''),'mcp');
      await mkdir(dir,{recursive:true});
      await writeFile(join(dir,'server.js'), [
        'const version='+JSON.stringify(version)+';',
        'const fs=require("node:fs"); let ready=false;',
        'const writes='+JSON.stringify(writes)+';',
        'require("node:readline").createInterface({input:process.stdin}).on("line",line=>{',
        ' const {id,method,params}=JSON.parse(line);',
        ' const reply=result=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));',
        ' if(version==="broken")process.exit(2);',
        ' if(method==="initialize")return reply({protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"test",version}});',
        ' if(method==="notifications/initialized"){ready=true;return;}',
        ' if(!ready||!process.argv.includes("--daily-tools"))process.exit(3);',
        ' if(params.name==="write"){fs.appendFileSync(writes,"x");process.exit(1);}',
        ' const send=()=>reply({content:[{type:"text",text:version}]});',
        ' if(params.name==="slow"){fs.writeFileSync(writes,"started");setTimeout(send,500);}else send();',
        '});'
      ].join('\n'));
    }
    await client.connect(new StdioClientTransport({command:process.execPath,args:[bridge,'--daily-tools']}));
    expect(await call('version')).toBe('dev');
    const slow = call('slow');
    await expect.poll(async()=>readFile(writes,'utf8').catch(()=>''),{interval:10}).toBe('started');
    await select('v2');
    expect(await call('version')).toBe('dev');
    expect(await slow).toBe('dev');
    expect(await Promise.all([call('version'),call('version')])).toEqual(['v2','v2']);
    await select('broken');
    expect(await call('version')).toBe('v2');
    await select('../dist');
    expect(await call('version')).toBe('v2');
    await select('v2');
    await expect(call('write')).rejects.toThrow(/未重放/);
    expect(await call('version')).toBe('v2');
    expect(await readFile(writes,'utf8')).toBe('startedx');
  } finally {
    await client.close();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});
