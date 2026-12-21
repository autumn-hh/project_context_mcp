import { expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectContextApp } from '../src/core/app.js';

it('disambiguates scopes and retains evidence for separate modules under candidate pressure', async () => {
  const base = await mkdtemp(join(tmpdir(), 'file-facets-'));
  const root = join(base, 'project');
  vi.stubEnv('PROJECT_CONTEXT_HOME', join(base, 'memory'));
  vi.stubEnv('PROJECT_CONTEXT_ALLOWED_ROOTS', base);
  vi.stubEnv('PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS', base);
  const app = await ProjectContextApp.create();
  try {
    const fixture = async (path: string, content: string) => {
      await mkdir(dirname(join(root, path)), {recursive: true});
      await writeFile(join(root, path), content);
    };
    const admin = 'src/features/cms/noticeList.ts';
    const portal = 'portal/noticeList.ts';
    await fixture(admin, '// 通知公告');
    await fixture(portal, '// 通知公告');
    await fixture('src/operations/inventory.ts', 'export const count = 1');
    await fixture('docs/operations/deployment.md', '# 服务发布');
    await fixture('theme-v2/css/theme.css', '.card { display: grid }');
    await fixture('src/note.ts', '// 查看 invoice_list 的实现');
    await fixture('docs/tools.md', '# 查看 invoice_list 的实现');
    await fixture('src/server.ts', [
      '// register("invoice_list", () => app.wrong())',
      'register("invoice_list", {}, async () => { await app.ensureReady(); return app.listInvoices(); });',
      'register("invoice_save", {}, () => app.saveInvoice());',
    ].join('\n'));
    await fixture('src/invoices.ts', '// listInvoices\nexport function listInvoices() { return []; }');
    await fixture('src/other.ts', 'export function saveInvoice() {}');
    for (let i = 0; i < 70; i++) await fixture('order/' + i + '.ts', '// 订单列表');
    const {id} = await app.openProject(root);
    await app.index(id);
    const lookup = '查看 invoice_list 的实现';
    const implementation = app.findFiles(id, lookup, 2).files;
    expect(implementation.map(f => f.path)).toEqual(['src/invoices.ts', 'src/server.ts']);
    expect(implementation[1]?.ranges[0]?.startLine).toBe(2);
    expect(app.findFiles(id, 'invoice_list 实现文档', 1).files[0]?.path).toBe('docs/tools.md');
    expect(app.findFiles(id, '查看 listInvoices 的定义', 1).files[0]).toMatchObject({path:'src/invoices.ts', ranges:[{startLine:2}]});
    expect(app.findFiles(id, '新版卡片样式', 5).files.map(f => f.path)).toContain('theme-v2/css/theme.css');
    expect(app.findFiles(id, '修复后台通知公告标题', 1).files[0]?.path).toBe(admin);
    expect(app.findFiles(id, '修复门户通知公告标题', 1).files[0]?.path).toBe(portal);
    expect(app.findFiles(id, '后台通知公告 ' + portal, 1).files[0]?.path).toBe(portal);
    const query = '调整订单列表、库存和部署清单';
    const files = app.findFiles(id, query, 3).files;
    expect(files.map(file => file.path)).toEqual(expect.arrayContaining(['src/operations/inventory.ts', 'docs/operations/deployment.md', expect.stringMatching(/^order\//)]));
    expect(files.map(file => file.score)).toEqual(files.map(file => file.score).sort((a,b) => b-a));
    expect(app.context(id, query).relevant.slice(0, 3).map(hit => hit.source)).toEqual(files.map(file => file.path));
  } finally {
    await app.close();
    vi.unstubAllEnvs();
    await rm(base, {recursive:true, force:true});
  }
});
