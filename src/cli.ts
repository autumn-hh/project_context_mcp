#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { Command, Option } from "commander";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { isAbsolute, join, resolve } from "node:path";
import { ProjectContextApp } from "./core/app.js";
import { defaultUserStorageRoot, saveGlobalConfig } from "./config/paths.js";
import { connectionStatusFromDisk, saveConnectionConfig } from "./config/connection.js";
import { ProjectContextError, errorMessage } from "./shared/errors.js";
import { memoryStatusSchema, memoryTypeSchema } from "./memory/memory-service.js";
import { userMemoryScopeSchema, userMemorySourceKindSchema } from "./memory/user-memory-service.js";
import type { TaskCheckpointPatch } from "./tasks/task-service.js";
import { taskStageSchema, taskWorkflowSchema } from './tasks/task-workflow.js';
import { taskQuerySchema } from "./tasks/task-query.js";
import { startUiServer } from "./ui/server.js";
import { DEFAULT_WATCH_DEBOUNCE_MS } from "./indexing/watch-service.js";
import { PACKAGE_VERSION } from "./shared/version.js";
import { validateRemoteTarget } from "./storage/remote/s3.js";
import { SYNC_TABLES } from "./storage/sync/event-store.js";
import { registerTeamCli } from "./team/cli.js";
import { registerExtensionsCli } from "./extensions-cli.js";
import { reportStoppedServers } from "./shared/process-freshness.js";

const program = new Command()
  .name("project-context")
  .description("Cross-session project intelligence and memory")
  .version(PACKAGE_VERSION)
  .showHelpAfterError();

program.command("init")
  .description("Choose and initialize persistent memory storage")
  .option("--storage <mode-or-path>", "user, project, or an absolute custom path")
  .option("--project-root <path>", "project root used by project storage mode")
  .option("--allow-project-root <paths...>", "absolute roots from which projects may be registered")
  .option("--allow-output-root <paths...>", "absolute roots to which backups and exports may be written")
  .action(async (options: {
    storage?: string;
    projectRoot?: string;
    allowProjectRoot?: string[];
    allowOutputRoot?: string[];
  }) => {
    const storageRoot = await chooseStorage(options.storage, options.projectRoot);
    const config = await saveGlobalConfig(storageRoot, {
      allowedProjectRoots: options.allowProjectRoot ?? [resolve(options.projectRoot ?? process.cwd())],
      allowedOutputRoots: options.allowOutputRoot ?? [storageRoot],
    });
    print({ configured: true, ...config });
  });

const project = program.command("project").description("Register and inspect projects");
project.command("open")
  .argument("<root>", "project root")
  .action(withApp(async (app, root: string) => print(await app.openProject(root))));
project.command("list")
  .option("--include-archived", "include archived projects", false)
  .action(withApp((app, options: { includeArchived: boolean }) => print(app.projects.list(options.includeArchived))));
project.command("update")
  .argument("<project-id>")
  .requiredOption("--name <name>")
  .action(withApp((app, projectId: string, options: { name: string }) => {
    print(app.updateProject(projectId, options.name));
  }));
project.command("archive")
  .argument("<project-id>")
  .action(withApp((app, projectId: string) => print(app.archiveProject(projectId))));
project.command("unarchive")
  .argument("<project-id>")
  .action(withApp((app, projectId: string) => print(app.unarchiveProject(projectId))));
project.command("relocate")
  .argument("<project-id>")
  .argument("<new-root>")
  .action(withApp(async (app, projectId: string, newRoot: string) => {
    print(await app.relocateProject(projectId, newRoot));
  }));
project.command("delete")
  .argument("<project-id>")
  .requiredOption("--confirm <project-id>", "must exactly match the project ID")
  .option("--purge", "permanently delete the archived project database", false)
  .option("--backup <absolute-destination>", "create a final backup before purge")
  .action(withApp(async (app, projectId: string, options: {
    confirm: string; purge: boolean; backup?: string;
  }) => {
    print(await app.deleteProject(projectId, {
      confirmProjectId: options.confirm,
      purge: options.purge,
      ...(options.backup ? { backupDestination: options.backup } : {}),
    }));
  }));
