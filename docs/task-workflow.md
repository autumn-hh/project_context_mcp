# 任务阶段、验收与重新打开 / Task workflow

适用于本地 MCP、CLI 和 Web。任务生命周期仍为 `in_progress` / `completed` / `cancelled`，工作阶段保存在 `checkpoint.stage`。更新源码后运行 `npm run build`，再重启 Web、重连所属客户端的 stdio MCP；旧进程不会自动加载新工具。

这不只是刷新说明文字：工具集合、Schema 和处理逻辑在服务进程启动时加载。修复前启动的 MCP 进程可能没有 `task_reopen`，也可能仍执行旧完成校验。重启一个 Web 服务不会更新其他客户端的 MCP 连接。应逐个重连仍在使用的客户端，并确认实际工具列表含 `task_reopen`、完成说明包含验收证据与最新验证要求；不能把工具缺失当成必须新建任务的理由。登记项目数量不是运行进程数量，是否完成升级以各连接实际返回的工具集合与行为为准。

## 工作阶段

| 值 | 含义 / Meaning |
| --- | --- |
| `untriaged` | 待核对；旧记录缺失阶段时的查询与显示默认值 / Legacy records needing review |
| `backlog` | 待排期 / Unscheduled work |
| `executing` | 执行中；新任务默认值 / Active work, default for new tasks |
| `acceptance` | 待验收 / Required verification remains |
| `waiting` | 等待外部条件，必须填写原因 / External dependency, reason required |
| `paused` | 用户明确要求暂缓，必须填写原因 / Explicit user pause, reason required |

`waitingReason` 保存等待条件或用户暂缓决定。`task_query.stage` 只筛选未完成任务；与 `status: completed` 或 `cancelled` 同用时返回空集。`task_list` 保留兼容接口；跨项目、阶段和分页使用 `task_query`。阶段不是锁或后台调度器，需要代理主动维护。

## 结合会话回执判断任务活动

对本地 MCP 的 `task_query` 或 `task_list` 传入 `includeActivity: true`，当前页每个任务会增加 `activity`。省略该选项保留原有返回结构。需要排查多个项目的执行情况时，可用一次 `task_query` 获取当前页的派发证据。

```json
{ "status": "in_progress", "stage": "executing", "includeActivity": true, "limit": 20 }
```

| 字段 | 如何解读 |
| --- | --- |
| `binding`、`sessionId` | `local` 是本机 Codex，`terminal` 是 CodeTerminal，`none` 表示没有绑定。分配中的新会话可能尚无 ID。 |
| `instruction`、`delivery`、`pendingCount` | 优先展示已领取、已预留、已启动或投递情况不明的指令，其次展示最早待处理指令，再次展示最近的历史指令。待处理数统计仍处于 pending 的指令，可能包括已预留的一条。 |
| `lastActivityAt`、`idleMs`、`stale` | 任务更新时间和所选投递时间取较新者。未关闭任务满 24 小时没有记录到活动时标记 stale，长时间运行的操作也可能出现此标记。 |
| `state` | 优先展示任务的关闭、暂停或等待状态。其余根据上述记录判断。 |

`queued` 表示待领取，`reserved` 表示已预留。`claimed` 和 `started` 只证明收到过领取或启动回执，无法确认进程此刻是否仍在运行。`unknown` 表示投递结果不明，重发前应核对原会话。`turn_finished`、`failed` 和 `interrupted` 说明一轮执行已结束，任务仍需独立验收。活动久未更新的执行或验收任务可能显示 `stale`。

直接用 `task_start` 创建的执行中任务缺少派发证据时显示 `unconfirmed`。记录缺失或活动查询不可用时仅返回 `state: unavailable`。对等待审批、等待用户等情况，请在 `waitingReason` 中明确记录条件。这个查询只读取本地记录，不连接会话进程，不读取对话，也不会自动续租、重发或关闭任务。

## 检查点与完成条件

`task_checkpoint` 是字段级 patch：省略保留现值，传入数组替换整个字段，`[]` 显式清空。`verification`、`acceptance` 也遵循此规则。追加验证时应提交保留旧条目的完整数组。历史事件保留；相同 `requestId` 只用于相同载荷的重试。

完成前需要满足：

1. `summary` 或至少一条 `completed` 记录最终结论。
2. `next` 与 `blockers` 为空；阶段不能仍为 backlog、waiting、paused 或 untriaged。
3. 至少一项 `acceptance`，每项均为 `passed` 且有非空 `evidence`。
4. 每个已记录验证命令的最新一次结果通过。命令名去除首尾空格后精确分组；同命令后来的通过替代旧失败，其他命令的成功不会冲销失败。通过状态为 passed / pass / success / succeeded / ok，忽略大小写及首尾空格；not passed、skipped、incomplete 均不通过。

