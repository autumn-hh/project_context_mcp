import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { createMcpServer } from "../src/mcp/server.js";

it.each([false,true])("limits registration in compact tool profiles (daily=%s)", async daily => {
  expect(() => createMcpServer({ legacyTools: true, development: true })).toThrow(/legacy-tools/);
  expect(() => createMcpServer({ daily: true, development: true })).toThrow(/daily-tools/);
  const server = createMcpServer({ development: !daily, daily });
  const client = new Client({ name: "development", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(remote), client.connect(local)]);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names).toHaveLength(daily ? 16 : 23);
    expect(names.includes('project_index')).toBe(!daily);
    expect(names).toEqual(expect.arrayContaining(["project_context", "project_find_files", "task_checkpoint", "memory_candidates"]));
    expect(client.getInstructions()).toContain("project_find_files");
    expect(names).not.toContain("project_delete");
    const result = await client.callTool({ name: daily ? 'project_index' : 'sync_status', arguments: { projectId: "unused" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/not found|unknown tool/i);
  } finally { await Promise.all([client.close(), server.close()]); }
});

// Read only the tool column. Migration targets and examples can repeat names.
function names(section: string) {
  return section.split("\n").filter(line => line.startsWith("| `"))
    .flatMap(line => Array.from(line.split("|")[1]!.matchAll(/`([a-z_]+)`/g), match => match[1]!));
}

it.each([false, true])("lists every local MCP tool exactly once in the guide (legacyTools=%s)", async legacyTools => {
  const guide = await readFile("docs/mcp-tool-guide.md", "utf8");
  const sections = guide.split(/^## /m);
  const documented = names(sections.find(s => s.startsWith("本地默认工具"))!);
  if (legacyTools) documented.push(...names(sections.find(s => s.startsWith("兼容工具"))!));

  const server = createMcpServer({ legacyTools });
  const client = new Client({ name: "tool-guide", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(remote), client.connect(local)]);
    const { tools } = await client.listTools();
    expect(documented.sort()).toEqual(tools.map(tool => tool.name).sort());
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