project.command("restore")
  .argument("<source>", "absolute backup database path")
  .option("--root <path>", "authorized project root for a new restored project")
  .option("--name <name>", "name for a new restored project")
  .option("--project-id <id>", "archived project to replace")
  .option("--confirm <id>", "must exactly match --project-id")
  .action(withApp(async (app, source: string, options: {
    root?: string; name?: string; projectId?: string; confirm?: string;
  }) => {
    print(await app.restoreProject({
      source,
      ...(options.root ? { root: options.root } : {}),
      ...(options.name ? { name: options.name } : {}),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.confirm ? { confirmProjectId: options.confirm } : {}),
    }));
  }));
project.command("restore-encrypted")
  .argument("<source>", "absolute encrypted backup path")
  .requiredOption("--passphrase-env <name>", "environment variable containing the passphrase")
  .option("--root <path>", "authorized project root for a new restored project")
  .option("--name <name>", "name for a new restored project")
  .option("--project-id <id>", "archived project to replace")
  .option("--confirm <id>", "must exactly match --project-id")
  .action(withApp(async (app, source: string, options: {
    passphraseEnv: string; root?: string; name?: string; projectId?: string; confirm?: string;
  }) => {
    print(await app.encryptedRestore({
      source,
      passphraseEnv: options.passphraseEnv,
      ...(options.root ? { root: options.root } : {}),
      ...(options.name ? { name: options.name } : {}),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.confirm ? { confirmProjectId: options.confirm } : {}),
    }));
  }));

program.command("index")
  .argument("<project-id>")
  .action(withApp(async (app, projectId: string) => print(await app.index(projectId))));

program.command("watch")
  .description("Watch a project and incrementally index debounced file changes")
  .argument("<project-id>")
  .option("--debounce <milliseconds>", "debounce interval", numberOption, DEFAULT_WATCH_DEBOUNCE_MS)
  .option("--no-initial-index", "wait for the first file change before indexing")
  .action(async (projectId: string, options: { debounce: number; initialIndex: boolean }) => {
    const app = await ProjectContextApp.create();
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      print(app.watchStop(projectId));
      app.close();
    };
    try {
      print(app.watchStart(projectId, options.debounce, options.initialIndex));
      void reportStoppedServers();
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      stop();
    } finally {
      if (!stopped) stop();
    }
  });

program.command("ui")
  .description("Open the localhost rule manager and context preview")
  .option("--port <number>", "localhost port; 0 chooses an available port", numberOption, 0)
  .option("--no-open", "do not open the system browser")
  .option("--monitor", "open the MCP monitoring dashboard")
  .action(async (options: { port: number; open: boolean; monitor?: boolean }) => {
    const ui = await startUiServer({ port: options.port, openBrowser: options.open, monitor: !!options.monitor });
    void reportStoppedServers();
    print({
      url: ui.url,
      ...(options.open ? {} : { launchUrl: ui.launchUrl }),
      listeningOn: "127.0.0.1",
    });
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await ui.close();
  });

program.command("search")
  .argument("<project-id>")
  .argument("<query>")
  .option("--limit <number>", "maximum results", numberOption, 20)
  .action(withApp((app, projectId: string, query: string, options: { limit: number }) => {
    print(app.search(projectId, query, options.limit));
  }));

