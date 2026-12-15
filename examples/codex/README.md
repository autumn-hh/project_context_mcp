# 在 Codex 中启用 Project Context MCP

[config.toml.example](config.toml.example) 注册本地服务，[AGENTS.md](AGENTS.md) 定义进入仓库后的调用顺序。下载模板后需要合并到 Codex 的用户目录。设置了 `CODEX_HOME` 时使用该目录，否则使用 Windows 的 `%USERPROFILE%\.codex` 或 macOS、Linux 的 `~/.codex`。

## 1. 准备服务

使用 Node.js 22 或更高版本，在本仓库根目录执行 `npm ci` 和 `npm run build`。首次使用时按[主 README](../../README.md) 初始化存储。下面的命令只需选一条，把示例目录替换为允许索引的项目根目录。已配置存储的用户可以跳过初始化。

~~~powershell
node dist/cli.js init --storage user --allow-project-root D:\project
~~~

~~~sh
node dist/cli.js init --storage user --allow-project-root "$HOME/code"
~~~

## 2. 注册 MCP

将 [config.toml.example](config.toml.example) 中的服务段合并到用户目录的 `config.toml`。已有 `[mcp_servers.project-context]` 时更新原段，保留其他服务和个人设置。已通过 CLI 注册的用户可直接核对配置。

- 将 `args` 中的示例路径改为本机构建产物 `dist/mcp/server.js` 的绝对路径。Windows 路径建议使用正斜杠。
- 若 Codex 无法从 PATH 找到 Node.js，将 `command` 改为 Node 可执行文件的绝对路径。
- 执行 `codex mcp get project-context`，核对服务已启用、命令和路径正确。该命令只确认注册信息。

## 3. 合并全局规则

先备份用户目录中的 `AGENTS.md`，再合并[规则模板](AGENTS.md)。这些规则对该用户的所有 Codex 项目生效。

| 区块 | 作用 | 合并方式 |
| --- | --- | --- |
| Cross-session Project Context | 自动打开项目、按需检索、恢复任务、记录验收和审核记忆 | 已有标记时，仅替换 `project-context-mcp:start` 到 `project-context-mcp:end` 的完整区块，否则追加一次 |
| Global Parallel Execution Rule | 并行处理独立模块，统一汇总验证结果 | 可选，已有同名规则时合并去重 |
| Global UI Acceptance Rule | 限定浏览器验收触发条件，约定布局与检查范围 | 可选，已有同名规则时合并去重 |

仅需要项目记忆时，复制第一块即可。保留其他个人规则，避免重复追加主 README 中的简版规则。不要将自己的完整用户配置、凭据或会话数据提交到仓库。

## 4. 验证与撤销

重启 Codex，在允许的仓库中新建会话，要求它定位一个具体功能并说明实现。确认首先调用 `storage_status` 和 `project_open`，存储已配置且返回项目 ID。随后检查 `project_context` 是否复用该 ID 并给出相关文件和行号。已有任务可能先调用 `task_query`。详见[工具指南](../../docs/mcp-tool-guide.md)。

撤销时恢复备份或只移除本次加入的规则和服务段，再重启 Codex。无需删除项目记忆。
