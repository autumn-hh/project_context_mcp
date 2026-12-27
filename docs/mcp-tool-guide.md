# 按工作场景选择 MCP 工具

### 工作台集成与代码检索

默认本地服务的 `project_build_info({})` 返回包名、运行版本和能力标志，无需项目 ID。精简工具集保持原有清单。接入其他版本时先检查 `tools/list` 是否声明所需参数，旧服务可能忽略未知参数。

- `project_search` 默认使用 `view: "full"`，保留原有文件、符号和活跃记忆检索。
- `codeOnly: true` 只在已索引文件片段和符号中检索，包含仓库文档。完整视图仍包含原文。
- `view: "model"` 始终启用代码隔离，只返回项目 ID、类型、相对路径、起始行和匹配提示。索引未完成时检查 `structuredContent.partial` 和警告，空结果不能证明没有匹配。

这些参数只控制本次查询。调用方仍需校验项目授权、文件路径和目标版本，并限制可调用的工具。

### 同一会话重复检索

预计会重复查询且能保留文件列表时，首次 `project_context` 使用 `format="compact", reuse="start"`。下次保持相同项目、线程、任务和查询，把上次返回的 `reuse.id` 传入 `reuse`。每次仍重新检索，警告、证据和预算以本次响应为准。

若有 `reuse.order`，按顺序重建排名。正数引用上次已还原的列表，负数引用本次 `files`，两者均从 1 开始。例如 `[2,-1,1]` 表示旧第 2 项、本次第 1 项、旧第 1 项。未引用的旧项不再保留。缺少 order 时直接用本次列表替换。上下文压缩或丢失基线后重新传 start。

服务仅在内存保留最多 64 份摘要，15 分钟有效。索引内容、路径或行号变化会重新返回该项。预算不足时可能不附带快照。省略 reuse 可始终获取常规结果。

在仓库根目录构建后，Node.js 客户端可为每个会话创建一个读取器。它只保留最近一次排名，自动还原文件列表。现有 Codex 连接需要客户端接入才能自动复用。

```js
import { createCompactReader } from './dist/mcp/compact-client.js';
const read = createCompactReader(client);
const result = await read({ projectId, taskId, task: '定位预算计算' });
```

优先阅读命中文件。缺路径时用 `project_find_files`，缺片段时用 `project_search`。工作台的文件复用净收益扣除建立快照的开销，仅估算响应 Token 差额，实际费用取决于客户端组装和模型计费。

进入仓库先调用 `storage_status` 和 `project_open`，后续本地调用复用返回的 `projectId`。日常开发先用 `project_context` 获取任务背景，需要定位文件时用 `project_find_files`，需要核对原文时用 `project_search`。已有充分证据就可以开始工作，无需遍历整套工具。

日常打开可选 `project_open(mode="auto")`，复用健康的监听和近期索引。首次检索使用 `format="compact"`，省略 `budgetTokens` 以允许动态调整。显式预算保持固定。先看警告和 `budget.omitted`，再按 `next` 建议补查。建议不会自动发起调用。

例如要「给订单页增加支付时间筛选」，把整句话作为 `project_context.task`，核对约束、命中文件和行号，再检查调用方与测试。缺路径时用 `project_find_files`，缺具体字段或异常原文时用 `project_search`。如果提示规则或警告遗漏，先缩小范围复核。