const memory = program.command("memory").description("Manage long-term project memories");
memory.command("add")
  .argument("<project-id>")
  .requiredOption("--type <type>", memoryTypeSchema.options.join(", "))
  .requiredOption("--title <title>")
  .requiredOption("--content <content>")
  .requiredOption("--source-kind <kind>", "user, file, git, tool, inference, or import")
  .option("--source-ref <reference>")
  .option("--reason <reason>")
  .option("--scope <scope...>")
  .option("--confidence <number>", "0 through 1", numberOption)
  .option("--supersedes <memory-id>")
  .action(withApp((app, projectId: string, options: Record<string, unknown>) => {
    const type = memoryTypeSchema.parse(options.type);
    const confidence = options.confidence as number | undefined;
    if (confidence !== undefined && (confidence < 0 || confidence > 1)) {
      throw new ProjectContextError("INVALID_CONFIDENCE", "Confidence must be between 0 and 1.");
    }
    print(app.remember(projectId, {
      type,
      title: String(options.title),
      content: String(options.content),
      sourceKind: String(options.sourceKind),
      ...(options.sourceRef ? { sourceRef: String(options.sourceRef) } : {}),
      ...(options.reason ? { reason: String(options.reason) } : {}),
      ...(options.scope ? { scope: options.scope as string[] } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(options.supersedes ? { supersedesId: String(options.supersedes) } : {}),
    }));
  }));
memory.command("list")
  .argument("<project-id>")
  .option("--status <status>", "memory status", "active")
  .option("--limit <number>", "maximum results", numberOption, 50)
  .action(withApp((app, projectId: string, options: { status: string; limit: number }) => {
    print(app.memories(projectId, options.status, options.limit));
  }));
memory.command("normalize-task-titles")
  .description("Preview legacy task-summary titles; apply the reviewed snapshot or cancel without changes")
  .argument("<project-id>")
  .option("--apply", "apply title changes after preview", false)
  .option("--preview-hash <hash>", "apply an explicitly reviewed preview without interactive confirmation")
  .option("--cancel", "cancel without changing titles", false)
  .action(withApp(async (app, projectId: string, options: { apply: boolean; previewHash?: string; cancel: boolean }) => {
    const preview = app.previewTaskSummaryTitles(projectId);
    if (options.cancel) { print({ cancelled: true, changed: 0 }); return; }
    if (!options.apply) { print(preview); return; }
    if (options.previewHash) { print(app.normalizeTaskSummaryTitles(projectId, options.previewHash)); return; }
    print(preview);
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new ProjectContextError("TITLE_PREVIEW_REQUIRED", "Review the preview and pass --preview-hash to apply non-interactively.");
    }
    const rl = createInterface({ input, output });
    try {
      const answer = (await rl.question("Apply these title changes? [y/N]: ")).trim().toLowerCase();
      if (answer !== "y" && answer !== "yes") { print({ cancelled: true, changed: 0 }); return; }
      print(app.normalizeTaskSummaryTitles(projectId, preview.previewHash));
    } finally { rl.close(); }
  }));
memory.command("status")
  .argument("<project-id>")
  .argument("<memory-id>")
  .addOption(new Option("--set <status>").choices(memoryStatusSchema.options).makeOptionMandatory())
  .action(withApp((app, projectId: string, memoryId: string, options: { set: string }) => {
    print(app.setMemoryStatus(projectId, memoryId, memoryStatusSchema.parse(options.set)));
  }));
memory.command("candidates")
  .argument("<project-id>")
  .option("--status <status>", "pending, accepted, or rejected", "pending")
  .option("--limit <number>", "maximum results", numberOption, 50)
  .action(withApp((app, projectId: string, options: { status: string; limit: number }) => {
    print(app.candidates(projectId, options.status, options.limit));
  }));
memory.command("accept")
  .argument("<project-id>")
  .argument("<candidate-id>")
  .option("--type <type>", "reviewed memory type")
  .option("--title <title>", "stable memory title")
  .option("--content <content>", "reviewed conclusion")
  .action(withApp((app, projectId: string, candidateId: string, options: { type?: string; title?: string; content?: string }) => {
    print(app.acceptCandidate(projectId, candidateId, {
      ...(options.type ? { type: memoryTypeSchema.parse(options.type) } : {}),
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(options.content !== undefined ? { content: options.content } : {}),
    }));
  }));
memory.command("reject")
  .argument("<project-id>")
  .argument("<candidate-id>")
  .action(withApp((app, projectId: string, candidateId: string) => {
    print(app.rejectCandidate(projectId, candidateId));
  }));

