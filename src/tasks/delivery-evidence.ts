import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, win32 } from 'node:path';
import { z } from 'zod/v4';
import { summarizeVerification, type VerificationResult } from './task-verification.js';

const filePath = z.string().min(1).max(1024);
const pushTarget = z.object({
  remote: z.string().max(120).regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/),
  branch: z.string().max(240).regex(/^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/).refine(name => !name.includes('..') && !name.includes('//') && !name.endsWith('/')),
}).strict();
export const expectedDeliveriesSchema = z.array(z.union([
  z.object({kind:z.literal('artifact'),path:filePath,launch:z.boolean().optional()}).strict(),
  z.object({kind:z.literal('deleted'),path:filePath}).strict(),
  z.object({kind:z.literal('commit'),push:pushTarget.optional()}).strict(),
])).max(100);
export type ExpectedDeliveries = z.infer<typeof expectedDeliveriesSchema>;
export const deliveriesSchema = z.array(z.union([
  z.object({ kind: z.literal('artifact'), path:filePath, launchCommand:z.string().trim().min(1).max(1024).optional() }).strict(),
  z.object({ kind: z.literal('deleted'), path:filePath }).strict(),
  z.object({ kind: z.literal('commit'), revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i), push:pushTarget.optional() }).strict(),
])).max(100);
export type DeliveryEvidence = z.infer<typeof deliveriesSchema>;

// Never follow a junction or symlink to verify another project's files.
function inspect(root: string, path: string, kind: 'artifact'|'deleted'|'source', start?:number) {
  const parts = path.split(/[\\/]/);
  if (isAbsolute(path) || win32.isAbsolute(path) || path.includes(':') ||
      parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) return false;
  let current = root;
  for (const [index,part] of parts.entries()) {
    current = join(current,part);
    const stat = lstatSync(current,{throwIfNoEntry:false});
    if (!stat) return kind === 'deleted';
    if (stat.isSymbolicLink()) return false;
    if (index === parts.length - 1) {
      if (kind === 'deleted' || !stat.isFile()) return false;
      if (kind === 'source') return true;
      // Windows file timestamps can lead the wall clock by one system tick.
      return stat.size > 0 && (start === undefined || (stat.mtimeMs >= start && stat.mtimeMs <= Date.now()+32));
    }
    if (!stat.isDirectory()) return false;
  }
  return false;
}

function git(root: string, ...args:string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync('git',args,{
    cwd:root, env:{...env,GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1'}, encoding:'utf8',
    stdio:['ignore','pipe','ignore'], timeout:2000, windowsHide:true, maxBuffer:16384,
  }).trimEnd();
}

function head(root:string) {
  const [top,revision] = git(root,'rev-parse','--show-toplevel','--verify','HEAD^{commit}').split(/\r?\n/);
  return top && !relative(root,realpathSync(top)) ? revision : undefined;
}

interface Context {
  expected?:ExpectedDeliveries | undefined;
  verification?:VerificationResult[];
  reservedAt?:string | undefined;
}

export function deliveryIssue(root: string, changedFiles: string[], deliveries: DeliveryEvidence = [], context:Context = {}) {
  for (const goal of context.expected ?? []) {
    const covered = deliveries.some(item => {
      if (goal.kind === 'commit') return item.kind === 'commit' && (!goal.push ||
        item.push?.remote === goal.push.remote && item.push.branch === goal.push.branch);
      if (goal.kind === 'deleted') return item.kind === 'deleted' && item.path === goal.path;
      return item.kind === 'artifact' && item.path === goal.path && (!goal.launch || !!item.launchCommand);
    });
    if (!covered) return '缺少计划交付凭据 ' + (goal.kind === 'commit' ? 'Git' : goal.path);
  }
  if (!changedFiles.length && !deliveries.length) return;
  const start = context.reservedAt === undefined ? undefined : Date.parse(context.reservedAt);
  const {current} = summarizeVerification(context.verification ?? []);
  const passed = new Map(current.filter(result => result.passed).map(result => [result.command.trim(), result.summary?.trim()]));
  try {
    const project = realpathSync(root);
    if (!lstatSync(project).isDirectory() || relative(root,project)) return '项目根目录发生变化';
    const deleted = new Set<string>();
    let revision: string | undefined;
    for (const item of deliveries) {
      if (item.kind === 'commit') {
        revision ??= head(project);
        if (!revision || revision !== item.revision.toLowerCase()) return '申报提交与项目当前 HEAD 不一致';
        if (item.push) {
          const {remote,branch} = item.push;
          const ref = 'refs/heads/'+branch;
          const output = passed.get('git ls-remote --heads '+remote+' '+ref);
          // Compare the submitted observation with a local tracking ref. Never contact remotes in the database transaction.
          if (!output || output.split(/\s+/).join(' ') !== revision+' '+ref) return '缺少匹配的 Git 远端分支查询回执';
          try {
            if (git(project,'rev-parse','--verify','refs/remotes/'+remote+'/'+branch) !== revision) return 'Git 远端跟踪引用与申报提交不一致';
          } catch { return '无法核实 Git 远端跟踪引用'; }
        }
      } else {
        if (!inspect(project,item.path,item.kind,start)) return (item.kind === 'artifact' ? '产物缺失、为空、时间不符或路径无效 ' : '删除结果无法确认 ') + item.path;
        if (item.kind === 'artifact' && item.launchCommand) {
          const command = item.launchCommand.trim();
          const output = passed.get(command);
          const path = item.path.replaceAll('\\','/');
          const args = command.replaceAll('\\','/').match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
          if (!output || !args.some(arg => arg.replace(/^['"]|['"]$/g,'').replace(/^\.\//,'') === path)) return '缺少产物启动验证记录 ' + item.path;
        }
        if (item.kind === 'deleted') deleted.add(item.path);
      }
    }
    for (const path of new Set(changedFiles)) {
      if (!deleted.has(path) && !inspect(project,path,'source')) return '变更文件缺失或路径无效 ' + path;
    }
  } catch {
    return '无法读取项目文件或核实 Git 提交';
  }
}
