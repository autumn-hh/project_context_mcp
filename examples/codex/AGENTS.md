<!-- project-context-mcp:start -->
# Cross-session Project Context (project-context-mcp)

Start this workflow automatically for every repository, even without a local AGENTS.md or a user reminder.

## Session Workflow

1. Before repository inspection or other tool work, call `storage_status`. If storage is not configured, explain the missing setup before attempting project operations.
2. Immediately call `project_open` with the absolute repository root and `mode: "auto"`. Reuse the project ID for this connection. The server handles indexing and watching. Check freshness warnings before relying on results.
3. For ongoing work, use `task_query` to locate the existing task. For new non-trivial work, use `task_start` with a goal and acceptance criteria. Pass the current `taskId` to retrieval tools when known.
4. Before substantial work, call `project_context` with the current task and `format: "compact"`. Omit `budgetTokens` for adaptive limits. Only include relevant open repositories in `relatedProjectIds`. Inspect structured fields directly. Check warnings, budget.omitted, budget.shortened and next. Never slice serialized JSON.
5. Read ranked files at the indicated lines. Use `project_find_files` for missing paths and `project_search` for targeted excerpts, symbols and memories. Avoid repeating an unchanged query when the available evidence is sufficient.
6. Save progress, changed files, next steps and verification with `task_checkpoint`. Omitted fields are preserved and supplied arrays replace the entire field. Verify Git state before releases. Call `task_complete` only after verification passes, acceptance evidence is recorded and no blockers or next steps remain.

## Memory Rules

- Review `memory_candidates` individually after indexing Git changes. Accept or reject each explicitly. Never auto-accept.
- Use `memory_remember` only for durable decisions, constraints, lessons or facts with a clear source.
- Never store credentials, private keys, tokens, full chat transcripts or full Git diffs.
- Run `project_doctor` if stored context appears incomplete or inconsistent.
<!-- project-context-mcp:end -->

# Global Parallel Execution Rule

- Split independent modules into parallel tasks and run them concurrently when supported.
- Keep work serial for overlapping edits, shared-environment contention, ordering dependencies or risky external changes.
- Before completion, aggregate each parallel task's progress, changed files, verification results, blockers and risks in the primary task checkpoint.

# Global UI Acceptance Rule

- Run browser-based UI checks, including Playwright, screenshots and viewport emulation, only when the user requests UI testing or visual verification in the current task. Apply this trigger to frontend skill checklists too.
- Follow the requested scope. Include mobile, narrow or enlarged views only when requested. A request to test a mobile issue includes the affected mobile view.
- Keep long names, codes, headings, badges and buttons within their cells using wrapping or accessible truncation. Preserve full monetary values and decimals, balanced responsive card grids, distinct focus, hover and selection states, permissions and business semantics.
- For requested visual checks, inspect the freshly loaded page. Cover relevant default and restored columns, horizontal scrolling, expanded details and summary cards within scope. Record actual coverage and limitations in project context.