代码只检查记录结构，不会代替代理执行验收或判断证据真假。没有命令验证的任务也需要实际验收证据。阶段完成不能替代整体完成，父计划不会因子任务完成而自动关闭。

本地 MCP：先用 `task_checkpoint` 保存以下字段，再调用 `task_complete`。替换占位值为实际 ID 和证据：

~~~json
{
  "projectId": "<project-id>", "taskId": "<task-id>", "requestId": "acceptance-1",
  "stage": "acceptance", "summary": "修复完成，必要验收通过", "next": [], "blockers": [],
  "acceptance": [{"criterion": "目标行为正确", "status": "passed", "evidence": "<实际报告或来源>"}],
  "verification": [{"command": "npm test", "status": "passed", "summary": "<实际结果与覆盖范围>"}]
}
~~~

## CLI

~~~powershell
node dist/cli.js task start <project-id> "等待现场验收" --stage waiting --waiting-reason "等待设备上线"
node dist/cli.js task query --project <project-id> --status in_progress --stage acceptance
node dist/cli.js task checkpoint <project-id> <task-id> --summary "验收通过" --clear next blockers
node dist/cli.js task workflow <project-id> <task-id> --file acceptance.json
node dist/cli.js task history <project-id> <task-id> --limit 1
node dist/cli.js task complete <project-id> <task-id> --expected-revision <latest-sequence>
~~~

`acceptance.json` 只接收 stage、acceptance、waitingReason，例如：

~~~json
{
  "stage": "acceptance",
  "acceptance": [{"criterion": "必要验收完成", "status": "passed", "evidence": "<实际验证结果>"}]
}
~~~

`task checkpoint --clear` 可清空 completed、next、changedFiles、verification、blockers、risks。不要为了通过校验而清掉未解决的问题。CLI 的 `workflow` 不是 MCP 工具；MCP 使用 `task_checkpoint` 更新这些字段。

## 重新打开与版本保护

关闭的任务可补充说明，修改必要下一步、阻塞、验收、验证结果或阶段时需先重新打开。`task_reopen` 必填 reason、requestId、expectedRevision。后者取 `task_history` 最新事件的 `sequence`，不是时间戳或历史总条数。

~~~powershell
node dist/cli.js task history <project-id> <task-id> --limit 1
node dist/cli.js task reopen <project-id> <task-id> --reason "补做必要的窗口启动验证" --request-id reopen-1 --expected-revision <latest-sequence>
~~~

重新打开后为 in_progress / acceptance，原因进入下一步和新增待验收项，当前 completedAt 清空；原完成事件及时间保留。同请求延迟重试返回当前状态，不会把再次完成的任务重复打开。

完成和取消可选传 expectedRevision（CLI 为 --expected-revision），旧版本返回 TASK_UPDATE_CONFLICT。Web 在同一快照读取详情与版本，提交时自动携带版本。

## Web 与团队边界

### 从流水线下发任务

在任务流水线点「下发任务」，选择目标项目，填写要求，保留默认的「本机 · 新建会话」并提交。流水线会在项目目录中创建一个专用 Codex 会话，自动发送要求，随后把该轮的回复写回任务详情。给同一任务「补充指令」会沿用该会话。已经放进项目队列、尚未被领取的任务，可以在详情里点「在本机执行」，再保存执行环境。

- **查看和使用历史会话。** 在「下发任务」中选择项目，把执行环境切换为「本机 · 选择已有会话」。列表显示该项目的在线会话和已保存的历史会话，可按标题和更新时间辨认。选中后，先看最近的用户消息和助手回复，确认要续接这段对话再点「下发任务」。原会话已卸载时，流水线会恢复这一会话；正在执行时等到空闲再投递。已绑定本机会话的任务也可以在详情里点「查看会话」，直接阅读对话。
- **本机连接。** 流水线 Web 和 Codex 共享服务使用执行主机上的同一用户。连接不可用时，可在这台机器运行 `codex app-server daemon start`，再回到页面检查连接。使用流水线自动执行期间请保持 Web 服务运行，浏览器页面可以关闭。本机模式可独立于 CodeTerminal 使用。
- **在 Workbench 跟进。** 已绑定本机会话后，在任务详情的「任务指令 → 执行环境」点「在 Workbench 中打开」，再点「进入会话」查看或回复原对话。流水线按项目目录匹配正在运行的 Workbench 网页版，默认连接本机 8787 端口。自定义端口时给流水线设置与网页版一致的 `CODE_TERMINAL_ADDR`；启用 Workbench 登录认证时也需指定相同的 `CODE_TERMINAL_STATE`，并使用已获授权的 Workbench 页面。

