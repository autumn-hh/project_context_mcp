// Path hints affect file navigation only. They never establish memory scope.
const vocabulary = [
  ['后台|管理端|管理台', 'admin|cms|backoffice'],
  ['门户|前台', 'portal'],
  ['工作台|仪表盘', 'workbench|dashboard|workspace'],
  ['通知公告|公告', 'notice|announcement'],
  ['选择组件|选择器', 'selector|select|picker'],
  ['部署|上线', 'deploy|deployment|release'],
  ['验收', 'acceptance|verification|verify'],
  ['测试', 'test|tests|spec'],
  ['订单', 'order|orders'], ['库存', 'inventory|stock'],
  ['退款', 'refund|refunds'], ['商品', 'product|products'],
] as const;

const concepts = vocabulary.map(([names, aliases]) => ({ names: names.split('|'), aliases: aliases.split('|') }));
const [admin, portal] = concepts;

export function fileFacets(query: string) {
  const clauses = query.slice(0, 2048).replace(/\S+\.[a-z0-9]+(?=\s|$)/gi, ' ')
    .split(/[、，,；;\n]|以及|和|与/u).slice(0, 12);
  const groups = clauses.map(clause => concepts.filter(c => c.names.some(n => clause.includes(n))))
    .filter(group => group.length).slice(0, 6);
  const multiple = new Set(groups.map(group => group.map(c => c.names[0]).join(','))).size > 1;
  const requested = [...new Set(groups.flat())].filter(c => multiple || c === admin || c === portal ||
    ['工作台', '通知公告', '选择组件', '验收'].includes(c.names[0]!));
  const opposite = requested.includes(admin!) !== requested.includes(portal!)
    ? requested.includes(admin!) ? portal : admin : undefined;
  return {
    aliases: requested.filter(c => multiple || c !== admin && c !== portal)
      .flatMap(c => c.aliases.slice(0, 2)).slice(0, 12),
    multiple,
    match(path: string, content: string) {
      if (!requested.length) return { labels: [], coverage: [], conflict: false };
      const words = new Set(path.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/));
      const inPath = (c: typeof concepts[number]) => c.aliases.some(alias => words.has(alias)) || c.names.some(n => path.includes(n));
      const matched = requested.filter(inPath);
      const labels = matched.map(c => c.names[0]!);
      const conflict = opposite && inPath(opposite) && !matched.some(c => c === admin || c === portal);
      const coverage = groups.filter(g => g.every(c => matched.includes(c) || c.names.some(n => content.includes(n))))
        .map(g => g.map(c => c.names[0]).join(''));
      return { labels, coverage, conflict };
    },
  };
}
