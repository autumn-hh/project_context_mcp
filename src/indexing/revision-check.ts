import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProjectContextApp } from "../core/app.js";
import { ProjectContextError } from "../shared/errors.js";
import type { IndexOptions } from "./indexer.js";

const run = promisify(execFile);

async function checkWorktree(root: string, expected: string, signal?: AbortSignal) {
  // The normal VCS snapshot tolerates failed commands. A revision guard must fail closed.
  const { stdout } = await run("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch",
    "--untracked-files=normal", "--ignore-submodules=none"], {
    cwd: root, signal, timeout: 30_000, windowsHide: true,
  }).catch(() => {
    signal?.throwIfAborted();
    throw new ProjectContextError("INDEX_GIT_UNAVAILABLE", "Could not check Git HEAD and working tree status.");
  });
  const lines = stdout.split(/\r?\n/);
  if (!lines.includes("# branch.oid " + expected)) {
    throw new ProjectContextError("INDEX_REVISION_MISMATCH", "Git HEAD differs from expectedRevision.");
  }
  if (lines.some(line => line && !line.startsWith("# "))) {
    throw new ProjectContextError("INDEX_WORKTREE_DIRTY", "Revision checks require a clean Git working tree.");
  }
}

/** Observations around a worktree scan, never an attestation of immutable Git blobs. */
export async function indexWithRevisionCheck(
  app: ProjectContextApp, projectId: string, expectedRevision: string | undefined, options: IndexOptions,
) {
  if (expectedRevision === undefined) return app.index(projectId, options);
  const expected = expectedRevision.toLowerCase();
  const root = app.projects.get(projectId).rootPath;
  await checkWorktree(root, expected, options.signal);
  const report = await app.index(projectId, { ...options, verifyContent: true });
  if (report.git.head !== expected || report.git.changes.length || report.git.diffHash ||
      report.errors.length || !report.metrics?.contentVerification || report.metrics.deferred) {
    throw new ProjectContextError("INDEX_REVISION_UNVERIFIED", "Index run could not confirm the requested working tree.", { runId: report.runId });
  }
  await checkWorktree(root, expected, options.signal);
  return { ...report, revisionCheck: { scope: "worktree", expectedRevision: expected, gitBlobsVerified: false } };
}
