import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { fileLimit, retrievalHints } from '../src/context/retrieval-hints.js';

it('limits hints to related indexed paths and respects historical cutoffs', () => {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE tasks(id,goal,status,completed_at,checkpoint_json); CREATE TABLE sources(path); INSERT INTO sources VALUES ('cms/a.ts'),('portal/a.ts'),('b.ts'),('c.ts')");
  const goal = '修复后台通知公告标题';
  const add = db.prepare("INSERT INTO tasks VALUES (?,?,'completed',?,?)");
  add.run('task_a',goal,'2026-01',JSON.stringify({changedFiles:['cms/a.ts','portal/a.ts','missing.ts']}));
  add.run('task_b',goal,'2026-02',JSON.stringify({changedFiles:['b.ts']}));
  const notes = [{status:'active' as const,type:'lesson' as const,title:'通知公告标题',scope:['c.ts']}];
  expect([...retrievalHints(db,goal,notes,'2026-02').keys()]).toEqual(['cms/a.ts']);
  expect([...retrievalHints(db,goal,notes).keys()]).toEqual(['c.ts','b.ts','cms/a.ts']);
  expect(retrievalHints(db,'调整后台页面布局',notes).size).toBe(0);
  expect(retrievalHints(db,'继续 task_b',[]).get('b.ts')).toBe('相关历史任务');
  db.close();
});

it('scales file candidates by query scope and budget', () => {
  expect(fileLimit('src/a.ts',3000)).toBe(8);
  expect(fileLimit('订单、库存和部署',3000)).toBe(36);
  expect(fileLimit('订单、库存和部署',800)).toBe(10);
  expect(fileLimit('搜索相关文件',3000)).toBe(24);
});
