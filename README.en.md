# Project Context MCP

[v0.15.0 release notes](CHANGELOG.md)

Optional [team knowledge infrastructure](docs/team-service.md) keeps shared memories, plans and project rules in one server database. Developers connect to the same team MCP while keeping source code, indexes and personal preferences locally. Configure separate local and remote MCP connections in your IDE; changing the web workbench connection does not reconfigure the IDE. Shared knowledge is immediately visible without S3 push/pull.

The dedicated Team Knowledge tab supports memory proposals and review, shared task progress and completion, rule editing and disabling, status filters, and paged history. Conflicts retain your draft for comparison with the latest server version. Local backup and personal device sync remain in the project view.

<p align="center">
  <img src="docs/assets/readme-banner-en.jpg" alt="Project Context MCP — Local project memory so coding agents pick up where they left off" width="100%">
</p>

**English** | [中文](README.md)

Local project memory for coding agents.

New chat? It still remembers what matters in this repo.

**What you get**

- An index of your code and docs
- Decisions and rules you approved
- Checkpoints so unfinished work can continue
- Local by default; backup / sync / team ACL are optional

<p align="center">
  <img src="docs/assets/flow-remember-resume-en.svg" alt="Remember → Look up → Continue" width="720">
</p>

**For:** people using Cursor, Claude Code, Codex, etc. who hate re-explaining a project  
**Not for:** folks who want a hosted cloud account out of the box (local-first; team setup is self-hosted)

