import { expect, it, vi } from "vitest";
import { deliveryModules } from "../src/evaluation/delivery-fixtures.js";
import { runEvaluation } from "../src/evaluation/evaluator.js";

// Exercise the existing scoring pipeline against the regular distractors as well.
vi.mock("../src/evaluation/retrieval-fixtures.js", async importOriginal => {
  const original = await importOriginal<typeof import("../src/evaluation/retrieval-fixtures.js")>();
  const { deliveryModules } = await import("../src/evaluation/delivery-fixtures.js");
  return { ...original, modules: [...new Set([...original.modules, ...deliveryModules])] };
});

it("retrieves delivery modules for incident reports, mixed and English requests", async () => {
  const { files } = await runEvaluation(1);
  for (const row of deliveryModules) {
    const [path, , , ...queries] = row;
    for (const query of queries) {
      const result = files.results.find(item => item.query === query);
      expect(result, query).toMatchObject({ split: "holdout", expected: "src/" + path + ".ts" });
      expect(result?.top.slice(0, 5), query).toContain(result?.expected);
    }
  }
});
