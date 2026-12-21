import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveFallback } from "../src/indexing/live-fallback.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "live-fallback-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("prioritizes explicit paths, returns line numbers and picks up edits without an index", async () => {
  await mkdir(join(root, "src"));
  const path = "src/handler.ts";
  await writeFile(join(root, "other.ts"), "// src/handler.ts");
  await writeFile(join(root, path), "// head\r\nexport const checkout = 1;");
  expect((await liveFallback(root, path, 1))[0]?.path).toBe(path);
  await writeFile(join(root, path), "// head\r\nexport const checkout = 2;");
  expect(await liveFallback(root, "checkout", 3)).toEqual([{ path, line: 2, excerpt: "export const checkout = 2;" }]);
});

it("skips ignored paths, secrets, generated files, binaries, directory links and oversized content", async () => {
  await mkdir(join(root, "private"));
  await writeFile(join(root, ".gitignore"), "private/\n");
  await writeFile(join(root, ".project-context-ignore"), "skip.ts\n");
  await symlink(join(root, "private"), join(root, "mirror"), "junction");
  for (const path of ["private/a.ts", "skip.ts", ".env", "id_rsa", "file.png"]) await writeFile(join(root, path), "needle");
  await writeFile(join(root, "deps.d"), "needle.o: file.c");
  await writeFile(join(root, "binary"), "needle\0");
  await writeFile(join(root, "huge.ts"), "needle".repeat(170_000));
  await writeFile(join(root, "safe.ts"), "access_token=needle12345678901234567890\n// needle");
  expect(await liveFallback(root, "needle", 10)).toEqual([{ path: "safe.ts", line: 2, excerpt: "// needle" }]);
});
