#!/usr/bin/env node
// A client owns one stdio session. Only repeat the MCP handshake, never an application call.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = join(root, '.local-runtime');
const fallback = join(root, 'dist', 'mcp', 'server.js');
let active, candidate, initialize, protocolVersion;
let ready = false, closed = false;
let waiting = [];
const pending = new Set();
const reverse = new Set();

function desiredServer() {
  try {
    const {release} = JSON.parse(readFileSync(join(runtime, 'current.json'), 'utf8'));
    if (typeof release === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(release)) {
      const dir = resolve(runtime, 'releases', release);
      for (const base of [join(dir, 'dist'), dir]) {
        const path = join(base, 'mcp', 'server.js');
        if (existsSync(path)) return path;
      }
    }
  } catch { /* First run, or an incomplete pointer. Keep the healthy child. */ }
  return active?.path ?? fallback;
}

const output = line => process.stdout.write(line + '\n');
function fail(id) {
  output(JSON.stringify({jsonrpc:'2.0', id, error:{code:-32001,
    message:'MCP 子进程中断，未重放请求。请先核对写入回执。'}}));
}
function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}
function stop(child) {
  if (!child) return;
  clearTimeout(child.timer);
  child.proc.stdin.end();
  if (child.proc.exitCode === null) setTimeout(() => child.proc.kill(), 3000).unref();
}
function deliver(line) {
  const message = parse(line);
  if (message?.id != null) {
    if (message.method) pending.add(message.id);
    else reverse.delete(message.id);
  }
  active.proc.stdin.write(line + '\n');
}
function flush() {
  const queue = waiting;
  waiting = [];
  for (const line of queue) {
    if (active) deliver(line);
    else {
      const message = parse(line);
      if (message?.method && message.id != null) fail(message.id);
    }
  }
}
function lost(child) {
  if (closed) return;
  if (candidate === child) {
    candidate = undefined;
    stop(child);
    flush();
  } else if (active === child) {
    active = undefined;
    for (const id of pending) fail(id);
    pending.clear();
    reverse.clear();
  }
}
function receive(child, line) {
  if (closed) return;
  const message = parse(line);
  if (candidate === child) {
    if (message?.id !== initialize.id || message.method) return;
    if (message.result?.protocolVersion !== protocolVersion || !message.result?.capabilities?.tools) return lost(child);
    clearTimeout(child.timer);
    const old = active;
    active = child;
    candidate = undefined;
    child.proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    stop(old);
    flush();
    return;
  }
  if (active !== child) return;
  if (message?.id != null) {
    if (message.method) reverse.add(message.id);
    else {
      pending.delete(message.id);
      if (!ready && message.id === initialize?.id) protocolVersion = message.result?.protocolVersion;
    }
  }
  output(line);
}
function launch(path) {
  const proc = spawn(process.execPath, [path, ...process.argv.slice(2)], {
    stdio:['pipe','pipe','inherit'], windowsHide:true, env:{...process.env,PROJECT_CONTEXT_KEEP_OUTDATED_SERVERS:'1'}
  });
  const child = {proc, path};
  createInterface({input:proc.stdout, crlfDelay:Infinity}).on('line', line => receive(child,line));
  proc.once('close', () => lost(child));
  proc.once('error', () => lost(child));
  proc.stdin.on('error', () => { if (proc.exitCode === null) proc.kill(); });
  return child;
}
const input = createInterface({input:process.stdin,crlfDelay:Infinity});
input.on('line', line => {
  if (closed || !line.trim()) return;
  const message = parse(line);
  if (!ready && message?.method === 'initialize') initialize = message;
  if (!ready) {
    active ??= launch(desiredServer());
    deliver(line);
    if (message?.method === 'notifications/initialized' && protocolVersion) ready = true;
    return;
  }
  if (candidate) { waiting.push(line); return; }
  if (!pending.size && !reverse.size && message?.method && message.id != null) {
    const path = desiredServer();
    if (path !== active?.path) {
      waiting.push(line);
      candidate = launch(path);
      const child = candidate;
      child.timer = setTimeout(() => lost(child), 10000).unref();
      child.proc.stdin.write(JSON.stringify(initialize) + '\n');
      return;
    }
  }
  if (active) deliver(line);
});
function shutdown() {
  if (closed) return;
  closed = true;
  input.close();
  stop(candidate);
  stop(active);
}
input.on('close', shutdown);
process.stdout.on('error', shutdown);
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