- **CodeTerminal 会话链接。** 在 CodeTerminal Web 的项目历史中复制会话链接，选择「CodeTerminal · 会话链接」并粘贴。运行流水线服务的机器需要能读取该 CodeTerminal 的项目登记并连接同一用户的 Codex daemon。流水线核对项目、工作目录和线程，待指定会话在线空闲后执行。
- **MCP 原生会话。** 工作台调用 `task_instruction`，传入 `action=dispatch`、项目 ID、稳定的请求 ID 和至多 4000 字符的指令。通过 `action=status` 获取任务、检查点、会话和指令，通过 `action=append` 向同一任务追加指令。MCP Web 服务须保持运行，后台执行器会扫描队列并在会话空闲时投递。Agent 用原任务 ID 写入验收阶段、结论、验收证据和实际验证记录。MCP 在成功回执、验收通过、验证通过且没有未处理指令时自动完成任务。联合执行使用 `task_plan` 的 `nativeExecution=true`，按相同请求 ID 和节点重复调用以释放已满足依赖的节点。
- **手动项目队列。** 选择项目队列后，代理用 `task_instruction` 的 `action=claim` 和自己的固定 `workerId` 领取，用 `action=resolve` 带上同一身份、任务和指令 ID 以及实际结果。给存量任务追发时，代理应显式提供 `taskId`。没有代理领取时，指令一直保留在队列。
- **确认处理结果。** 已投递的会话轮次带有唯一标识，网络断开后先依据该标识查找原轮次。成功会显示该轮次的最终回复，失败或中断会保留原因。指令处理完后，任务仍沿用原有验收和完成条件。取消流水线任务会阻止后续投递；已启动的 Codex 轮次可在原会话中中断。

同机标准安装会读取 CodeTerminal Web 的 `.code-terminal/workbench-state.json` 和桌面端配置目录；使用自定义状态文件时，通过 `CODE_TERMINAL_STATE` 为流水线服务指定同一文件。CodeTerminal 部署在另一台机器时，应在那台执行主机运行这版流水线服务。链接中的主机名用于打开 CodeTerminal，本地执行器不会通过该 URL 连接远程终端。完整 SQLite 备份和本地 JSONL 导出会保存任务指令和投递记录；多机知识同步和团队任务使用各自的协议。

任务流水线展示阶段、下一步、等待原因、验收证据和当前验证，旧验证可展开。筛选时保留内容与输入焦点，加载期间暂停旧结果操作；失败提示仍是上次结果，点击刷新可重试。尚无独立存量统计页，也不会自动合并迁移副本。

团队 `team_task_checkpoint` 接受阶段与验收字段，同样省略保留、数组替换，使用 expectedVersion 保护并发。`team_task_finish` 的完成动作遵守相同校验，取消无需验收。团队 HTTP 没有 task_reopen，不能把本地工具当作团队接口；遗漏验收由有权限的维护者处理或登记后续任务。

## English reference

Lifecycle status and work stage are separate. New tasks default to executing; backlog is unscheduled work. Waiting and explicitly user-paused tasks require waitingReason. Stage filters match unfinished tasks only.

Checkpoints are patches: omitted fields remain unchanged; arrays replace the entire field and [] clears it. Reuse a request ID only for an identical retry. Completion requires a final conclusion, no remaining next actions/blockers, passed acceptance criteria with evidence, and passing latest results for all recorded verification commands. Agents must verify the evidence themselves.

Read the newest task_history event's sequence as expectedRevision. task_reopen requires this revision, a reason and retry ID; it preserves the original completion event and adds pending acceptance work. Completion/cancellation optionally accept the revision too. Team tasks use expectedVersion and have no team reopen tool.

The Web queue preserves content while filtering and explains stale results on failure. Rebuild and restart Web/MCP processes after upgrading. Historical cleanup, automatic duplicate merging and a separate inventory dashboard are outside this change.

Restarting is required for behavior too: old MCP processes may lack task_reopen and still use earlier completion checks. Restarting Web alone does not update other clients. Reconnect each active client and verify its actual tool list and acceptance requirements. Registered projects are not a count of running processes; do not create a replacement task merely because an old connection lacks the reopen tool.