const userMemory = program.command("user-memory").description("Manage cross-project user memories");
userMemory.command("add")
  .requiredOption("--type <type>", memoryTypeSchema.options.join(", "))
  .requiredOption("--title <title>")
  .requiredOption("--content <content>")
  .requiredOption("--source-kind <kind>", userMemorySourceKindSchema.options.join(", "))
  .addOption(new Option("--scope-level <level>").choices(userMemoryScopeSchema.options).default("user"))
  .option("--project-id <id>")
  .option("--scope-ref <reference>")
  .option("--reason <reason>")
  .option("--confidence <number>", "0 through 1", numberOption)
  .option("--supersedes <memory-id>")
  .action(withApp((app, options: Record<string, unknown>) => {
    print(app.rememberUser({
      type: memoryTypeSchema.parse(options.type),
      title: String(options.title),
      content: String(options.content),
      sourceKind: userMemorySourceKindSchema.parse(options.sourceKind),
      scopeLevel: userMemoryScopeSchema.parse(options.scopeLevel),
      ...(options.projectId ? { projectId: String(options.projectId) } : {}),
      ...(options.scopeRef ? { scopeRef: String(options.scopeRef) } : {}),
      ...(options.reason ? { reason: String(options.reason) } : {}),
      ...(options.confidence !== undefined ? { confidence: Number(options.confidence) } : {}),
      ...(options.supersedes ? { supersedesId: String(options.supersedes) } : {}),
    }));
  }));
userMemory.command("list")
  .option("--status <status>", "memory status", "active")
  .option("--limit <number>", "maximum results", numberOption, 50)
  .action(withApp((app, options: { status: string; limit: number }) => {
    print(app.userMemories(memoryStatusSchema.parse(options.status), options.limit));
  }));
userMemory.command("status")
  .argument("<memory-id>")
  .addOption(new Option("--set <status>").choices(memoryStatusSchema.options).makeOptionMandatory())
  .action(withApp((app, memoryId: string, options: { set: string }) => {
    print(app.setUserMemoryStatus(memoryId, memoryStatusSchema.parse(options.set)));
  }));

const task = program.command("task").description("Manage cross-session task checkpoints");
task.command("start")
  .argument("<project-id>")
  .argument("<goal>")
  .addOption(new Option('--stage <stage>', 'work stage; use backlog for unscheduled work').choices(taskStageSchema.options).default('executing'))
  .option('--waiting-reason <text>', 'required for waiting or explicitly user-paused work')
  .action(withApp((app, projectId: string, goal: string, options: {stage:string;waitingReason?:string}) => print(app.startTask(projectId, goal, {
    source: "cli", stage:taskStageSchema.parse(options.stage),
    ...(options.waitingReason !== undefined ? {waitingReason:options.waitingReason} : {}),
  }))));
task.command("list")
  .argument("<project-id>")
  .option("--status <status>", "task status", "in_progress")
  .action(withApp((app, projectId: string, options: { status: string }) => {
    print(app.tasks(projectId, options.status));
  }));
task.command("query")
  .description("Page through tasks in one or all projects")
  .option("--project <id>", "limit results to this project")
  .addOption(new Option('--stage <stage>', 'filter unfinished tasks by work stage').choices(taskStageSchema.options))
  .option("--status <status>", "all, in_progress, completed, or cancelled", "all")
  .option("--query <text>", "search goals and checkpoint summaries", "")
  .option("--sort <field>", "updated, created, or completed", "updated")
  .option("--limit <number>", "page size (1–100)", numberOption, 20)
  .option("--offset <number>", "number of rows to skip", numberOption, 0)
  .option("--include-archived", "include archived projects", false)
  .action(withApp((app, options: Record<string, unknown>) => print(app.queryTasks(taskQuerySchema.parse({
    projectId: options.project, status: options.status, stage:options.stage, q: options.query, sort: options.sort,
    limit: options.limit, offset: options.offset, includeArchived: options.includeArchived,
  })))));
