import type { CallEvent } from "./store.js";

function observations() {
  return {
    incomplete: false, contexts: 0, repeats: 0, tokens: 0, missingTokens: false,
    first: new Set<string>(), files: new Set<string>(), memories: new Set<string>(), queries: new Set<string>(),
  };
}

type Sample = {
  at: number; changed: number; firstHits: number; laterHits: number; misses: number;
  contexts: number; repeats: number; tokens: number; memories: number;
  firstRank: number | null; tokensPerHit: number | null;
};

// Consume the selected window in call order. A completion closes one task cycle.
// Changed files are declared by the caller and do not establish actual reads.
export function taskFeedback(events: readonly CallEvent[]) {
  const pending = new Map<string, ReturnType<typeof observations>>();
  const closed = new Set<string>();
  let recall5 = 0, recall10 = 0, reciprocalRanks = 0, missingTokens = false;
  const result = {
    tasks: 0, excluded: 0, changed: 0, firstHits: 0, laterHits: 0, misses: 0,
    exclusions: { missingCompletion: 0, emptyChanges: 0, missingContext: 0, incompleteRetrieval: 0 },
    unlinkedCompletions: 0,
    contexts: 0, repeats: 0, tokens: 0, memories: 0, zeroHitTasks: 0, samples: [] as Sample[],
  };
  for (const event of events) {
    const { taskHash, feedback } = event.trace ?? {};
    if (event.failed) continue;
    if (!taskHash) {
      // No stable ID for deduplication. Report raw calls separately.
      if (event.tool === 'task_complete') result.unlinkedCompletions++;
      continue;
    }
    if (event.tool === "task_reopen" || event.tool === "task_cancel") {
      pending.delete(taskHash);
      if (event.tool === "task_reopen") closed.delete(taskHash);
      else closed.add(taskHash);
      continue;
    }
    if (closed.has(taskHash)) continue;
    if (event.tool === "project_context") {
      const state = pending.get(taskHash) ?? observations();
      pending.set(taskHash, state);
      // Missing context data must never be counted as an empty file ranking.
      if (!feedback) state.incomplete = true;
      if (!feedback || state.incomplete) continue;
      if (!state.contexts) state.first = new Set(feedback.files);
      for (const file of feedback.files) state.files.add(file);
      for (const memory of feedback.memories) state.memories.add(memory);
      if (event.fingerprint !== null) {
        if (state.queries.has(event.fingerprint)) state.repeats++;
        state.queries.add(event.fingerprint);
      }
      state.contexts++;
      if (event.tokens == null) state.missingTokens = true;
      state.tokens += event.tokens ?? 0;
      continue;
    }
    if (["project_find_files", "project_search", "project_search_enhanced"].includes(event.tool)) {
      const state = pending.get(taskHash);
      if (!state || state.incomplete) continue;
      if (!feedback) state.incomplete = true;
      else for (const file of feedback.files) state.files.add(file);
      continue;
    }
    if (event.tool !== "task_complete") continue;
    const state = pending.get(taskHash);
    pending.delete(taskHash);
    closed.add(taskHash);
    if (!state || state.incomplete || !feedback?.files.length) {
      result.excluded++;
      const reason = !feedback ? 'missingCompletion' : !feedback.files.length ? 'emptyChanges'
        : !state ? 'missingContext' : 'incompleteRetrieval';
      result.exclusions[reason]++;
      continue;
    }
    const changed = new Set(feedback.files);
    let firstHits = 0, top5 = 0, top10 = 0, rank = 0, firstRank: number | null = null;
    for (const file of state.first) {
      rank++;
      if (!changed.has(file)) continue;
      firstRank ??= rank;
      firstHits++;
      if (rank <= 5) top5++;
      if (rank <= 10) top10++;
    }
    // Macro-average ranking metrics so a large change does not dominate other tasks.
    recall5 += top5 / changed.size;
    recall10 += top10 / changed.size;
    if (firstRank) reciprocalRanks += 1 / firstRank;
    const hits = [...changed].filter(file => state.files.has(file)).length;
    const laterHits = hits - firstHits;
    if (!hits) result.zeroHitTasks++;
    missingTokens ||= state.missingTokens;
    const sample = {
      firstRank, tokensPerHit: hits && !state.missingTokens ? state.tokens / hits : null,
      at: event.at, changed: changed.size, firstHits, laterHits, misses: changed.size - firstHits - laterHits,
      contexts: state.contexts, repeats: state.repeats, tokens: state.tokens, memories: state.memories.size,
    };
    result.tasks++;
    result.changed += sample.changed;
    result.firstHits += firstHits;
    result.laterHits += laterHits;
    result.misses += sample.misses;
    result.contexts += sample.contexts;
    result.repeats += sample.repeats;
    result.tokens += sample.tokens;
    result.memories += sample.memories;
    result.samples.unshift(sample);
    if (result.samples.length > 20) result.samples.pop();
  }
  const hits = result.firstHits + result.laterHits;
  return {
    ...result,
    firstCoverage: result.changed ? result.firstHits / result.changed : null,
    cumulativeCoverage: result.changed ? hits / result.changed : null,
    recallAt5: result.tasks ? recall5 / result.tasks : null,
    recallAt10: result.tasks ? recall10 / result.tasks : null,
    mrr: result.tasks ? reciprocalRanks / result.tasks : null,
    tokensPerHit: hits && !missingTokens ? result.tokens / hits : null,
  };
}