Install → [Install And Build](#install-and-build)  
New to MCP? → [Beginner Setup](#beginner-setup-connect-an-mcp-client-and-initialize-projects-automatically)

## Task retrieval and scheduling

Use `project_context` with `format="compact"` for ranked paths, lines and warnings. Specify up to three additional repositories via `relatedProjectIds`. Existing calls retain the full schema. Use `project_open` with `mode="auto"` for repeated opens or `mode="fast"` to refresh a clean baseline in the background. Managed searches wait for reconciliation. Task lists include delivery and idle hints in `activity`. A launch receipt alone cannot confirm a live process.

## Complete Task Browsing and History

Work stage is separate from lifecycle status: backlog, executing, acceptance, waiting, paused, and untriaged for legacy records without a stage. Completion requires a final conclusion, passed acceptance criteria with evidence, no remaining next actions/blockers, and passing latest results for recorded verification commands. Reopen omitted required work with `task_reopen`, preserving the original completion history. See [task workflow and CLI examples](docs/task-workflow.md) and [recall/audit evidence](docs/accuracy-task-workflow-2026-11-03.md). Rebuild and restart Web/MCP processes after upgrading.

Filtering preserves existing content and input focus while loading. Failures explain that the previous result is still shown and allow retry. Stage filters match unfinished tasks only. A separate inventory dashboard and automatic merging of migrated project duplicates are not implemented.

The task workspace supports all-project or single-project browsing, goal/current-summary search, status filters including cancelled tasks, and 10/20/50 rows per page. Sort by update, creation, or end time. Archived projects are excluded by default. Unavailable projects produce explicit partial-result warnings without hiding accessible tasks. Project portraits retain recent summaries and link to the full task list.

Task details now include current state and paginated history. Creation, changed checkpoints, completion, and cancellation atomically append snapshots with verification, changed files, blockers, and risks. History reading pauses automatic polling. Completion does not imply every environment has been verified.

Schema v8 migrates on project database access, retaining tasks and indexes and recording one clearly labelled migration snapshot for each legacy task. Earlier history is not reconstructed, and code reindexing is unnecessary. Restart all MCP/Web processes after updating: old processes do not record new events. Persistent history survives log cleanup, backup/restore, and JSONL export. Task and history exports share one SQLite read snapshot.

New MCP tools `task_query` and `task_history` provide pagination; existing `task_list` remains compatible. Supply the same optional `requestId` when retrying `task_checkpoint` to avoid reverting newer progress; a different payload with the same ID is rejected. Without an ID, only consecutive identical content is deduplicated.

```powershell
node dist/cli.js task query --status in_progress --limit 20
node dist/cli.js task history <project-id> <task-id> --limit 10 --offset 0
```

This is the first work-memory increment. Tasks still belong to projects. Cross-project reads do not constitute a workspace-wide snapshot; live changes may shift offset-based pages, and deep pages across many projects still need performance evaluation. A dedicated personal overview, task-resume flow, rule applicability explanations, and personal memory portraits remain later stages.

Task startup loads project choices and bounded task summaries first, then fetches the selected task in full. Unchanged details are reused. Detail sections show 30 entries per page, long entries can be expanded, and reading pauses polling until refresh. Rules and project-location recovery load when entering the relevant views.

Directory recommendations accumulate evidence from each file into its ancestor directories, avoiding repeated CMake checks and full file scans per directory. Web index-upgrade previews run in a background worker; concurrent requests for the same project share one computation to reduce blocking of other page requests.

## Index Upgrades and Space Reclamation

Run `node dist/cli.js ui --no-open`, open the printed **`launchUrl` (including its session token)**, and choose **Project portrait → Index & storage → Upgrade index and reclaim space**.

1. Search all indexed folder paths and select 10/20/50/100 entries per page. Selections survive filtering and pagination, including hidden selections at confirmation. Indexed source bytes are not an estimate of database savings.
2. Optionally select recommended directories. Recommendations use indexed path, language, framework, and build-file evidence and require review. Detecting a project language does not imply Tree-sitter symbol support for that language. Business and reference sources are not automatically excluded.
3. Preflight checks the database, backup, and SQLite temporary volumes, combining requirements on shared volumes. Insufficient or unverifiable free space blocks the upgrade. These estimates do not reserve space against other processes.
4. A background worker backs up the database, writes selected exclusions to `.project-context-ignore`, updates tiered indexes, and compacts SQLite. Low-relevance content retains text search according to the indexing policy; excluded sources are removed from the index without deleting source files.
5. Only a fully successful upgrade followed by a successful `quick_check` removes the backup created by that upgrade. Failures retain it and report the phase and path. Historical and manually created backups are not deleted automatically.

| Situation | What to do |
| --- | --- |
| `database or disk is full` | Review preflight paths, free space, and shortfalls; free space and check again. Do not manually remove the database or WAL files. |
| `Failed to fetch` or connection loss | The UI queries the original request instead of submitting another upgrade. Reopen the dialog or retry the status query. A restarted service requires its new `launchUrl`. |
| Indexing succeeded but compaction did not | Use **Retry space reclamation only**. This creates no new backup, performs no indexing, saves no folder selections, and deletes no logs or historical backups. |
| Service process exited | Treat the result as interrupted/unknown and inspect terminal output, indexes, and backups. Disconnection is not a rollback. Operations started in older versions cannot be reconstructed from new job records. |

Job records live in `<project>/.project-context/migration-jobs`. Workers survive browser disconnections but depend on the local service process. During an upgrade, updated clients defer opening new project database connections; watchers retain pending changes and retry later. Existing connections are not forcibly closed, and there is no full connection-drain mechanism. Older MCP clients and external database tools can still hold locks: rebuild and restart all related Web/MCP processes after updating. If `database is locked` persists, let competing operations finish before retrying the upgrade; compaction alone cannot complete failed indexing. Storage savings depend on project content; no fixed reduction is guaranteed.

After updating a source checkout, run `git pull --ff-only`, rebuild with `npm run build`, and restart the Web/MCP services. After a rebuild, processes still running the old build pause indexing and watching so old rules cannot rewrite upgraded indexes; a newly started MCP, `ui`, or `watch` server stops older-build servers of the same installation; their clients use the new build after reconnecting the MCP server (or reopening the workbench). Set `PROJECT_CONTEXT_KEEP_OUTDATED_SERVERS=1` to keep old processes running. See [Patch Notes](PATCH_NOTES.md) for version history.

## Personal Storage and Project Capabilities

- User-selected persistent storage; no silent MCP-side initialization
- Project registry shared across Codex, Claude Code, Cursor, and other MCP clients
- Project databases stored with their projects at `<project>/.project-context/project.db`
- SQLite WAL databases with hybrid FTS5, Unicode n-gram, and code-relationship search
- Coverage-normalized n-gram ranking merged with FTS results and exact symbol-name boosts
- Directory-pruned incremental indexing that honors `.git/info/exclude`, `.gitignore`, and `.project-context-ignore` in Git precedence order (later files can re-include with `!`)
- Files with unchanged size and modification time are not read; a content-rule change or a full check older than 24 hours re-reads every file, and recently written or redacted files are always re-read
- Per-project index locking, MCP cancellation, and progress notifications
- Deferred legacy n-gram migrations with cancellable, bounded-transaction rebuilds during `project_index`
- Root-aware pruning of Codex runtime sessions, caches, logs, attachments, and local secret stores
- Indexed chunk foreign keys for predictable source cleanup on large existing databases
- Default exclusion of `.env`, credentials, private keys, databases, binaries, generated folders, and large files
- Default exclusion of `.d` dependency files, `.o/.obj` objects, `.a/.lib` static libraries, bytecode, compiler caches, and coverage/profiling artifacts
- Tree-sitter symbol and relation indexing for TypeScript/JavaScript (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`), Python, Go, Rust, Java, C, C++ (including `.h`-style headers and `.ino`), C#, PHP, and the `<script>` blocks of Vue and Svelte components; files in low-relevance directories such as `static`, `assets`, `plugins`, and `vendors` keep text search only
- Kotlin, Swift, Scala, Ruby, Dart, and other languages stay full-text searchable but produce no symbols; `codeIntelligence` in `project_health` reports how many such files exist, their main extensions, and their share of code files, counting low-relevance code separately
- Import, call, extends, and implements relationships included in search and task context; Java calls resolve across files through imports, same-package types, and declared field/parameter types, including members inherited from resolved supertypes, while PHP and C/C++ resolve in-project imports and includes. All of this is syntactic: third-party types and calls whose types cannot be inferred stay unresolved
- Automatic Git, Mercurial (hg), and Subversion (svn) detection with revision, branch, working-copy status, and diff-hash evidence without persisting full diffs
- Reviewable memory candidates from Git, Mercurial, and Subversion changes, indexed knowledge documents, and completed task checkpoints
- Stable candidate deduplication and document-candidate superseding across version-controlled and unversioned projects
- File-source bindings that mark active memories stale when their evidence changes or disappears
- Paragraph fingerprints that keep file memories active when unrelated parts of a large file change
- Structured memory types and lifecycle states, including superseding decisions
- Native user memories with `user`, `workspace`, `project`, `module`, and `task` scopes
- Cross-session tasks and checkpoints
- Local-workbench actions for candidate review, stale-memory cleanup, task completion/cancellation, indexing, and watcher control
- Task-ranked `project_context` assembly with related code symbols and a strictly enforced token budget
- Independent local memory recall for conversational Chinese queries; exact duplicate knowledge is consolidated in context with source references, while relevant stale records are flagged for review. See [local memory recall](docs/local-memory-recall.md) for behavior, bounds, and regression cases.
- The local project portrait includes a memory graph with sources, tasks, scopes, history, and two-hop exploration. MCP tools `memory_graph` and `memory_graph_node` expose the same evidence; task context can include bounded provenance-based memory neighbors. See [memory graph](docs/memory-graph.md).
- The graph now defaults to sparse knowledge links, with shared terms and original excerpts labeled as possible topical relationships. Provenance is a separate view, task summaries are opt-in, and all graph-based context additions must match task content and scope.
- Task-relevant scoped constraints while retaining project-wide constraints with an empty scope
- Deterministic local quality evaluation for retrieval, context selection, memory candidates, and latency
- Explicit project and output root allowlists with symlink-aware output validation
- Structured MCP tool results, output schemas, resources, resource templates, and workflow prompts
- Versioned in-place database migrations, integrity diagnosis, FTS repair, backup, and JSONL export
- Validated restore into a new project or an explicitly confirmed archived project
- Project rename, archive, unarchive, relocation, previewed deletion, and guarded purge
- MCP-managed initial synchronization and process-lifetime tracking with read and task-finalization flushes
- Streaming AES-256-GCM encrypted backup and restore with scrypt-derived keys
- Secure localhost project workspace with project portraits, scoped user rules, and assembled-context preview
- CLI and stdio MCP server built on the same Core

Optional encrypted remote knowledge backups are available through path-style S3-compatible storage, CLI, MCP, and the local workbench project backup tab. Knowledge snapshots exclude code indexes and source excerpts by default; personal rules require explicit selection. Downloads restore into a new directory, and rule import is a separate preview/apply operation with scope mapping. Existing local database backups remain compatible.

Configure a target with `remote add <name> --endpoint <https-origin> --region <region> --bucket <bucket> --access-key-env <name> --secret-key-env <name> --passphrase-env <name>`. Pass credential values through the process environment, never as command arguments. Push with `backup push-remote <project-id> --remote <name>`, then pull with `backup pull-remote <object-key> <new-absolute-directory> --remote <name>`. Register the restored `project.db` with `project restore`; preview selected rules with `pack import-rules <project-id> <rules.db>` before adding `--apply`. Global rules need `--allow-global`; workspace rules need `--workspace-root`.

Remote transfers use authenticated AES-256-GCM encryption, immutable keys, conditional creation, size limits, and SHA-256 checks. Tests use an isolated S3 fixture with Signature V4 verification; actual cloud-provider interoperability has not been verified. Requests time out after 30 seconds; multipart/resume and automatic retention are not implemented. Details: [remote backup](docs/remote-backup.md).

Task context includes personal memories only when their text matches task terms and caps them at 20% of the requested token budget. Project decisions and constraints have separate candidate quotas and are retained ahead of optional context; very small budgets may still require removing records. Task summaries are excluded by default and recalled for explicit task reviews or task IDs.

The workbench separates durable knowledge from task summaries and provides an explicit review editor for candidate titles, conclusions, and types. MCP `memory_candidate_accept` optionally accepts `review: { title, content, type }`; existing calls remain compatible and the original candidate is retained for auditing.

Schema v9 persists resolved relation targets. Existing projects backfill these targets on their next index run; search traverses indexed neighbors of seed symbols rather than loading all symbols and imports. Uncertain calls remain unresolved. Rebuild and restart MCP/Web services after updating.

Preview legacy task-summary titles with `node dist/cli.js memory normalize-task-titles <project-id>`. `--cancel` makes no changes; `--apply` previews and asks for confirmation, while `--apply --preview-hash <previewHash>` applies an explicitly reviewed snapshot non-interactively. Changed records invalidate the preview. Only titles and their derived search indexes change; contents, sources, and timestamps stay intact.

Ordinary source/text files retain safe content while matching secret lines and complete PEM private-key blocks are masked before indexing. Source bytes and line positions remain unchanged. Health, portrait health, and doctor return `contentProtection` paths and line numbers from the latest check, with incomplete-run markers; ignored directories remain outside coverage. Sensitive paths remain excluded. MCP and workbench responses carry a bounded summary: `skipped` and `redacted` list at most 50 entries each (routine skips such as images and binaries come last) with `skippedTotal`, `skippedByReason`, and `redactedTotal`; `project_health` shows the last index run as statistics plus its first three errors, and at most 50 working-tree changes with `changeCount`. The CLI `health` and `doctor` still print the full lists.

Index upgrade preflight shows database-holder PIDs, roles, versions, and restart guidance. Cooperative connections register outside watched projects; Windows file-handle discovery also finds unregistered processes. Other platforms and failed probes report incomplete coverage. Connections are not forcibly drained. See [local real-project graph measurements](docs/graph-query-benchmark-2026-10-12.md) for neighbor-query performance and resolution checks.

Optional [incremental sync](docs/sync-protocol.md), [self-hosted team permissions and review](docs/team-service.md), and [embedding plugins, Python/Go/Rust and LSP definitions](docs/search-extensions.md) are available. Team HTTP uses Bearer credentials; OIDC is not implemented. Cloud storage, production TLS proxies and real model/language-server compatibility require deployment-specific validation.

## Requirements

- Node.js 22 or newer
- npm 10 or newer

## Install And Build

```powershell
npm install
npm run typecheck
npm test
npm run build
npm run eval
npm run benchmark
```

## Quality Evaluation

`npm run eval` creates isolated temporary projects and measures deterministic English and CJK document
retrieval, exact code-symbol retrieval, active-memory retrieval, scoped context selection, candidate-memory
precision and recall, token-budget compliance, and local latency. It exits non-zero when a quality threshold
is missed. No network service, embedding model, or external project data is used.

`npm run benchmark` runs 100 query and context iterations and prints timing-only JSON. Latency values are
machine-dependent and should be compared on the same host without competing workloads; quality metrics are
the portable regression gate.

The captured reports are stored in `docs/baselines/v0.3.1.json` and `docs/baselines/v0.4.0.json`. On the deterministic fixture,
v0.4.0 improves search MRR from `0.707` to `0.900`, Top-1 recall from `0.600` to `0.800`, and selected-memory
precision from `0.667` to `1.000`, while preserving Recall@5, required-memory recall, candidate precision,
candidate recall, and candidate type accuracy at `1.000`.

## Choose Memory Storage

Run the interactive initializer:

```powershell
node dist/cli.js init
```

It chooses where shared registry data and recovery backups are stored. Project databases themselves always
live at `<project>/.project-context/project.db`. The initializer offers:

1. User directory, recommended: `%USERPROFILE%\.project-context`
2. Current project: `<project>\.project-context`
3. A custom absolute path

For automation:

```powershell
node dist/cli.js init --storage user --allow-project-root D:\project
node dist/cli.js init --storage project --project-root D:\project\my-app
node dist/cli.js init --storage D:\ProjectMemory --allow-project-root D:\project --allow-output-root D:\ProjectMemory
```

`PROJECT_CONTEXT_HOME` overrides the shared registry and recovery location for temporary or isolated environments.
When using it, configure semicolon-separated `PROJECT_CONTEXT_ALLOWED_ROOTS` and
`PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS` on Windows (`:`-separated on POSIX). Existing registered
projects remain usable after upgrading; registering a new project requires an allowed root.

## CLI Workflow

```powershell
# Register a project and retain the returned project ID
node dist/cli.js project open D:\project\my-app

# Incrementally index it
node dist/cli.js index <project-id>

# Or keep an explicit process-lifetime watcher running
node dist/cli.js watch <project-id> --debounce 300

# Open the local rule manager in the system browser
node dist/cli.js ui

# Search indexed content, symbols, and active memories
node dist/cli.js search <project-id> "refresh token"

# Review sourced candidates after indexing documents or completing tasks
node dist/cli.js memory candidates <project-id>
node dist/cli.js memory accept <project-id> <candidate-id>

# Cancel obsolete cross-session work while retaining its latest checkpoint
node dist/cli.js task cancel <project-id> <task-id>

# Store a sourced decision
node dist/cli.js memory add <project-id> `
  --type decision `
  --title "Rotate refresh tokens" `
  --content "Refresh tokens rotate after every successful use." `
  --source-kind user

# Store a preference shared across projects
node dist/cli.js user-memory add `
  --type preference `
  --title "Test runner" `
  --content "Prefer Vitest for TypeScript projects." `
  --source-kind user `
  --scope-level user

# Start and later resume a task
node dist/cli.js task start <project-id> "Implement token reuse detection"
node dist/cli.js task checkpoint <project-id> <task-id> `
  --completed "Added token family" `
  --next "Add reuse test" `
  --changed-file "src/auth/auth.service.ts"

# Assemble context for a new session
node dist/cli.js context <project-id> "Continue token reuse detection"

# Diagnose and repair derived FTS indexes
node dist/cli.js doctor <project-id> --repair

# Create durable operational copies; destinations must be absolute and new/empty
node dist/cli.js backup <project-id> D:\ProjectMemoryBackups\my-app.db
node dist/cli.js export <project-id> D:\ProjectMemoryExports\my-app

# Keep the passphrase out of command history and process arguments
$env:PROJECT_CONTEXT_BACKUP_PASSPHRASE = "<a strong private passphrase>"
node dist/cli.js backup-encrypted <project-id> D:\ProjectMemoryBackups\my-app.pcmb `
  --passphrase-env PROJECT_CONTEXT_BACKUP_PASSPHRASE
node dist/cli.js project restore-encrypted D:\ProjectMemoryBackups\my-app.pcmb `
  --passphrase-env PROJECT_CONTEXT_BACKUP_PASSPHRASE `
  --root D:\project\restored-app
```

Project deletion is deliberately two-step. Archive first, call `project delete` without `--purge` to inspect
the counts, then purge with an exact project-ID confirmation. Purge is blocked while active memories,
in-progress tasks, or pending candidates remain. A missing project directory never causes automatic deletion.

## Local Rule Manager

`project-context ui` starts an ephemeral HTTP server bound only to `127.0.0.1`, chooses an available port,
and opens the system browser. Its project portrait summarizes indexing health, code intelligence, file types,
Git state, memories, candidates, tasks, and primary indexed sources. It can run incremental indexing, control
the process-lifetime watcher, review candidates, clean up stale memories, and close historical tasks. The index
filter editor provides common-rule shortcuts, Windows-path normalization, and a read-only impact preview before
atomically saving `.project-context-ignore` and immediately updating the index. The UI also manages `user`,
`workspace`, `project`, `module`, and `task` scoped rules.

### One-click startup on Windows

Double-click [`start-web.cmd`](start-web.cmd) in the repository root to start the local workbench and open the
system browser. The launcher resolves the project directory from its own location. If `dist/cli.js` does not
exist yet, it builds the project using the installed dependencies; first-time setup still requires running
`npm install` once in the repository.

For a desktop entry, right-click `start-web.cmd` and choose **Send to > Desktop (create shortcut)**. Keep the
command window open while using the workbench. Press `Ctrl+C` or close the window to stop the service. Do not
bookmark a full URL from a previous launch: its port and launch token belong to that server process. Use the
launcher again for each new session.

### One-click startup on macOS

Double-click [`start-web.command`](start-web.command) in the repository root to start the local workbench and
open the default browser. The launcher recognizes the common Apple Silicon and Intel Homebrew Node.js paths
and, like the Windows launcher, builds from the installed dependencies when `dist/cli.js` is missing.

If the file is not executable, run `chmod +x start-web.command` once in Terminal. If macOS blocks the first
launch, Control-click the file in Finder, choose **Open**, and confirm. Keep the Terminal window open while the
workbench is running; press `Control+C` or close the window to stop the service. First-time setup still requires
one `npm install` in the repository. Do not bookmark the temporary full URL from a launch.

The portrait includes an interactive Cytoscape.js relationship graph. Its file-level view aggregates project
dependencies without sending every raw relation to the browser; selecting or searching a file or symbol can
expand one or two symbol neighborhoods on demand. Nodes are draggable, and the canvas supports pan, zoom,
fit, force-directed, layered, and circular layouts. `IMPORTS`, `CALLS`, `EXTENDS`, and `IMPLEMENTS` relations
can be filtered independently, while node details remain tied to indexed source paths and line numbers.
Editing an active rule creates a new version and marks the previous version `superseded`; stopping a rule uses
the auditable `deleted` lifecycle state rather than physically deleting it. Superseded history cannot be
reactivated into a second active version.

The context-preview view runs the real `project_context` pipeline for a selected project and simulated task.
It shows the selected user rules, project constraints and decisions, active task checkpoints, indexed evidence,
warnings, and actual token-budget usage.

The browser session uses a random launch token exchanged for an `HttpOnly`, `SameSite=Strict` cookie. API
requests validate `Host`, same-origin state-changing requests, a custom UI header, JSON schemas, and a 64 KiB
body limit. The server sends a restrictive Content Security Policy and never listens on `0.0.0.0`. Use
`project-context ui --no-open` only for automation; it prints the one-time launch URL to the terminal.

## Beginner Setup: Connect an MCP Client and Initialize Projects Automatically

Project Context MCP is not tied to one AI client. Codex, Claude Code, Cursor, and any other client that supports stdio MCP can connect to the same local project data.

“Default startup” has two layers: register the MCP server in the client you use, then add a client-level global instruction that tells it to call `project_open` and `project_context` during the first task in a repository. `project_open` performs the initial or incremental index and starts change tracking inside MCP, so clients do not need separate `project_index` or `project_watch` instructions. Merely opening a client without starting a task does not scan disks in the background.

### Step 1: Install and build

```powershell
git clone https://github.com/hh357418341-create/project_context_mcp.git D:\tools\project-context-mcp
cd D:\tools\project-context-mcp
npm install
npm run typecheck
npm test
npm run build
```

Node.js 22 or newer is required. Replace the installation and project-root paths below with your own absolute paths.

### Step 2: Initialize personal storage once

Windows:

```powershell
node dist/cli.js init --storage user --allow-project-root D:\project
```

macOS/Linux:

```bash
node dist/cli.js init --storage user --allow-project-root "$HOME/code"
```

Run this step only once. `--allow-project-root` defines the security boundary for projects that may be registered; add more absolute roots to the same command when needed. The MCP never silently chooses a storage directory.

### Step 3: Add the MCP to your client

Configure only the clients you actually use.

#### Codex

Using the Codex CLI is recommended because it avoids hand-editing TOML:

```powershell
codex mcp add project-context -- node D:/tools/project-context-mcp/dist/mcp/server.js
codex mcp get project-context
```

`codex mcp get project-context` should report `enabled: true`. Alternatively, edit `~/.codex/config.toml` manually:

```toml
[mcp_servers.project-context]
type = "stdio"
command = "node"
args = ["D:/tools/project-context-mcp/dist/mcp/server.js"]
```

If `node` is not on `PATH`, use the absolute path to the Node executable as `command`. Restart Codex or begin a new session after changing the configuration.

#### Claude Code

Use user scope to make the server available across the current user's Claude Code projects:

```powershell
claude mcp add --scope user project-context -- node D:/tools/project-context-mcp/dist/mcp/server.js
claude mcp get project-context
```

For another stdio MCP client, set the command to `node` and the argument to the absolute path of the built `dist/mcp/server.js` file.

### Step 4: Add a global client instruction

Create or edit the file used by your client:

- Codex: `%USERPROFILE%\.codex\AGENTS.md` on Windows or `~/.codex/AGENTS.md` on macOS/Linux;
- Claude Code: `%USERPROFILE%\.claude\CLAUDE.md` on Windows or `~/.claude/CLAUDE.md` on macOS/Linux;
- Cursor or another client: add the block to its global User Rules rather than only to one repository's local rules.

Add the following startup rules. If the file already contains personal instructions, append this block instead of replacing the file.

```markdown
<!-- project-context-mcp:start -->
# Cross-session Project Context (project-context-mcp)

Use project-context-mcp to retain sourced project knowledge across AI coding sessions.

## Session Workflow
1. At the beginning of the first user turn in a repository, call `storage_status`.
2. Call `project_open` with the repository's absolute root path and reuse the returned project ID. The MCP server synchronizes the index and manages change tracking for the current process.
3. Before substantial implementation work, call `project_context` with the current task and `format: "compact"` when available. For work spanning multiple repositories, include only explicitly relevant open projects in `relatedProjectIds`. Check warnings and read the ranked files at the indicated lines. Inspect structured fields directly without slicing serialized JSON. Use `project_find_files` for missing paths and `project_search` for targeted excerpts. Verify current Git state before releases.
4. Use `project_search` for indexed text, symbols, memories, and code relationships instead of guessing. Managed pending changes are flushed before reads.
5. For non-trivial work, call `task_start` with an appropriate stage and acceptance criteria. Save concrete progress/next actions with `task_checkpoint`; omitted fields are preserved and supplied arrays replace the field. Complete only after required verification passes, acceptance evidence is saved, and no next actions/blockers remain. Use `task_reopen` with a reason, requestId and latest task_history sequence as expectedRevision if required work was omitted. Completion flushes pending project changes.

## Memory Rules
- Review `memory_candidates` after indexing Git changes. Accept or reject candidates explicitly; never accept them automatically.
- Use `memory_remember` only for durable decisions, constraints, lessons, or facts with a clear source.
- Never store credentials, private keys, tokens, full chat transcripts, or full Git diffs.
- Run `project_doctor` when stored context appears incomplete or inconsistent.
<!-- project-context-mcp:end -->
```

The bootstrap workflow belongs in a user-level global instruction that the client reads before starting a task, not only in the Project Context workbench's global rules. Workbench rules are returned only after `project_context` has already been called, so they cannot bootstrap the first MCP calls.

### Step 5: Verify first-project initialization

Open a repository under an allowed root that has not been registered before, start the configured MCP client, and send the first normal task message. The global instructions should make the client call:

```text
storage_status
project_open
project_context
```

Expected results:

- `project_open` returns a stable `prj_...` project ID;
- `.project-context/project.db` appears in the repository;
- `project_open` completes the initial or incremental index and starts managed change tracking for the MCP process;
- `project_context` returns memories, rules, task checkpoints, and indexed evidence relevant to the current task.

Add `.project-context/` to the repository's `.gitignore`. If the repository is outside the roots allowed during storage initialization, `project_open` refuses to register it; rerun `init` and explicitly add the correct root.

### Managed indexing is not a permanent background service

The client starts the server from its MCP configuration and follows its global instructions to call `project_open` during the session's first task. MCP completes an incremental index and starts a process-lifetime watcher for that project. `project_search`, `project_context`, `task_complete`, and `task_cancel` flush pending changes before continuing. Restarting the client or MCP process discards the old watcher, while the next `project_open` synchronizes and starts a new one. CLI workflows retain explicit `index` and `watch` controls.

For client-specific configuration, see the official Codex documentation for [MCP](https://developers.openai.com/codex/mcp/) and [Customization / AGENTS.md](https://developers.openai.com/codex/concepts/customization/), or the Claude Code [MCP](https://docs.anthropic.com/en/docs/claude-code/mcp) documentation.

## Migrating older MCP calls

Update the calls in your client configuration and reconnect the stdio server to refresh its tool inventory. During migration, append `--legacy-tools` to the server arguments to enable the previous names.

| Previous call | Default call |
| --- | --- |
| `task_instruction_claim`, `task_instruction_resolve` | `task_instruction` with `action: "claim"` or `"resolve"` |
| `project_watch_start`, `project_watch_stop`, `project_watch_list` | `project_watch` with `action: "start"`, `"stop"`, or `"list"` |
| `project_unarchive` | `project_archive` with `archived: false` |
| `sync_push`, `sync_pull` | `sync_transfer` with `direction: "push"` or `"pull"` |

## MCP Tools (55, local stdio)

Use `project_build_info` for the running version and capabilities. In `project_search`, `codeOnly: true` excludes memories and `view: "model"` returns source locations only.

Use `--development-tools` for an optional 23-tool development profile. See the [tool guide in Chinese](docs/mcp-tool-guide.md) for workflows and profile differences.

- `project_backup_remote`, `project_restore_remote`
- `sync_status`, `sync_transfer`, `sync_conflicts`, `sync_resolve`
- `project_search_enhanced`, `project_definition` (explicit local configuration required)

- `storage_status`
- `project_discover` ranks projects using matching terms from past work.
- `project_open`, `project_list`, `project_update`, `project_archive`, `project_relocate`
- `project_delete`, `project_restore`, `project_restore_encrypted`
- `project_find_files` ranks unique files by task, path or symbol. Returns 15 files by default with reasons and up to three line ranges per file.
- `project_index`, `project_search`, `project_context`, `project_health`
- `project_watch`
- `project_doctor`, `project_backup`, `project_backup_encrypted`, `project_export`
- `project_storage`, `project_cleanup`, `project_maintenance_configure`
- `memory_remember`, `memory_list`, `memory_lookup`, `memory_update_status`
- `memory_graph`, `memory_graph_node`
- `memory_knowledge`: list, propose and explicitly review local entities, aliases and relationships with original quotations. The memory graph includes an entity review form; accepted aliases can contribute to task context. No additional service or model dependency is required. See [memory graph](docs/memory-graph.md).
- `memory_candidates`, `memory_candidate_accept`, `memory_candidate_reject`
- `user_memory_remember`, `user_memory_list`, `user_memory_update_status`
- `task_plan`, `task_start`, `task_checkpoint`, `task_list`, `task_query`, `task_history`, `task_complete`, `task_cancel`, `task_reopen`, `task_instruction`

`project_index` returns symbol/relation totals, stale memory IDs, newly generated candidates, and Git metadata. The indexer and watcher skip common cross-language compiler artifacts, including C/C++ `.d` dependency files, `.o/.obj` objects, `.a/.lib` static libraries, precompiled headers, Java/Python bytecode, and coverage or profiling output. Git evidence is preferred when available; projects without Git can still generate candidates from added or changed indexed knowledge documents. Each completed task generates at most one candidate, preferring its summary, then its first risk, then its first explicitly durable completed item, so routine execution records do not become multiple review items. It never returns or stores the full diff. Candidate memories remain review-only until `memory_candidate_accept` is called.

Opening a database created before schema v4 only creates the n-gram table and returns immediately. Existing
content is rebuilt in small committed batches during the next `project_index`, where MCP cancellation and
progress reporting remain active. An interrupted rebuild stays marked incomplete and is safely retried by a
later index run. `project_doctor` reports this state and can also repair it explicitly.

Schema v11 makes n-gram rows reference integer item numbers (`search_items` / `search_terms`), about 73% smaller on
real projects and faster to query. Opening a database only renames the old table; the next `project_index` converts
it in place in term-ordered batches without re-tokenizing, can be interrupted and resumed, and leaves search results
unchanged meanwhile. `search_ngrams` remains as a compatibility view that older processes can still read and write,
and knowledge packs still declare schema 10, so either version can import the other's packs. The freed space stays in
the database free list until a compacting `project_cleanup` runs. Restart all related MCP/Web processes after updating.

Schema v5 adds an index on `chunks(source_id)`. This keeps source removal and foreign-key checks proportional
to the affected chunks instead of repeatedly scanning the entire chunk table.

Project schema v6 adds paragraph excerpts and excerpt hashes to file-source memory bindings. When a whole-file
hash changes but the normalized source paragraph still exists, the binding refreshes its file hash and line
range and remains active. A changed or missing paragraph becomes `stale`; legacy bindings without an excerpt
retain conservative whole-file invalidation. Registry schema v2 adds project archival state and user memories.

MCP `project_open` synchronizes the index and starts controlled change tracking automatically. Explicit
`project_watch` and `project_index` tools remain available for diagnostics and
manual control. The watcher ignores internal databases, VCS metadata, dependencies, and common build output,
applies the same `.git/info/exclude`, root `.gitignore`, and `.project-context-ignore` rules as the indexer (reloaded when edited),
debounces other events, and runs the same incremental index. When several processes (for example Claude Code,
Codex, and the Web workbench) watch one project, an index lease in the database lets only one of them index at a
time; the others wait and skip when that run already covered the file changes they saw. The holder renews the lease
every 30 seconds; if its process exits, the lease lapses within 2 minutes and its unfinished run is marked failed. It never accepts candidates and is released when
the MCP connection closes.

Encrypted backups use a versioned authenticated format with a random salt and IV, scrypt key derivation, and
AES-256-GCM. MCP and CLI calls accept only an environment-variable name (`passphraseEnv`), never a raw
passphrase. The passphrase is not stored, so losing it makes the backup unrecoverable. Plaintext temporary
backup files are removed after success or failure.

When the registered project root itself is named `.codex`, runtime-only directories such as `sessions`,
`.tmp`, `plugins/cache`, logs, attachments, SQLite state, and secret stores are excluded automatically.
Directories with the same names remain indexable in ordinary application repositories.

Successful tools return validated `structuredContent` and retain JSON `TextContent` for older clients. To avoid placing the same large result into a model context twice, `TextContent` above roughly 2,000 characters is replaced with a short notice; the complete result remains in `structuredContent.result`. Omit `budgetTokens` in compact mode for an adaptive budget based on intent and candidate size. Single-project ceilings range from 3,000 to 6,000 tokens, with up to 10,000 across projects. Explicit limits take precedence. Full mode and resume prompts still default to 3,000 tokens.

Automatic compact budgets shrink with the current Codex thread’s estimated remaining space. Single-project requests with enough space can gain 500 tokens based on recent evidence omissions. Use “resume” to find saved progress. Local recovery bookmarks expire after seven days. Set `PROJECT_CONTEXT_SESSION_WINDOW=0` to disable sampling and bookmarks. See the [tool guide](docs/mcp-tool-guide.md).

## MCP Resources And Prompts

- Static project registry: `project-context://projects`
- Templates for project health, individual memories, tasks, and indexed sources
- `resume-project-task` prompt for task-focused context and checkpoints
- `review-memory-candidates` prompt for explicit candidate review

## Database Cleanup and Automatic Maintenance

Open `node dist/cli.js ui`, then **Project portrait → Database maintenance** to inspect database/WAL/SHM sizes and free pages, preview cleanup, and explicitly apply it. Cleanup removes only completed/failed index-run logs older than 30 days by default, retaining the 10 most recent finished runs. Memories (including stale ones), tasks, candidates, and current source/search indexes are preserved.

The panel separates storage metrics, manual cleanup, and automatic settings into a responsive layout. Preview/execution details show run IDs, timestamps, completion status, and scan/index counts. Manual retention is independent of the saved automatic policy. Recent history retains at most 20 manual/automatic cleanups with up to 100 detail rows each, explicit truncation, and exact deleted totals. Actual deleted-row details are saved in the deletion transaction; unfinished compaction retains its phase. Expand a row to read its saved error paths/messages: up to 5 errors per run, 200 characters per path and 500 per message, with truncation notices and detected secrets masked. These are saved index records, not full terminal output. Past cleanups without recorded details cannot be reconstructed; cleanup removes database logs, not project files.

Index logs support 10/20/50/100 rows per page, all/completed/failed/running filters, and previous/next navigation. Cleanup history can display 5/10/20 recent operations. Neither browsing nor expanding logs requires cleanup.

Expanding a log reads existing content without triggering indexing. Manual indexing updates project status while keeping the current log view, filters, and page intact. Use Refresh logs to request updated rows; records still on the current page retain their expanded state, focus, and scroll position where possible. Older records show their saved summary/errors without requiring another index run.

Schema v7 adds bounded process logs for new index runs: start, indexed files, skip reasons, removed index sources, and final outcome, without copying source contents. Each run stores at most 100 events and about 32 KiB, retaining the final outcome and marking truncation. Cleanup history retains up to 10 process events per run. Existing records are preserved with no invented process content; run indexing with the updated service to generate new logs.

The first manual cleanup runs a full `VACUUM` and switches the database to incremental reclamation (`auto_vacuum = INCREMENTAL`); later manual and automatic cleanups return free pages in short steps instead of rewriting the file, so their cost follows the free space rather than the database size. Cleanup attempts WAL truncation. It reports actual space changes and distinguishes committed history deletion from incomplete compaction. Free-page estimates do not guarantee savings. The first compaction of a large database may take time (about 30 seconds for 1.2 GB) and requires additional disk space; run it when idle. WAL/SHM files are never manually deleted.

Automatic maintenance is **enabled by default and can be turned off per project** in the same panel. Successful indexing checks whether the maintenance interval (24 hours by default) has elapsed, then prunes old index logs and reclaims free pages: databases already in incremental mode reclaim in short steps once free pages reach 16 MiB (up to about 512 MiB per run); databases not yet converted are fully compacted automatically only up to 256 MiB and when free pages reach both 16 MiB and 20%. Larger databases are never rewritten unasked and need one manual reclamation. Otherwise maintenance uses a passive WAL checkpoint, and routine runs that neither delete logs nor reclaim space are not added to cleanup history. This is an indexing-triggered check, not a background scheduler while the service is stopped. The panel shows the latest automatic result; turning the switch off stops future runs.

The project portrait shows a **Reclaimable space** banner with a one-click **Reclaim now** button once free pages reach 64 MiB (or at least 16 MiB and 20% of the database), and says whether automatic maintenance will handle it. After confirmation it prunes logs using the automatic retention and reclaims the space.

```powershell
node dist/cli.js storage <project-id>
node dist/cli.js cleanup <project-id> --retention-days 30
node dist/cli.js cleanup <project-id> --apply --confirm <project-id>
node dist/cli.js maintenance <project-id> --enabled true --retention-days 30 --interval-hours 24
```

Use `--no-vacuum` to prune logs without compaction, or `--enabled false` to disable automation. MCP equivalents are `project_storage`, `project_cleanup` (defaults to `dryRun: true`; execution requires matching `confirmProjectId`), and `project_maintenance_configure`. These MCP tools return run records and cleanup history as summaries without process logs, error text, or per-run details (on a real project `project_storage` dropped from about 306,000 to about 5,700 characters); the workbench shows the full content. Current indexes can legitimately dominate database size; reduce indexed scope with ignore rules before reclaiming space if needed.

## Storage Layout

```text
<storage-root>/
├── registry.db
└── recovery/
    └── <project-id>-<timestamp>.db

<project-root>/
└── .project-context/
    └── project.db
```

`registry.db` contains project registrations and user-level memories. Per-project databases contain indexes,
project memories, candidate audit records, and task checkpoints. The recovery directory receives an internal
safety backup before an archived project database is overwritten or a legacy central database is migrated.
Registry schema v3 migrates existing `<storage-root>/projects/<project-id>/project.db` files into their registered
project roots after taking a validated recovery snapshot. `.project-context/` is always excluded from indexing
and is included in the repository `.gitignore`. Full chat transcripts, full Git diffs,
detected secret values, and encryption passphrases are not stored.