task.command("history")
  .argument("<project-id>")
  .argument("<task-id>")
  .option("--limit <number>", "page size (1–100)", numberOption, 20)
  .option("--offset <number>", "number of events to skip", numberOption, 0)
  .action(withApp((app, projectId: string, taskId: string, options: { limit: number; offset: number }) => {
    print(app.taskHistory(projectId, taskId, options));
  }));
task.command("checkpoint")
  .argument("<project-id>")
  .argument("<task-id>")
  .option("--summary <text>")
  .option("--completed <item...>")
  .option("--next <item...>")
  .option("--changed-file <path...>")
  .option("--blocker <item...>")
  .option("--risk <item...>")
  .option('--clear <field...>', 'explicitly clear completed, next, changedFiles, verification, blockers or risks')
  .option("--request-id <id>", "reuse on retries to avoid replaying an older checkpoint")
  .action(withApp((app, projectId: string, taskId: string, options: Record<string, unknown>) => {
    print(app.checkpoint(projectId, taskId, checkpointFromOptions(options), {
      source: "cli", ...(options.requestId ? { requestId: String(options.requestId) } : {}),
    }));
  }));
task.command("complete")
  .argument("<project-id>")
  .argument("<task-id>")
  .option('--expected-revision <number>', 'reject a stale task history sequence', numberOption)
  .action(withApp((app, projectId: string, taskId: string, options:{expectedRevision?:number}) => print(app.completeTask(projectId, taskId, undefined, { source: "cli", ...options }))));
task.command('workflow').argument('<project-id>').argument('<task-id>')
  .requiredOption('--file <path>', 'JSON containing stage, acceptance criteria/evidence and waitingReason')
  .action(withApp(async (app, projectId:string, taskId:string, options:{file:string}) => {
    const workflow=taskWorkflowSchema.parse(JSON.parse(await readFile(options.file,'utf8')));
    print(app.checkpoint(projectId,taskId,workflow,{source:'cli'}));
  }));
task.command('reopen').argument('<project-id>').argument('<task-id>').requiredOption('--reason <text>')
  .requiredOption('--request-id <id>', 'reuse for retries')
  .requiredOption('--expected-revision <number>', 'latest task history sequence', numberOption)
  .action(withApp((app,projectId:string,taskId:string,options:{reason:string;requestId:string;expectedRevision:number})=>print(app.reopenTask(projectId,taskId,options.reason,{source:'cli',requestId:options.requestId,expectedRevision:options.expectedRevision}))));
task.command("cancel")
  .argument("<project-id>")
  .argument("<task-id>")
  .option('--expected-revision <number>', 'reject a stale task history sequence', numberOption)
  .action(withApp((app, projectId: string, taskId: string, options:{expectedRevision?:number}) => print(app.cancelTask(projectId, taskId, { source: "cli", ...options }))));

program.command("context")
  .argument("<project-id>")
  .argument("<task>")
  .option("--budget <tokens>", "approximate token budget", numberOption, 3_000)
  .action(withApp((app, projectId: string, taskText: string, options: { budget: number }) => {
    print(app.context(projectId, taskText, options.budget));
  }));

program.command("doctor")
  .argument("<project-id>")
  .option("--repair", "rebuild derived FTS indexes when inconsistent", false)
  .action(withApp(async (app, projectId: string, options: { repair: boolean }) => {
    print(await app.doctor(projectId, options.repair));
  }));

program.command("health")
  .argument("<project-id>")
  .action(withApp((app, projectId: string) => print(app.health(projectId))));

program.command("storage")
  .argument("<project-id>")
  .description("show database size, reclaimable space, and maintenance settings")
  .action(withApp((app, projectId: string) => print(app.storageUsage(projectId))));

program.command("cleanup")
  .argument("<project-id>")
  .description("preview old index-log cleanup; use --apply --confirm to execute")
  .option("--retention-days <days>", "keep logs for this many days (1-3650)", numberOption, 30)
  .option("--apply", "execute cleanup instead of preview", false)
  .option("--confirm <project-id>", "exact project ID required when applying")
  .option("--no-vacuum", "only prune history; skip database compaction")
  .action(withApp((app, projectId: string, options: { retentionDays: number; apply: boolean; confirm?: string; vacuum: boolean }) => {
    print(app.cleanupProject(projectId, {
      dryRun: !options.apply, retentionDays: options.retentionDays, vacuum: options.vacuum,
      ...(options.confirm ? { confirmProjectId: options.confirm } : {}),
    }));
  }));

