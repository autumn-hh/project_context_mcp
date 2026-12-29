import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localRelease } from '../scripts/local-release.mjs';

let root: string;
let pointer: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pcm-local-release-'));
  pointer = join(root, '.local-runtime', 'current.json');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function build(_root: string, output: string) {
  await writeFile(join(output, 'package.json'), JSON.stringify({ type: 'module', version: '1.0.0' }));
  await mkdir(join(output, 'runtime'));
  await mkdir(join(output, 'mcp'));
  await writeFile(join(output, 'runtime/executor.js'), 'throw Error("health check must not run tasks");');
  // Minimal JSON-RPC peer for a real stdio handshake without any user storage.
  await writeFile(join(output, 'mcp/server.js'),
    `import { createInterface } from 'node:readline';
    for await (const line of createInterface({input:process.stdin})) {
      const {method,id,params} = JSON.parse(line);
      if (id === undefined) continue;
      const info = {name:'project-context-mcp',version:'1.0.0'};
      const result = method==='initialize'
        ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:info}
        : {content:[],structuredContent:{result:params.name==='project_build_info'?info:null}};
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    }`);
}

it('probes before publication and rechecks the previous release before rollback', async () => {
  await expect(localRelease('rollback', { root })).rejects.toThrow('No previous');
  const a = await localRelease('upgrade', { root, build });
  expect(a.previous).toBeNull();
  const b = await localRelease('upgrade', { root, build });
  expect(b.previous).toBe(a.release);
  const rollback = await localRelease('rollback', { root });
  expect(rollback).toEqual({ release: a.release, previous: b.release });
  expect(JSON.parse(await readFile(pointer, 'utf8'))).toEqual(rollback);
}, 15000);

it('preserves the active release on build or handshake failures and rejects invalid pointers', async () => {
  const original = await localRelease('upgrade', { root, build });
  const fail = () => { throw Error('test failure'); };
  await expect(localRelease('upgrade', { root, build: fail })).rejects.toThrow('test failure');
  await expect(localRelease('upgrade', { root, build, check: fail })).rejects.toThrow('test failure');
  expect(JSON.parse(await readFile(pointer, 'utf8'))).toEqual(original);
  await writeFile(pointer, JSON.stringify({ ...original, previous: '../outside' }));
  await expect(localRelease('rollback', { root })).rejects.toThrow('Invalid release ID');
});
