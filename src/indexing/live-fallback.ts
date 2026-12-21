import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { analyzeQuery } from "../search/query-analyzer.js";
import { safeReportPath } from "./content-protection.js";
import { isCandidateTextFile, isGeneratedTextArtifact, isSensitivePath, projectIgnoreMatcher, redactLikelySecretLines } from "./file-policy.js";

type LiveHit = { path: string; line: number; excerpt: string };

// A best-effort snapshot, never used as a replacement for the stored index.
export async function liveFallback(root: string, query: string, limit: number): Promise<LiveHit[]> {
  const start = performance.now();
  const { terms, expandedTerms } = analyzeQuery(query);
  const words = [...new Set([...terms, ...expandedTerms].map(word => word.toLowerCase().replaceAll("\\", "/")))];
  if (!words.length || limit < 1) return [];
  const base = await realpath(root);
  const ignore = projectIgnoreMatcher(base);
  const dirs = [""];
  const files: { path: string; score: number }[] = [];
  let visited = 0;
  for (const dir of dirs) {
    if (performance.now() - start >= 180 || visited >= 2048) break;
    try {
      const absolute = join(base, dir);
      if (relative(absolute, await realpath(absolute))) continue;
      for await (const entry of await opendir(absolute)) {
        if (++visited > 2048 || performance.now() - start >= 180) break;
        const path = dir + entry.name;
        if (/[\\:\uFFFD]/u.test(path) || isSensitivePath(path) || safeReportPath(path) !== path) continue;
        if (entry.isDirectory()) {
          if (entry.name.toLowerCase() !== ".ssh" && !ignore.ignores(path + "/")) dirs.push(path + "/");
        } else if (entry.isFile() && isCandidateTextFile(path) && !ignore.ignores(path)) {
          const lower = path.toLowerCase();
          const score = words.reduce((n, w) => n + (lower === w ? 100 : lower.endsWith("/" + w) ? 50 : lower.includes(w) ? 2 : 0), 0);
          files.push({ path, score });
        }
      }
    } catch { /* A directory may be removed while scanning. */ }
  }

  let remaining = 4_000_000;
  const hits: (LiveHit & { score: number })[] = [];
  for (const { path, score } of files.sort((a, b) => b.score - a.score).slice(0, 96)) {
    if (performance.now() - start >= 700 || remaining <= 0) break;
    const target = join(base, path);
    try {
      if (relative(target, await realpath(target))) continue;
      const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await file.stat();
        if (!before.isFile() || before.size > Math.min(remaining, 1_000_000)) continue;
        remaining -= before.size;
        const bytes = Buffer.allocUnsafe(before.size);
        if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length || bytes.includes(0)) continue;
        const after = await lstat(target);
        if (!after.isFile() || before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size
            || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) continue;
        const raw = bytes.toString("utf8");
        if (isGeneratedTextArtifact(path, raw)) continue;
        const { content } = redactLikelySecretLines(raw);
        if (!content.trim()) continue;
        const lower = content.toLowerCase();
        const match = words.findIndex(word => lower.includes(word));
        if (match < 0 && !score) continue;
        const lines = content.split(/\r?\n/);
        const index = match < 0 ? lines.findIndex(line => line.trim()) : lines.findIndex(line => line.toLowerCase().includes(words[match]!));
        if (index < 0) continue;
        const line = lines[index]!;
        const offset = match < 0 ? 0 : Math.max(0, line.toLowerCase().indexOf(words[match]!) - 100);
        hits.push({ path, line: index + 1, excerpt: line.slice(offset, offset + 360), score: score + (match < 0 ? 0 : 4 / (1 + match)) });
      } finally { await file.close(); }
    } catch { /* Skip unstable or inaccessible files. */ }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit).map(({ path, line, excerpt }) => ({ path, line, excerpt }));
}