program.command("maintenance")
  .argument("<project-id>")
  .description("configure automatic cleanup after indexing (on by default)")
  .requiredOption("--enabled <true|false>", "enable or disable automatic cleanup")
  .option("--retention-days <days>", "keep index logs for this many days", numberOption, 30)
  .option("--interval-hours <hours>", "minimum hours between maintenance runs", numberOption, 24)
  .action(withApp((app, projectId: string, options: { enabled: string; retentionDays: number; intervalHours: number }) => {
    if (options.enabled !== "true" && options.enabled !== "false") {
      throw new ProjectContextError("INVALID_MAINTENANCE_POLICY", "--enabled must be true or false.");
    }
    print(app.setMaintenanceSettings(projectId, {
      enabled: options.enabled === "true", retentionDays: options.retentionDays, intervalHours: options.intervalHours,
    }));
  }));

const backupCommand = program.command("backup")
  .argument("<project-id>")
  .argument("<absolute-destination>")
  .action(withApp(async (app, projectId: string, destination: string) => {
    print(await app.backup(projectId, destination));
  }));
backupCommand.command("push-remote").argument("<project-id>").requiredOption("--remote <name>")
  .option("--user-memory <ids...>", "explicit user rule IDs")
  .option("--include-source-excerpts", "include stored source excerpts", false)
  .action(withApp(async (app, projectId: string, options: { remote: string; userMemory?: string[]; includeSourceExcerpts: boolean }) => {
    print(await app.backupRemote(projectId, options.remote, { includeSourceExcerpts: options.includeSourceExcerpts,
      ...(options.userMemory ? { userMemoryIds: options.userMemory } : {}) }));
  }));
backupCommand.command("pull-remote").argument("<object-key>").argument("<new-absolute-directory>")
  .requiredOption("--remote <name>")
  .action(withApp(async (app, key: string, directory: string, options: { remote: string }) => {
    print(await app.restoreRemote(options.remote, key, directory));
  }));
const remote = program.command("remote").description("Explicit local configuration of encrypted remote backups");
const sync = program.command("sync").description("Explicit encrypted multi-device synchronization");
sync.command("configure").argument("<project-id>").requiredOption("--space <sync-id>").requiredOption("--remote <name>")
  .action(withApp(async (app, projectId: string, options: { space: string; remote: string }) => print(await app.configureSync(projectId, { syncId: options.space, remoteName: options.remote }))));
sync.command("status").argument("<project-id>").action(withApp((app, id: string) => print(app.syncStatus(id))));
sync.command("push").argument("<project-id>").action(withApp(async (app, id: string) => print(await app.syncPush(id))));
sync.command("pull").argument("<project-id>").action(withApp(async (app, id: string) => print(await app.syncPull(id))));
sync.command("conflicts").argument("<project-id>").action(withApp((app, id: string) => print(app.syncConflicts(id))));
sync.command("resolve").argument("<project-id>").requiredOption("--entity <id>").requiredOption("--choose <event-id>")
  .addOption(new Option("--table <table>").choices([...SYNC_TABLES]).makeOptionMandatory())
  .action(withApp(async (app, id: string, options: { table: typeof SYNC_TABLES[number]; entity: string; choose: string }) => print(await app.resolveSyncConflict(id, options.table, options.entity, options.choose))));
remote.command("add").argument("<name>").requiredOption("--endpoint <url>").requiredOption("--region <region>")
  .requiredOption("--bucket <bucket>").option("--prefix <prefix>", "object prefix", "project-context")
  .requiredOption("--access-key-env <name>").requiredOption("--secret-key-env <name>").option("--session-token-env <name>")
  .requiredOption("--passphrase-env <name>").option("--allow-loopback-http", "allow loopback HTTP for local testing", false)
  .action(withApp(async (app, name: string, options: Record<string, unknown>) => {
    print(await app.configureRemote(name, validateRemoteTarget(options)));
  }));
