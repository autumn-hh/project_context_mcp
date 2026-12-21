import { expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectContextApp } from '../src/core/app.js';
import { collectProjectContext } from '../src/context/context-service.js';
import { splitGoals, rankGoals } from '../src/context/multi-goal.js';

it('bounds independent goals and leaves ordinary lists and duplicates alone', () => {
  expect(splitGoals('调整订单列表、库存和部署清单')).toEqual([]);
  expect(splitGoals('修复库存列表，同时更新库存列表')).toEqual([]);
  expect(splitGoals('修复库存列表并更新测试')).toEqual([]);
  expect(splitGoals('修复库存列表并更新支付模块')).toEqual(['修复库存列表', '更新支付模块']);
  expect(splitGoals('1. Fix parser\n2. add formatter and update docs\n3. remove cache\n4. add importer'))
    .toEqual(['Fix parser', 'add formatter', 'remove cache']);
  expect(splitGoals('fix parser and add formatter' + 'x'.repeat(4096))).toEqual([]);
});

it('fills a missing goal from indexed files without changing the head or candidate budget', async () => {
  const base = await mkdtemp(join(tmpdir(), 'multi-goal-'));
  const root = join(base, 'project');
  vi.stubEnv('PROJECT_CONTEXT_HOME', join(base, 'memory'));
  vi.stubEnv('PROJECT_CONTEXT_ALLOWED_ROOTS', base);
  vi.stubEnv('PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS', base);
  const app = await ProjectContextApp.create();
  try {
    await mkdir(root);
    for (let i = 0; i < 8; i++) await writeFile(join(root, 'parser' + i + '.ts'), 'export const parseInvoice' + i + ' = 1; // invoice parser');
    await writeFile(join(root, 'log.ts'), 'export function flushAuditLog() {}');
    const { id } = await app.openProject(root);
    await app.index(id);
    const db = app.projects.projectDatabase(id, {readonly:true});
    try {
      const baseline = collectProjectContext(db, app.projects.get(id), 'invoice parser').files.filter(f => f.path !== 'log.ts');
      expect(baseline.length).toBeGreaterThan(4);
      expect(rankGoals(db, root, 'fix invoice parser', baseline)).toBe(baseline);
      const query = 'fix invoice parser and update flushAuditLog';
      const result = rankGoals(db, root, query, baseline);
      expect(result.slice(0, 3)).toEqual(baseline.slice(0, 3));
      expect(result.map(f => f.score)).toEqual(baseline.map(f => f.score));
      expect(new Set(result.map(f => f.path)).size).toBe(baseline.length);
      expect(result.find(f => f.path === 'log.ts')?.hits[0]?.startLine).toBe(1);
      expect(rankGoals(db, root, query, result)).toEqual(result);
    } finally { db.close(); }
  } finally {
    app.close();
    vi.unstubAllEnvs();
    await rm(base, {recursive:true, force:true});
  }
});
