export interface QueryAnalysis {
  intent: "locate" | "modify" | "debug" | "impact" | "develop" | "explain";
  terms: string[];
  expandedTerms: string[];
}

// These are recall hints, never evidence that two project entities are equivalent.
const hints = new Map<string, string[]>([
  ["记忆", ["memory", "recall"]], ["召回", ["recall"]], ["检索", ["search", "retrieval"]],
  ["节点", ["graph", "node"]], ["文件检索", ["fileSearch", "findFiles"]],
  ["组装", ["compact", "context"]], ["预算", ["budget", "budgetTokens"]],
  ["采集", ["capture"]], ["详情", ["detail", "details"]], ["过期", ["expiry", "expiresAt"]],
  ["订单", ["order"]], ["支付时间", ["payTime", "paidAt", "pay_time"]],
  ["支付状态", ["payStatus", "paymentStatus"]], ["订单状态", ["orderStatus", "order_status"]],
  ["支付", ["payment"]], ["筛选", ["filter"]], ["导出", ["export"]],
  ["用户", ["user"]], ["登录", ["login"]], ["权限", ["permission"]],
  ["退款", ["refund"]], ["库存", ["inventory", "stock"]], ["商品", ["product"]],
  ["部署", ["deploy", "deployment"]], ["上线", ["deploy", "release"]],
  ["发布包", ["release", "artifact"]], ["回滚", ["rollback"]], ["迁移", ["migration"]],
]);
// Keep scope verification separate from broad search expansion. Each concept
// contributes at most one vote, even when several synonyms occur in a chunk.
const evidenceHints = new Map<string, string[]>([...hints,
  ['记忆', ['memory']], ['个人', ['user', 'personal']], ['图谱', ['graph']],
  ['关系图', ['graph']], ['扩展', ['extension', 'plugin']],
]);

const evidenceWord = new RegExp([...evidenceHints.keys()].sort((a, b) => b.length - a.length).join('|'), 'gu');
export function scopeEvidenceGroups(query: string, title: string): string[][] {
  const concepts = new Set(query.slice(0, 2048).match(evidenceWord));
  return [...concepts].filter(term => title.includes(term)).slice(0, 8)
    .map(term => evidenceHints.get(term)!.map(alias => alias.toLowerCase()));
}

const businessWord = new RegExp('(' + [...hints.keys()].sort((a, b) => b.length - a.length).join('|') + ')', 'gu');
const filler = /帮我|请问|一下|看一下|为什么|哪里|怎么|找到|查找|这个|新增|增加|修改|修复|管理|页面|功能|同时|支持|之后|逻辑|一个|的/gu;
const stopWords = new Set(["a", "the", "to", "in", "of", "and", "please", "find", "show", "me", "fix", "modify", "add"]);

function detectIntent(query: string): QueryAnalysis["intent"] {
  if (/影响|依赖|谁在调用|\bimpact\b/iu.test(query)) return "impact";
  if (/排查|错误|报错|异常|失败|为什么|修复|\b(debug|bug|fix|error)\b/iu.test(query)) return "debug";
  if (/修改|调整|更新|优化|\b(modify|change|update|refactor)\b/iu.test(query)) return "modify";
  if (/新增|增加|添加|实现|\b(add|create|implement)\b/iu.test(query)) return "develop";
  if (/解释|理解|原理|\bexplain\b/iu.test(query)) return "explain";
  return "locate";
}

export function analyzeQuery(query: string): QueryAnalysis {
  const input = query.trim().slice(0, 2048);
  const paths: string[] = [];
  const words: string[] = [];
  const parts: string[] = [];
  for (const [token] of input.matchAll(/[\p{L}\p{N}_.:/\\-]+/gu)) {
    if (!/[\p{L}\p{N}]/u.test(token)) continue;
    if (/[/\\]|\.[a-z0-9]+$/i.test(token)) {
      paths.push(token);
      continue;
    }
    for (const [word] of token.matchAll(/\p{Script=Han}+|[\p{Script=Latin}\d_-]+|[\p{L}\p{N}]+/gu)) {
      if (!/[\p{L}\p{N}]/u.test(word)) continue;
      if (/\p{Script=Han}/u.test(word)) {
        words.push(...word.split(businessWord).flatMap(piece => hints.has(piece) ? [piece] : piece.split(filler))
          .filter(piece => piece.length >= 2));
      } else if (word === input || !stopWords.has(word.toLowerCase())) {
        words.push(word);
        const split = word.split(/[_-]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
        if (split.length > 1) parts.push(...split.filter(part => part.length >= 2).map(part => part.toLowerCase()));
      }
    }
  }
  const terms = [...new Set([...paths, ...words, ...parts])].slice(0, 12);
  const direct = new Set(terms.map(term => term.toLowerCase()));
  const actions: string[] = [];
  if (terms.includes('记忆') && /检索|召回|查找/.test(input)) actions.push('recallMemories', 'relatedGraphMemories');
  if (terms.includes('检索') && input.includes('文件')) actions.push('findFiles', 'rankFiles');
  if (terms.includes('预算') && /组装|上下文/.test(input)) actions.push('compactContext', 'packCompact');
  if (terms.includes('详情') && input.includes('采集')) actions.push('detailSession', 'saveDetail');
  const expandedTerms = [...new Set([...actions, ...terms.flatMap(term => hints.get(term) ?? [])])]
    .filter(term => !direct.has(term.toLowerCase())).slice(0, 8);
  return { intent: paths.length === 1 && input === paths[0] ? "locate" : detectIntent(input), terms, expandedTerms };
}
