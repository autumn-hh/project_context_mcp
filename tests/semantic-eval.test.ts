import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ProjectContextApp } from "../src/core/app.js";
import { configureEmbeddings, rebuildEmbeddings, searchWithEmbeddings } from "../src/search/embeddings.js";
import type { SearchHit } from "../src/search/search-service.js";

// Controlled bilingual features isolate retrieval and fusion from model quality.
const provider = `
export async function embed(texts) {
  const features = [/付完钱|paymentCaptured/, /缺货|reserveStock/, /退回货款|issueRefund/, /天文/];
  return texts.map(text => {
    const vector = features.map(pattern => Number(pattern.test(text)));
    return [...vector, Number(!vector.some(Boolean))];
  });
}
`;

const queries = [
  ["客户付完钱以后订单没有变化", "events.ts"],
  ["缺货时不能下单", "warehouse.ts"],
  ["如何退回货款", "billing.ts"],
  ["reserveStock", "warehouse.ts"],
] as const;

function metrics(results: SearchHit[][]) {
  const ranks = queries.map(([, source], i) => results[i]!.findIndex(hit => hit.source === source) + 1);
  return {
    recallAt5: ranks.filter(rank => rank > 0 && rank <= 5).length / queries.length,
    mrr: ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / queries.length,
  };
}

it("compares lexical and hybrid code retrieval with a deterministic offline provider", async () => {
  const root = await mkdtemp(join(tmpdir(), "semantic-eval-"));
  const project = join(root, "project");
  const modulePath = join(root, "provider.mjs");
  let app: ProjectContextApp | undefined;
  try {
    vi.stubEnv("PROJECT_CONTEXT_HOME", join(root, "storage"));
    vi.stubEnv("PROJECT_CONTEXT_ALLOWED_ROOTS", root);
    vi.stubEnv("PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS", root);
    await mkdir(project);
    await writeFile(modulePath, provider);
    const sources = {
      "events.ts": "export function paymentCaptured() { return 'settled'; }",
      "warehouse.ts": "export function reserveStock(quantity: number) { return quantity > 0; }",
      "billing.ts": "export function issueRefund(amount: number) { return -amount; }",
      "catalog.ts": "export const listProducts = () => [];",
      "checkout.ts": "export const checkout = () => 'pending';",
      "delivery.ts": "export const shipOrder = () => 'sent';",
    };
    for (const [file, code] of Object.entries(sources)) await writeFile(join(project, file), code);
    app = await ProjectContextApp.create();
    const { id } = await app.openProject(project);
    expect((await app.index(id)).errors).toEqual([]);
    const baseline: SearchHit[][] = [];
    for (const [query] of queries) baseline.push(app.search(id, query));
    expect(baseline.at(-1)?.[0]?.source).toBe("warehouse.ts");
    await configureEmbeddings(app, id, {
      enabled: true, exposure: "local", allowRemote: false, includeCode: true,
      modulePath, model: "fixture-v1", dimensions: 5,
    });
    expect((await rebuildEmbeddings(app, id)).code?.indexed).toBe(Object.keys(sources).length);
    const hybrid: SearchHit[][] = [];
    for (const [query, source] of queries) {
      const result = await searchWithEmbeddings(app, id, query);
      expect(result.mode).toBe("hybrid");
      expect(result.hits[0]?.source, query).toBe(source);
      hybrid.push(result.hits);
    }
    const negative = "天文望远镜";
    expect(app.search(id, negative)).toEqual([]);
    expect((await searchWithEmbeddings(app, id, negative)).hits).toEqual([]);
    const comparison = { lexical: metrics(baseline), hybrid: metrics(hybrid) };
    console.info("Offline code retrieval fixture", JSON.stringify(comparison));
    expect(comparison.lexical).toEqual({ recallAt5: 0.25, mrr: 0.25 });
    expect(comparison.hybrid).toEqual({ recallAt5: 1, mrr: 1 });
  } finally {
    app?.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
