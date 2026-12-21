// Module, declaration, indexed description, then three independent requests.
export const modules = [
  ["orders/filter","filterOrders","订单筛选","订单筛选条件是在哪里处理的","订单 filter 不生效","order list filters"],
  ["orders/status","updateOrderStatus","订单状态","订单状态更新失败","orderStatus 是谁更新的","update order status"],
  ["payments/time","parsePaidAt","支付时间","支付时间为什么显示不对","怎么解析 paidAt","parse payment time"],
  ["payments/status","syncPaymentStatus","支付状态","订单支付状态同步报错","paymentStatus 同步在哪","sync payment status"],
  ["refunds/export","exportRefunds","退款导出","帮我查下退款导出的逻辑","refund 导出文件异常","export refunds"],
  ["stock/reserve","reserveInventory","库存预占","库存预占失败后怎么处理","inventory 预占","reserve inventory"],
  ["products/filter","filterProducts","商品筛选","商品筛选查不到结果","product 筛选条件","filter products"],
  ["accounts/login","loginUser","用户登录","用户登录失败了帮忙排查","用户 login 入口","user login"],
  ["accounts/access","checkPermission","权限检查","用户权限检查在哪里","permission 检查报错","check permission"],
  ["release/deploy","deployService","服务部署","服务部署失败了看一下","部署 service","deploy service"],
  ["release/rollback","rollbackRelease","版本回滚","版本回滚流程怎么走","release 回滚异常","rollback release"],
  ["storage/migrate","applyMigration","数据迁移","数据迁移怎么执行的","migration 执行顺序","apply migration"],
  ["memory/recall","recallMemories","记忆召回","历史记忆是怎么召回的","memory 召回结果太少","recall memories"],
  ["memory/graph","relatedGraphMemories","记忆节点","关联记忆节点怎么找","graph 里关联的记忆","related graph memories"],
  ["search/files","findFiles","文件检索","文件检索能找到哪些文件","文件 search 入口","find files"],
  ["search/rank","rankFiles","文件排序","检索后文件排序如何计算","rank 文件权重","rank files"],
  ["context/budget","packCompact","组装预算","上下文组装预算如何调整","compact 预算不足","pack compact budget"],
  ["monitor/capture","saveDetail","详情采集","组装详情采集如何保存","detail 采集写入","save detail capture"],
  ["monitor/expiry","expireDetails","详情过期","采集详情过期怎么清除","details 过期清理","expire details"],
  ["cache/evict","evictCache","缓存淘汰","缓存淘汰机制是什么","cache 淘汰时机","evict cache"],
  ["billing/total","calculateTotal","账单合计","账单合计金额计算出错","total 合计不对","calculate bill total"],
  ["billing/invoice","issueInvoice","发票开具","发票开具在哪里处理","invoice 开具失败","issue invoice"],
  ["shipping/track","trackParcel","包裹跟踪","包裹跟踪查不到了","parcel 跟踪记录","track parcel"],
  ["shipping/fee","estimateFreight","运费预估","运费预估逻辑看一下","freight 预估不准","estimate freight"],
  ["catalog/sort","sortCatalog","目录排序","目录排序为什么乱了","catalog 排序字段","sort catalog"],
  ["reports/render","renderReport","报表渲染","报表渲染一片空白","report 渲染异常","render report"],
  ["reports/archive","archiveReport","报表归档","报表归档任务在哪里","archive 报表任务","archive report"],
  ["notifications/mail","sendMail","邮件发送","邮件发送失败帮我看看","mail 发送超时","send mail"],
  ["notifications/retry","retryDelivery","投递重试","投递重试次数在哪里控制","delivery 重试规则","retry delivery"],
  ["calendar/schedule","scheduleEvent","日程安排","日程安排冲突怎么处理","event 日程冲突","schedule event"],
] as const;

// Keep indexed evidence separate from memory prose. Sibling directories are
// deliberately similar to exercise path boundaries when a target is explicit.
export const fixtures = {
  budget: ["docs/guide.md", "compact 模式支持自动预算", "compact 自动预算动态预读"],
  recall: ["src/ledger/entry.ts", "// 记忆 召回", "本地采用有界记忆召回与保守去重"],
  shipping: ["src/freight/fee.ts", "// 运费按重量分段计价", "运费重量分段计价规则"],
  invoice: ["src/billing/receipt.ts", "// 发票红冲需关联原单", "发票红冲关联原单"],
  missing: ["src/legacy/archive.ts", "// 已下线", "仓库调拨审批流程"],
} as const;

type Key = keyof typeof fixtures;
export const cases: Array<[query: string, expected: Key | null]> = [
  ["组装预算如何动态调整", "budget"],
  ["本地采用有界记忆召回与保守去重", "recall"],
  ["运费重量分段计价规则", "shipping"],
  ["发票红冲关联原单", "invoice"],
  ["docs/guide.md 自动预算动态预读", "budget"],
  ["src/ledger/entry.ts 有界记忆召回", "recall"],
  ["src/freight/fee.ts 运费重量分段计价", "shipping"],
  ["src/billing/receipt.ts 发票红冲关联原单", "invoice"],
  ["docs/guide-old.md 自动预算动态预读", null],
  ["src/ledger-old/entry.ts 本地采用有界记忆召回与保守去重", null],
  ["src/freightx/fee.ts 运费重量分段计价规则", null],
  ["src/billing/other.ts 发票红冲关联原单", null],
  ["仓库调拨审批流程", null],
  ["请解释一下排班冲突的解决流程", null],
];
