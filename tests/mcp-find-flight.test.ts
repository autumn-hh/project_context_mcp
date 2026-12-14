import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { ProjectContextApp } from "../src/core/app.js";
import * as embeddings from "../src/search/embeddings.js";

let client: Client;
const watch = { rootPath: "project", startedAt: "start", lastIndexAt: "initial" };
const ensureProjectReady = vi.fn(async () => ({ ...watch }));
const findFiles = vi.fn(() => ({ files: [] }));
const find = (limit = 15) => client.callTool({ name: "project_find_files", arguments: { projectId: "id", query: "query", limit } });

beforeEach(async () => {
  vi.stubEnv("PROJECT_CONTEXT_MONITOR", "0");
  vi.spyOn(ProjectContextApp, "create").mockResolvedValue({
    ensureProjectReady, findFiles, index: () => ({}), close() {},
  } as unknown as ProjectContextApp);
  client = new Client({ name: "flight-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(a);
  await client.connect(b);
});

afterEach(async () => {
  await client.close();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([true, false])("checks readiness and shares only in-flight work (failure=%s)", async (failure) => {
  const gate = Promise.withResolvers<[]>();
  const semantic = vi.spyOn(embeddings, "semanticCodeHits").mockReturnValueOnce(gate.promise).mockResolvedValue([]);
  const responses = Promise.all([find(), find()]);
  await vi.waitFor(() => expect(ensureProjectReady).toHaveBeenCalledTimes(2));
  expect(semantic).toHaveBeenCalledTimes(1);
  if (failure) gate.reject(new Error("lookup failed"));
  else gate.resolve([]);
  for (const result of await responses) expect(Boolean(result.isError)).toBe(failure);
  await find();
  await find();
  expect(findFiles).toHaveBeenCalledTimes(failure ? 2 : 3);
});

it("does not reuse across limits, changed watch status or writes", async () => {
  const gate = Promise.withResolvers<[]>();
  const semantic = vi.spyOn(embeddings, "semanticCodeHits").mockReturnValueOnce(gate.promise).mockResolvedValue([]);
  const first = find();
  await vi.waitFor(() => expect(semantic).toHaveBeenCalledOnce());
  await find(5);
  ensureProjectReady.mockResolvedValueOnce({ ...watch, lastIndexAt: "changed" });
  await find();
  const write = await client.callTool({ name: "project_index", arguments: { projectId: "id" } });
  expect(write.isError).toBeFalsy();
  await find();
  gate.resolve([]);
  await first;
  expect(findFiles).toHaveBeenCalledTimes(4);
});
