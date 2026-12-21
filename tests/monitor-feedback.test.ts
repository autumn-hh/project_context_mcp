import { expect, it } from "vitest";
import { taskFeedback } from "../src/monitor/feedback.js";
import type { CallEvent } from "../src/monitor/store.js";

function call(taskHash: string, tool: string, files?: string[], memories: string[] = []): CallEvent {
  return {
    at: 1, tool, projectId: "project", failed: false, ms: 1, tokens: 100,
    fingerprint: "query", compact: true, truncated: false, returned: 1,
    trace: { taskHash, ...(files && {feedback: {files, memories}}) },
  };
}

it("counts each declared file once per task, isolates interleaved tasks and exposes counts only", () => {
  const feedback = taskFeedback([
    call("privateTask", "project_context", ["firstFile", "firstFile"], ["memoryOne"]),
    call("otherTask", "project_context", ["otherFile"], ["memoryOne"]),
    call("privateTask", "project_search", ["laterFile"]),
    call("privateTask", "project_context", ["firstFile"], ["memoryOne", "memoryTwo"]),
    {...call("privateTask", "project_context", []), fingerprint: null, tokens: null},
    {...call("privateTask", "project_context", []), fingerprint: null, tokens: 75},
    call("privateTask", "task_complete", ["firstFile", "firstFile", "laterFile", "otherFile"]),
    {...call("otherTask", "task_complete", ["otherFile"]), at: 2},
  ]);
  expect(feedback).toEqual({
    tasks: 2, excluded: 0, contexts: 5, repeats: 1, tokens: 375, memories: 3,
    exclusions: { missingCompletion: 0, emptyChanges: 0, missingContext: 0, incompleteRetrieval: 0 }, unlinkedCompletions: 0,
    changed: 4, firstHits: 2, laterHits: 1, misses: 1,
    firstCoverage: .5, cumulativeCoverage: .75, recallAt5: 2/3, recallAt10: 2/3, mrr: 1, tokensPerHit: null, zeroHitTasks: 0,
    samples: [
      {at: 2, contexts: 1, repeats: 0, tokens: 100, memories: 1, changed: 1, firstHits: 1, laterHits: 0, misses: 0, firstRank: 1, tokensPerHit: 100},
      {at: 1, contexts: 4, repeats: 1, tokens: 275, memories: 2, changed: 3, firstHits: 1, laterHits: 1, misses: 1, firstRank: 1, tokensPerHit: null},
    ],
  });
});

it("averages first ranking metrics across tasks and counts later hits only in cumulative cost", () => {
  const ranking = ["a","a","b","c","d","e","f","g","h","i","j","k"];
  const feedback = taskFeedback([
    call("one", "project_context", ranking), call("one", "project_find_files", ["later"]),
    call("one", "task_complete", ["later","k","j","f","e"]),
    call("two", "project_context", []), call("two", "task_complete", ["a"]),
  ]);
  expect(feedback).toMatchObject({firstCoverage: 4/6, cumulativeCoverage: 5/6, recallAt5: .1, recallAt10: .3,
    mrr: .1, zeroHitTasks: 1, tokensPerHit: 40, samples: [{firstRank:null,tokensPerHit:null},{firstRank:5,tokensPerHit:20}]});
});

it("excludes incomplete histories and empty change lists but scores a sampled empty ranking", () => {
  expect(taskFeedback([
    call("a", "task_complete", ["x"]), call("a", "task_complete", ["x"]),
    call("b", "project_context", ["x"]), call("b", "project_context"), call("b", "task_complete", ["x"]),
    call("c", "project_context", ["x"]), call("c", "task_complete"),
    call("d", "project_context", ["x"]), call("d", "task_complete", []),
    call("e", "project_context", []), call("e", "task_complete", ["x"]),
    call("f", "project_context", ["x"]), call("", "task_complete", ["x"]),
  ])).toMatchObject({tasks: 1, excluded: 4, changed: 1, misses: 1, contexts: 1, unlinkedCompletions: 1,
    exclusions: { missingCompletion: 1, emptyChanges: 1, missingContext: 1, incompleteRetrieval: 1 }});
});

it("ignores failed calls and duplicate completions, and resets after cancellation or reopening", () => {
  const completed = call("a", "task_complete", ["x"]);
  expect(taskFeedback([
    call("a", "project_context", ["x"]), call("a", "task_cancel"), call("a", "task_reopen"),
    {...call("a", "project_context"), failed: true}, call("a", "project_context", ["y"]),
    {...completed, failed: true}, call("a", "project_context", ["x"]), completed, completed,
    call("a", "task_reopen"), call("a", "project_context", ["y"]), completed,
  ])).toMatchObject({tasks: 2, excluded: 0, changed: 2, firstHits: 0, laterHits: 1, misses: 1, repeats: 1});
});

it("caps only the newest-first sample list", () => {
  const feedback = taskFeedback(Array.from({length: 25}, (_, i) => [
    call(String(i), "project_context", ["x"]), {...call(String(i), "task_complete", ["x"]), at: i},
  ]).flat());
  expect(feedback.tasks).toBe(25);
  expect(feedback.samples.map(sample => sample.at)).toEqual(Array.from({length: 20}, (_, i) => 24 - i));
});
