import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ProjectContextApp } from "../src/core/app.js";
import { indexWithRevisionCheck } from "../src/indexing/revision-check.js";

it("checks the requested Git worktree and distinguishes uncommitted candidates", async () => {
  const temp = await mkdtemp(join(tmpdir(), "pc-revision-"));
  const cwd = join(temp, "repository");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  vi.stubEnv("PROJECT_CONTEXT_HOME", join(temp, "home"));
  vi.stubEnv("PROJECT_CONTEXT_ALLOWED_ROOTS", temp);
  let app: ProjectContextApp | undefined;
  try {
    await mkdir(cwd);
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    const path = join(cwd, "README.md");
    await writeFile(path, "# Example\n");
    await writeFile(join(cwd, ".gitignore"), "/.project-context/\n");
    git("add", "README.md", ".gitignore");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "base");
    const revision = git("rev-parse", "HEAD");
    app = await ProjectContextApp.create();
    const { id } = await app.openProject(cwd);
    await expect(indexWithRevisionCheck(app, id, "0".repeat(40), {})).rejects.toMatchObject({ code: "INDEX_REVISION_MISMATCH" });
    await expect(indexWithRevisionCheck(app, id, revision, {})).resolves.toMatchObject({
      revisionCheck: { scope: "worktree", expectedRevision: revision, gitBlobsVerified: false },
      metrics: { contentVerification: true },
    });
    await writeFile(path, "# Example\nDecision: the project must remain local.\n");
    await expect(indexWithRevisionCheck(app, id, revision, {})).rejects.toMatchObject({ code: "INDEX_WORKTREE_DIRTY" });
    const report = await indexWithRevisionCheck(app, id, undefined, {});
    expect(report).not.toHaveProperty("revisionCheck");
    expect(report.generatedCandidates[0]).toMatchObject({
      sourceRef: revision + ":README.md",
      evidence: { origin: "worktreeDiff", baseRevision: revision, diffHash: report.git.diffHash },
    });
  } finally {
    app?.close();
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  }
}, 20_000);