remote.command("show").argument("<name>").action(withApp(async (app, name: string) => print(await app.remoteTarget(name))));
remote.command("history").argument("<project-id>").action(withApp(async (app, id: string) => print(await app.remoteBackupHistory(id))));

program.command("backup-encrypted")
  .argument("<project-id>")
  .argument("<absolute-destination>")
  .requiredOption("--passphrase-env <name>", "environment variable containing the passphrase")
  .action(withApp(async (app, projectId: string, destination: string, options: { passphraseEnv: string }) => {
    print(await app.encryptedBackup(projectId, destination, options.passphraseEnv));
  }));

program.command("export")
  .argument("<project-id>")
  .argument("<absolute-output-directory>")
  .action(withApp(async (app, projectId: string, outputDirectory: string) => {
    print(await app.export(projectId, outputDirectory));
  }));

const pack = program.command("pack").description("Export, validate and stage portable knowledge snapshots");
pack.command("export").argument("<project-id>").argument("<absolute-destination>")
  .option("--user-memory <ids...>", "explicit user rule IDs, including their replacement ancestors")
  .option("--include-source-excerpts", "include stored source excerpts (may contain code)", false)
  .action(withApp(async (app, projectId: string, destination: string, options: { userMemory?: string[]; includeSourceExcerpts: boolean }) => {
    print(await app.exportPack(projectId, destination, { includeSourceExcerpts: options.includeSourceExcerpts,
      ...(options.userMemory ? { userMemoryIds: options.userMemory } : {}) }));
  }));
pack.command("inspect").argument("<source>")
  .action(withApp(async (app, source: string) => print(await app.inspectPack(source))));
pack.command("restore").argument("<source>").argument("<new-absolute-directory>")
  .description("Stage validated databases in a new directory; does not register a project or apply personal rules")
  .action(withApp(async (app, source: string, directory: string) => print(await app.restorePack(source, directory))));
pack.command("export-encrypted").argument("<project-id>").argument("<absolute-destination>")
  .requiredOption("--passphrase-env <name>", "environment variable containing the passphrase")
  .option("--user-memory <ids...>", "explicit user rule IDs")
  .option("--include-source-excerpts", "include stored source excerpts", false)
  .action(withApp(async (app, projectId: string, destination: string, options: { passphraseEnv: string; userMemory?: string[]; includeSourceExcerpts: boolean }) => {
    print(await app.exportEncryptedPack(projectId, destination, options.passphraseEnv, { includeSourceExcerpts: options.includeSourceExcerpts,
      ...(options.userMemory ? { userMemoryIds: options.userMemory } : {}) }));
  }));
pack.command("restore-encrypted").argument("<source>").argument("<new-absolute-directory>")
  .requiredOption("--passphrase-env <name>", "environment variable containing the passphrase")
  .action(withApp(async (app, source: string, directory: string, options: { passphraseEnv: string }) => {
    print(await app.restoreEncryptedPack(source, directory, options.passphraseEnv));
  }));
pack.command("import-rules").argument("<project-id>").argument("<rules-database>")
  .option("--apply", "apply the import; default previews only", false)
  .option("--allow-global", "explicitly include selected global rules", false)
  .option("--workspace-root <absolute-path>", "explicit destination for workspace-scoped rules")
  .action(withApp(async (app, projectId: string, source: string, options: { apply: boolean; allowGlobal: boolean; workspaceRoot?: string }) => {
    print(await app.importPackRules(projectId, source, { apply: options.apply, allowGlobal: options.allowGlobal,
      ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}) }));
  }));


const connection = program.command("connection").description("Choose local database or an opt-in remote team MCP URL");
connection.command("show")
  .description("Show the current data connection mode")
  .action(async () => print(await connectionStatusFromDisk()));
