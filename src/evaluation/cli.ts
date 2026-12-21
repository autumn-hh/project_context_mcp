#!/usr/bin/env node
import { runEvaluation } from "./evaluator.js";
import { replayProject } from "./task-replay.js";
import { historicalReplay } from "./historical-replay.js";

const benchmarkOnly = process.argv.includes("--benchmark");
const replay = process.argv.find(arg => arg === "--replay" || arg.startsWith("--replay="));
const limit = process.argv.find(arg => arg.startsWith("--limit="));
const iterationsArgument = process.argv.find((argument) => argument.startsWith("--iterations="));
const iterations = iterationsArgument ? Number(iterationsArgument.split("=", 2)[1]) : 30;

const historical = process.argv.find(arg => arg === '--historical' || arg.startsWith('--historical='));
if (historical) {
  try {
    const id = historical.slice('--historical='.length);
    if (!id || replay || benchmarkOnly || iterationsArgument) throw new Error('Usage: npm run eval -- --historical=<projectId> [--limit=50]');
    const report = await historicalReplay(id, limit ? Number(limit.slice(8)) : undefined);
    console.log(JSON.stringify(report, null, 2));
    if (!report.cases || Object.values(report.arms).some(a => a.overBudget)) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (replay) {
  try {
    const id = replay.slice("--replay=".length);
    if (!id || benchmarkOnly || iterationsArgument) throw new Error("Usage: npm run eval -- --replay=<projectId> [--limit=50]");
    console.log(JSON.stringify(await replayProject(id, limit ? Number(limit.slice(8)) : undefined), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10_000) {
  console.error("--iterations must be an integer between 1 and 10000.");
  process.exitCode = 2;
} else {
  runEvaluation(iterations).then((report) => {
    console.log(JSON.stringify(benchmarkOnly ? report.performance : report, null, 2));
    if (!benchmarkOnly && !report.passed) process.exitCode = 1;
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
