import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const repository = fileURLToPath(new URL('../', import.meta.url));

async function compile(root, output) {
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json',
    '--outDir', output, '--noEmitOnError'], { cwd: root, windowsHide: true, stdio: 'inherit' });
  const { name, version, type } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  // Keep release metadata local to this build.
  await writeFile(join(output, 'package.json'), JSON.stringify({ name, version, type }));
}

export async function probe(output) {
  const { version } = JSON.parse(await readFile(join(output, 'package.json'), 'utf8'));
  execFileSync(process.execPath, ['--check', join(output, 'runtime/executor.js')], { windowsHide: true });
  const client = new Client({ name: 'local-release-check', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(output, 'mcp/server.js')],
    env: { ...process.env, PROJECT_CONTEXT_KEEP_OUTDATED_SERVERS: '1' } });
  try {
    await client.connect(transport, { timeout: 15000 });
    const result = await client.callTool({ name: 'project_build_info', arguments: {} }, undefined, { timeout: 10000 });
    const info = result.structuredContent?.result;
    if (result.isError || info?.name !== 'project-context-mcp' || !version || info.version !== version) {
      throw new Error('Candidate MCP failed its version check');
    }
  } finally {
    await client.close();
  }
}

export async function localRelease(action, { root = repository, build = compile, check = probe, expected } = {}) {
  if (!['upgrade', 'rollback'].includes(action)) throw new Error('Expected upgrade or rollback');
  const runtime = join(root, '.local-runtime');
  const releases = join(runtime, 'releases');
  await mkdir(releases, { recursive: true });
  const pointer = join(runtime, 'current.json');
  const lock = join(runtime, 'release.lock');
  const handle = await open(lock, 'wx');
  const temporary = pointer + '.' + randomUUID() + '.tmp';
  try {
    await handle.writeFile(String(process.pid));
    const current = await readFile(pointer, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error;
      return { release: null, previous: null };
    });
    if(expected && current.release!==expected)throw Error('Release changed during recovery');
    const release = action === 'upgrade' ? randomUUID() : current.previous;
    if (!release) throw new Error('No previous local release');
    for (const id of [current.release, release]) {
      if (id !== null && (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id))) throw new Error('Invalid release ID');
    }
    const output = join(releases, release);
    if (action === 'upgrade') {
      await mkdir(output);
      await build(root, output);
    }
    await check(output);
    const next = { release, previous: current.release };
    await writeFile(temporary, JSON.stringify(next) + '\n', { flag: 'wx' });
    await rename(temporary, pointer);
    return next;
  } finally {
    await handle.close();
    await rm(lock, { force: true });
    await rm(temporary, { force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(await localRelease(process.argv[2] || 'upgrade')));
}
