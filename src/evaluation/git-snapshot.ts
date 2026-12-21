import { execFile, execFileSync } from 'node:child_process';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const options = (cwd: string) => ({ cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' } });

// A first-parent estimate, not proof of the checkout actually used for a task.
// A backdated commit must never carry a future parent (including merged branches).
export async function baseResolver(root: string): Promise<(startedAt: string) => string | null> {
  const chain: { id: string; latest: number }[] = [];
  try {
    const git = async (...args: string[]) => (await run('git', args, options(root))).stdout.trim();
    if (await git('rev-parse', '--is-shallow-repository') !== 'false') return () => null;
    const lines = (await git('rev-list', '--parents', '--timestamp', '--topo-order', 'HEAD')).split('\n');
    const commits = new Map<string, { latest: number; first: string | undefined }>();
    let head: string | undefined;
    for (const row of lines.reverse()) {
      const [time, id, ...parents] = row.trim().split(' ');
      if (!id || !time) return () => null;
      let latest = Number(time);
      for (const parent of parents) latest = Math.max(latest, commits.get(parent)?.latest ?? Infinity);
      commits.set(id, { latest, first: parents[0] });
      head = id;
    }
    while (head) {
      const commit = commits.get(head)!;
      chain.push({ id: head, latest: commit.latest });
      head = commit.first;
    }
  } catch {
    return () => null;
  }
  return startedAt => {
    // Git timestamps have second resolution. Reject the entire ambiguous second.
    const cutoff = Math.floor(Date.parse(startedAt) / 1000);
    return chain.find(commit => commit.latest < cutoff)?.id ?? null;
  };
}

export async function resolveBase(root: string, startedAt: string) {
  return (await baseResolver(root))(startedAt);
}

type Entry = { id: string; size: number; file: string };

// Read raw objects, without executing checkout filters or materializing links.
export async function exportSnapshot(root: string, sha: string, dest: string): Promise<void> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error('Expected a full commit hash');
  await mkdir(dest, { recursive: true });
  if (!(await lstat(dest)).isDirectory() || (await readdir(dest)).length) throw new Error('Expected empty snapshot directory');
  const tree = (await run('git', ['ls-tree', '-rlz', sha], { ...options(root), encoding: 'buffer' })).stdout;
  const entries: Entry[] = [];
  for (const row of new TextDecoder('utf-8', { fatal: true }).decode(tree).split('\0')) {
    if (!row) continue;
    const [mode, type, id, size] = row.slice(0, row.indexOf('\t')).split(/\s+/);
    if (type !== 'blob' || !id || (mode !== '100644' && mode !== '100755')) continue;
    if (Number(size) > 1_000_000) continue; // Match the indexer's MAX_FILE_SIZE.
    const path = row.slice(row.indexOf('\t') + 1);
    if (path.split('/').some(p => !p || /[\\:]|[. ]$|^\.git$|^(?:con|aux|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(p))) {
      throw new Error('Unsupported Git snapshot path');
    }
    entries.push({ id, size: Number(size), file: join(dest, path) });
  }
  for (let offset = 0; offset < entries.length;) {
    const batch: Entry[] = [];
    for (let size = 0; size < 8_000_000 && batch.length < 128 && offset < entries.length;) {
      const entry = entries[offset++]!;
      batch.push(entry);
      size += entry.size;
    }
    const blobs = execFileSync('git', ['cat-file', '--batch'], { ...options(root),
      input: batch.map(e => e.id + '\n').join(''), stdio: 'pipe' });
    let pos = 0;
    for (const { id, file, size } of batch) {
      const header = id + ' blob ' + size + '\n';
      if (blobs.toString('ascii', pos, pos + header.length) !== header) throw new Error('Missing Git blob');
      pos += header.length;
      if (blobs[pos + size] !== 10) throw new Error('Invalid Git blob length');
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, blobs.subarray(pos, pos + size), { flag: 'wx', mode: 0o600 });
      pos += size + 1;
    }
  }
}