四个检索工具均可传入当前任务的 `taskId`，仅供本地监测。Codex 同一连接、线程和项目有有效任务绑定时可自动关联，显式 ID 优先。监测默认只保存任务关联摘要、阶段耗时和预算等统计，旧数据缺少的采样无法补算。按项目临时开启[组装详情](../README.md#mcp-监测)可查看后续单项目调用的请求和返回。关联率反映检索覆盖，无法证明模型采纳了建议或节省了多少时间。

## 一次获取前后端线索

两个仓库分别完成注册后，调用一次 `project_context` 即可联查。下例中的项目 ID 用各自 `project_open` 返回的值替换。

```json
{
  "projectId": "prj_front",
  "relatedProjectIds": ["prj_back"],
  "task": "核对物品柜上线所需的部署路径和发布包",
  "format": "compact"
}
```

省略 `budgetTokens` 时，精简模式先合并同源代码关系，从 1,000 Token 起按实际内容以 500 为步长扩容。定位上限 3,000，解释、修改和开发上限 4,500，排错、影响分析、续办和发布上限 6,000。每多一个有候选的仓库，上限增加 1,500，总上限 10,000。达到上限后仍会尝试缩短普通记忆预览。排错和影响分析优先保留首选文件的直接关系，续办和发布优先保留任务记录。自动单仓组装在窗口余量至少 40% 时，如遗漏规则、警告或优先证据，会在内存中尝试额外增加最多 1,000 Token 的上限。仅在减少关键遗漏且不增加规则或警告遗漏时采用，见 `budget.priorityBoost`。历史增量和本次增量合计仍受窗口限制与总上限约束。需要固定预算时可传 500 至 100,000，如 `"budgetTokens": 1200`。

自动模式返回 `budget.automatic=true`，`requestedTokens` 是本次分配额度，`usedTokens` 是实际估算量。通过 `omitted` 和 `shortened` 判断遗漏和缩短情况。预算按单次调用计算。

自动模式还会根据会话余量限制上限。Codex 客户端通过请求的 `_meta.threadId` 匹配本地 `CODEX_HOME/sessions` 中的 UUIDv7 线程，最多读取末尾 256 KiB。用窗口容量减去最近一次 `last_token_usage.total_tokens` 估算余量。新消息和工具输出可能尚未计入。压缩后尚无新样本、样本超过 120 秒、线程无法匹配或数据异常时沿用任务预算。设置 `PROJECT_CONTEXT_SESSION_WINDOW=0` 可关闭采样。其他客户端可按请求传入 `_meta["project-context/sessionWindow"]`，包含整数 `windowTokens`、`usedTokens`、毫秒时间戳 `sampledAt` 和可选的近期压缩次数 `compactions`。

估算剩余比例 ≥40%、20%–<40%、10%–<20%、5%–<10% 时分别使用原上限的 100%、75%、50%、25%。尽量预留窗口的 5%（最多 2,048 Token）。低于 5% 时上限降到 500，优先装入规则、警告，再尝试任务摘要和文件。恢复响应可动用预留量，结构化结果估算值不超过采样余量。连基本字段也放不下时返回 `CONTEXT_WINDOW_EXHAUSTED`。估算不含 MCP 封装和后续消息，规则仍可能放不下，请检查遗漏计数。

自动单仓请求有新鲜样本、余量至少 40% 且空间充足时，读取近 7 天同项目同意图最近 32 个合格样本，按请求去重取最近 5 个。至少 3 个遗漏文件或证据时，上限增加 500，5 个全部遗漏证据且预留后有至少 7,000 Token 时改为增加 1,000，见 `budget.historyBoost`。最近两个不同请求均无文件或证据遗漏时恢复原上限。样本只统计未降档的自动单仓请求。工作台将相隔超过 5 分钟的同参查询视作首查，完整首查要求没有遗漏和缩短。截断后复查率只纳入已观察满 5 分钟的首查。同结果复查的可节省量是估算上限，无法据此判断复查是否必要。

Codex 线程启动、更新或重新打开执行中或待验收任务后，每 15 秒采样。低于 10% 准备书签，低于 5% 或准备后检测到压缩时写入存储目录的 `context-recovery.sqlite`。按项目与线程的组合哈希保存任务 ID 和时间，7 天后失效，最多同时观察 32 个绑定，闲置 30 分钟停止。可通过上述环境变量关闭。仍需用 `task_checkpoint` 记录实际进展，书签仅指向已保存的任务日志。

精简模式输入“继续”时，自动预算优先使用本线程书签。没有有效书签时列出最近最多 3 个执行中或待验收的候选。跨会话可直接指定任务 ID，优先级最高。通过 `task_query` 与 `task_history` 核实完整记录。读取不会改变任务状态。

有样本时 `budget.session` 返回来源、采样时间、窗口、用量、余量及调整前后上限。监测大屏按筛选范围展示最近一次成功精简调用的快照。压缩次数仅统计读取范围内的 compacted 记录。监测记录不保存线程 ID 或会话原文。

1. 从 `structuredContent.result` 读取 `files`，按项目 ID、路径和行号核对原文。先为每个仓库选首条，再按预算补充。文件已经完成排序，命中后无需再用相同描述查找文件。
2. 查看 `warningCount`、`warnings` 和 `budget.truncated`。警告数超过已展示数量时增加预算或分仓查询。不要截取序列化 JSON。长文本响应附带最多 500 字符的结构化结果提示，完整内容保留在结构化字段。
3. 查看 `evidence` 中的约束、任务和代码关系。长记忆只提供预览，按 ID 核对详情。发布和续办会从每个项目最近 60 条已完成任务中选最多 3 条线索。历史记录需要与当前 Git 版本、备份和回滚方案交叉核验。
4. `metrics` 提供耗时、候选数、返回数与重复调用次数。计数只保留当前服务实例最近 128 种请求的摘要哈希和次数，重启清零。预算为结果 JSON 的估算值，不含协议外层。

支持 `auto`、`locate`、`modify`、`debug`、`impact`、`develop`、`explain`、`release` 和 `resume` 意图。排错和影响分析优先展示代码关系。指定非默认意图或关联项目会启用精简格式，与显式 `full` 互斥。关联范围最多增加三个已登记、未归档且路径已授权的项目。详情见[索引刷新](index-readiness.md)、[索引诊断](index-validity.md)和[任务活动](task-workflow.md)。

## 开发精简模式

执行 `node dist/mcp/server.js --development-tools` 可将本地工具清单缩减到 23 项。日常模式 `--daily-tools` 保留 16 项，省去项目列表、健康检查、手动索引、定义定位、记忆列表、任务指令和重开任务。两个参数和 `--legacy-tools` 三者互斥。启动参数只影响当前服务的工具注册，资源与提示词保留，权限仍由现有访问控制决定。

- 项目和检索保留 storage_status、project_open、project_list、project_health、project_doctor、project_index、project_context、project_find_files、project_search、project_definition。
- 记忆保留 memory_remember、memory_list、memory_candidates、memory_candidate_accept、memory_candidate_reject。
- 任务保留 task_start、task_checkpoint、task_query、task_history、task_instruction、task_reopen、task_complete、task_cancel。

需要备份、同步、维护、实体审核或用户记忆管理时，去掉该参数并重新连接。默认模式保留全部本地工具。

文件检索的 `mappings` 列出项目词语、标识符、来源和行号。支持静态 Vue 表单、部分字段注释和已审核的无作用域别名。最多检查 32 个候选片段并返回 8 条提示。目录推断的模块和同名字段只用于排序，不能证明调用关系。

## 追踪前后端接口

将「修改入账日期」或「POST /ledger/list 影响分析」传给 `project_find_files` 的 `query`。查看 `files[].reasons` 中的请求方法、路径、文件和行号。也可以把相同需求传给 `project_context`，按上下文预算获取相关代码片段。

检索会从 Vue 表单或靠前的前端文件出发，检查当前文件和一层导入函数中的静态请求。它按 HTTP 方法和路径匹配 Spring 映射，再沿已解析的调用查找参数类型、服务、Mapper 和 MyBatis XML。影响分析还会查找直接导入或调用这些文件的代码。一次最多展开 4 条路由，每条路由最多追踪 4 层、12 个方法，总计最多补充 20 个文件。

页面使用了某个接口，只能说明两者有关联。要确认具体字段是否传入请求，请核对参数构造和序列化代码。动态 URL、网关改写、重复路由、多个实现和跨片段 XML 可能使追踪提前结束。候选实现仍需核实运行时绑定。

## 代码语义检索

项目配置本地向量插件并启用 `--include-code` 后，运行 `embeddings rebuild` 更新缓存。MCP 的文件检索和任务上下文会自动加入语义候选，命中原因中显示余弦相似度。普通 `project_search` 仍可用于核对字面命中。配置、增量更新和限制见[检索扩展](search-extensions.md)。

## 本地默认工具

### 进入项目与阅读代码

| 工具 | 何时调用 |
| --- | --- |
| `project_build_info` | 查看运行版本和集成能力，无需打开项目。 |
| `storage_status` | 确认本地持久化存储已配置。 |
| `project_open` | 传仓库绝对路径，登记或打开项目、增量索引并启动当前进程的变更监视。 |
| `project_context` | 按任务组装记忆、进度、代码和关系，用 `budgetTokens` 限制上下文。 |
| `project_find_files` | 按需求、路径或符号查找去重文件、命中原因及每个文件最多三段行号。 |
| `project_search` | 阅读代码片段、符号和生效记忆，同一文件可命中多次。 |
| `project_search_enhanced` | 对项目记忆和可选代码片段做混合检索。依赖显式配置的向量插件，检查返回模式与回退警告。 |
| `project_definition` | 已知文件与光标位置时，通过已配置的可信 LSP 查定义。行、列从零开始，列按 UTF-16 计数。 |
| `project_watch` | 通过 action 查看、启动或停止本进程的监视器。重启后重新打开项目。 |
| `project_index` | `verifyContent: true` 强制复核内容。传完整 `expectedRevision` 时强制复核并在扫描前后检查 Git HEAD 和工作区清洁状态。回执 `gitBlobsVerified: false`，未逐个比对 Git 对象。后置检查失败时保留已写入的索引。 |

### 跟踪执行与验收

| 工具 | 何时调用 |
| --- | --- |
| `task_list` | 按项目与状态快速查看任务，避免重复立项。 |
| `task_query` | 需要跨项目检索、按阶段筛选、排序或分页时使用。 |
| `task_start` | 建立有目标和验收条件的任务。未排期工作设为 backlog。可选 requestId 按项目和来源去重。同一编号与相同初始参数返回当前状态，参数冲突拒绝，省略编号仍会新建。 |
| `task_checkpoint` | 写入进展、风险和验证证据。省略字段保留原值，数组整体替换，空数组清空。expectedRevision 可拒绝过期写入。 |
| `task_history` | 读取历史快照，最新 sequence 可用作 expectedRevision，防止覆盖并发更新。 |
| `task_instruction` | append 用 taskId、text 和 requestId 幂等追加，list 按 taskId 查看指令与回执，claim 和 resolve 用固定 workerId 领取和回报。 |
| `task_plan` | requestId 和 nodes 定义跨项目任务，每项包含 projectId、goal 和前置项目列表 after。用原参数再次调用以释放已满足依赖的待办。 |
| `task_complete` | 写入最终结论，清空下一步和阻塞，验收与验证通过后完成。 |
| `task_cancel` | 明确取消任务并保留历史。 |
| `task_reopen` | 提供重开原因、最新修订号和请求 ID，恢复已关闭任务的验收。 |

### 记忆和证据

| 工具 | 何时调用 |
| --- | --- |
| `memory_list` | 按状态查看项目记忆。与 `memory_candidates` 均支持零起点 `offset`，每页最多 200 条，返回数组。并发增删可能改变分页位置。 |
| `memory_lookup` | 用 `projectId`、`sourceKind` 和 `externalEventId` 查询本地事件回执和记忆当前状态。仅覆盖带事件键的新写入，不跨设备同步回执。 |
| `memory_remember` | 保存有来源的记忆。可传 `externalEventId`，同项目同来源同键重试返回原记忆的当前状态，改动载荷会报冲突。 |
| `memory_update_status` | 标记过期、冲突或其他生命周期状态。 |
| `memory_candidates` | 查看等待人工判断的候选。 |
| `memory_candidate_accept` | 核实来源后将候选采纳为项目记忆。 |
| `memory_candidate_reject` | 拒绝不适用的候选，保留审计记录。 |
| `memory_graph` | 浏览知识、证据或实体视图。主题相似仅是线索。 |
| `memory_graph_node` | 查单个节点的原始证据与上下文。 |
| `memory_knowledge` | 提议或审核实体、别名与关系。审核前核对原文中的条件和否定。 |
| `user_memory_list` | 查看个人规则及适用范围。 |
| `user_memory_remember` | 保存经确认的个人偏好，明确适用层级。 |
| `user_memory_update_status` | 更新个人规则的生命周期状态。 |

### 管理与维护

| 工具 | 何时调用 |
| --- | --- |
| `project_discover` | 默认本地工具集按 query 检索未归档项目的名称、路径、任务目标与摘要、有效记忆、已审核实体别名及符号。limit 默认 6，最多 20。分数仅用于排序。返回命中词、来源类别和 ID。partial 表示覆盖不完整，warnings 给出受影响的项目 ID。 |
| `project_list` | 查已登记项目及 ID，可选包含归档。 |
| `project_update` | 更新项目显示名称。 |
| `project_relocate` | 代码目录已搬迁时更新登记路径，磁盘文件保持原位。 |
| `project_archive` | 归档保留数据，传 archived=false 可恢复。 |
| `project_delete` | 先预览。永久清除已归档项目数据前核实项目 ID 和备份，明确设置 purge=true 才执行。 |
| `project_health` | 快速查看文件、符号覆盖、任务和最近索引状态。 |
| `project_doctor` | 数据缺失或不一致时检查完整性。repair=true 会修改派生数据。 |
| `project_storage` | 检查数据库、WAL、空闲空间和维护记录。 |
| `project_cleanup` | 默认预览旧索引日志清理，执行需关闭 dryRun 并确认项目 ID。 |
| `project_maintenance_configure` | 调整项目级自动清理策略。 |

### 备份与同步

| 工具 | 何时调用 |
| --- | --- |
| `project_backup`、`project_restore` | 创建本地 SQLite 一致性备份或恢复。覆盖已归档项目须明确确认。 |
| `project_backup_encrypted`、`project_restore_encrypted` | 本地加密备份与恢复。传递口令环境变量名，避免把口令写入调用记录。 |
| `project_backup_remote`、`project_restore_remote` | 经授权上传加密知识快照或下载到新目录。上传前检查摘录和个人规则范围。 |
| `project_export` | 输出 JSONL 和清单，便于审阅与数据交换。 |
| `sync_status` | 查看本地同步状态与待处理事件。 |
| `sync_transfer` | 显式指定 push 上传或 pull 拉取并重放事件。 |
| `sync_conflicts` | 对照本地未解决冲突的各版本。 |
| `sync_resolve` | 核实各版本后选择事件，形成新的解决记录。 |

## 兼容工具

启动本地服务时加 `--legacy-tools` 会额外注册下列旧名。迁移后移除该参数，重连客户端以刷新工具清单。

| 旧名 | 默认调用 |
| --- | --- |
| `project_unarchive` | `project_archive` 传 archived=false |
| `project_watch_start`、`project_watch_stop`、`project_watch_list` | `project_watch` 传 action，依次为 start、stop、list |
| `task_instruction_claim`、`task_instruction_resolve` | `task_instruction` 传 action，依次为 claim、resolve |
| `sync_push`、`sync_pull` | `sync_transfer` 传 direction，依次为 push、pull |

## 团队 HTTP 工具

先选择共享项目，再使用返回的 shareId。多工作区账号可能看到多个角色的工具合集，每次调用仍按目标共享项目校验权限。写入共享计划或规则前先确认共享范围，修改时读取最新版本。详见[团队服务](team-service.md)。

| 工具 | 适用角色与用途 |
| --- | --- |
| `team_projects`、`team_context`、`team_search` | 全员选择共享项目、读取团队背景或搜索共享知识。 |
| `team_presence_list`、`team_code_graph` | 全员查看协作提示和已开放的只读代码图。 |
| `team_task_list`、`team_task_get`、`team_task_history` | 全员查看共享计划、版本和历史。 |
| `team_rule_list`、`team_rule_history` | 全员查看团队规则和历史。 |
| `team_task_start`、`team_task_checkpoint`、`team_task_finish` | editor、reviewer、owner 创建、更新和关闭共享计划。 |
| `team_candidate_list`、`team_propose`、`team_candidate_accept` | editor、reviewer、owner 查看与提议候选，采纳权限取决于共享审核策略。 |
| `team_presence` | editor、reviewer、owner 维护临时协作提示，该提示无法保证互斥。 |
| `team_rule_put`、`team_rule_disable` | reviewer、owner 编写和停用共享规则。 |
| `team_conflict_list`、`team_conflict_resolve`、`team_audit_export` | reviewer、owner 处理冲突和导出审计记录。 |