connection.command("use-local")
  .description("Use the local SQLite database (default)")
  .action(async () => print(await saveConnectionConfig({ mode: "local" })));
connection.command("use-remote")
  .description("Opt in to a remote team HTTP MCP database")
  .requiredOption("--url <url>", "absolute http(s) MCP URL ending with /mcp")
  .option("--token-env <name>", "environment variable that holds the Bearer token", "PROJECT_CONTEXT_TEAM_TOKEN")
  .action(async (options: { url: string; tokenEnv: string }) => {
    print(await saveConnectionConfig({ mode: "remote-team", remoteTeamUrl: options.url, tokenEnv: options.tokenEnv }));
  });

registerTeamCli(program);
registerExtensionsCli(program);
program.parseAsync().catch((error: unknown) => {
  if (error instanceof ProjectContextError) {
    console.error(JSON.stringify({ code: error.code, message: error.message, details: error.details ?? null }, null, 2));
  } else {
    console.error(errorMessage(error));
  }
  process.exitCode = 1;
});

function withApp<T extends unknown[]>(
  callback: (app: ProjectContextApp, ...args: T) => void | Promise<void>,
): (...args: T) => Promise<void> {
  return async (...args: T) => {
    const app = await ProjectContextApp.create();
    try {
      await callback(app, ...args);
    } finally {
      app.close();
    }
  };
}

async function chooseStorage(storage?: string, projectRoot?: string): Promise<string> {
  if (storage) return resolveStorage(storage, projectRoot);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new ProjectContextError(
      "STORAGE_SELECTION_REQUIRED",
      "Interactive storage selection is unavailable. Use --storage user, --storage project, or an absolute path.",
    );
  }
  const rl = createInterface({ input, output });
  try {
    output.write([
      "Project Context needs a persistent location for indexes, decisions, constraints, and task checkpoints.",
      "Secrets, .env contents, credentials, and full chat transcripts are excluded by default.",
      "",
      "1. User directory (recommended)",
      `   ${defaultUserStorageRoot()}`,
      "2. Current project directory",
      `   ${join(resolve(projectRoot ?? process.cwd()), ".project-context")}`,
      "3. Custom absolute path",
      "",
    ].join("\n"));
    const answer = (await rl.question("Choose 1, 2, 3, or enter an absolute path: ")).trim();
    if (answer === "1" || answer === "") return defaultUserStorageRoot();
    if (answer === "2") return join(resolve(projectRoot ?? process.cwd()), ".project-context");
    if (answer === "3") return resolveStorage((await rl.question("Custom absolute path: ")).trim(), projectRoot);
    return resolveStorage(answer, projectRoot);
  } finally {
    rl.close();
  }
}

function resolveStorage(storage: string, projectRoot?: string): string {
  if (storage === "user") return defaultUserStorageRoot();
  if (storage === "project") return join(resolve(projectRoot ?? process.cwd()), ".project-context");
  if (!isAbsolute(storage)) {
    throw new ProjectContextError("INVALID_STORAGE_PATH", "Custom storage path must be absolute.");
  }
  return storage;
}

function checkpointFromOptions(options: Record<string, unknown>): TaskCheckpointPatch {
  const patch: TaskCheckpointPatch = {
    ...(options.summary !== undefined ? { summary: String(options.summary) } : {}),
    completed: options.completed as string[] | undefined, next: options.next as string[] | undefined,
    changedFiles: options.changedFile as string[] | undefined, blockers: options.blocker as string[] | undefined, risks: options.risk as string[] | undefined,
  };
  for (const field of (options.clear as string[] | undefined) ?? []) {
    if (!['completed','next','changedFiles','verification','blockers','risks'].includes(field) || patch[field as keyof TaskCheckpointPatch] !== undefined) {
      throw new ProjectContextError('INVALID_TASK_OPTIONS', `Invalid or conflicting clear field: ${field}`);
    }
    Object.assign(patch, {[field]:[]});
  }
  return patch;
}

function numberOption(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new ProjectContextError("INVALID_NUMBER", `Invalid number: ${value}`);
  return parsed;
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
