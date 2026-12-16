import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { GraphCache } from "../../understand-anything-plugin/packages/mcp/lib/graph-cache.mjs";

const mcpRoot = resolve("understand-anything-plugin/packages/mcp");
const require = createRequire(join(mcpRoot, "package.json"));
const { Client } = await import(pathToFileURL(require.resolve("@modelcontextprotocol/sdk/client/index.js")).href);
const { StdioClientTransport } = await import(pathToFileURL(require.resolve("@modelcontextprotocol/sdk/client/stdio.js")).href);
const roots = [];
const clients = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(legacy = false) {
  const base = resolve(".private/mcp-retrieval-tests");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "repo-"));
  roots.push(root);
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["init", "-q"]);
  writeFileSync(join(root, ".gitignore"), ".ua/\n.understand-anything/\n");
  writeFileSync(join(root, "auth.ts"), "export function loginUser() {\n  return 'fresh-session';\n}\n");
  git(["add", "."]);
  git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "source"]);
  const directory = join(root, legacy ? ".understand-anything" : ".ua");
  mkdirSync(directory);
  const graphPath = join(directory, "knowledge-graph.json");
  const graph = { version: "1.0.0", project: { name: "CacheProject", languages: ["TypeScript"], frameworks: [], description: "Authentication", analyzedAt: new Date().toISOString(), gitCommitHash: git(["rev-parse", "HEAD"]) },
    nodes: [{ id: "login", type: "function", name: "loginUser", filePath: "auth.ts", lineRange: [1, 3], summary: "Login session management", tags: ["auth"], complexity: "simple" }],
    edges: [], layers: [], tour: [], analysis: { version: 1, runId: "analysis", status: "complete", expectedFiles: ["auth.ts"], completedFiles: ["auth.ts"], failures: [] } };
  writeFileSync(graphPath, JSON.stringify(graph));
  return { root, directory, graphPath, graph, git };
}

describe("MCP graph cache", () => {
  it("keeps domain indexes separate and invalidates only the changed selection", () => {
    const { root, directory, graph } = fixture();
    const domainPath = join(directory, "domain-graph.json");
    const domain = { ...graph, nodes: [{ ...graph.nodes[0], id: "domain:auth", type: "domain", name: "Authentication domain" }] };
    writeFileSync(domainPath, JSON.stringify(domain));
    const cache = new GraphCache();
    const structural = cache.get(root);
    const first = cache.get(root, "domain");
    expect(first).not.toBe(structural);
    expect(first.searchEngine.search("Authentication")[0].nodeId).toBe("domain:auth");
    domain.nodes[0].name = "Updated domain";
    writeFileSync(domainPath, JSON.stringify(domain));
    expect(cache.get(root, "domain")).not.toBe(first);
    expect(cache.get(root)).toBe(structural);
    writeFileSync(join(directory, "publication.json"), "{}");
    expect(() => cache.get(root, "domain")).toThrow(/publication is incomplete/);
    rmSync(join(directory, "publication.json"));
    rmSync(domainPath);
    expect(cache.get(root, "domain")).toBeNull();
    expect(cache.get(root)).toBe(structural);
  });
  it("reuses the parsed graph and index, invalidates independently on size or mtime, and handles deletion", () => {
    const { root, graph, graphPath, directory } = fixture();
    const cache = new GraphCache();
    const first = cache.get(root);
    expect(cache.get(join(root, "."))).toBe(first);
    expect(cache.get(root).searchEngine).toBe(first.searchEngine);
    const initial = statSync(graphPath);
    utimesSync(graphPath, initial.atime, new Date(initial.mtimeMs + 5000));
    const touched = cache.get(root);
    expect(touched).not.toBe(first);
    const touchedStat = statSync(graphPath);
    graph.nodes[0].name = "UpdatedLoginController";
    writeFileSync(graphPath, JSON.stringify(graph));
    utimesSync(graphPath, touchedStat.atime, touchedStat.mtime);
    const updated = cache.get(root);
    expect(updated).not.toBe(touched);
    expect(updated.searchEngine.search("UpdatedLoginController")[0].nodeId).toBe("login");
    expect(readdirSync(directory)).toEqual(["knowledge-graph.json"]);
    rmSync(graphPath);
    expect(cache.get(root)).toBeNull();
    writeFileSync(graphPath, JSON.stringify(graph));
    expect(cache.get(root)).not.toBe(updated);
  });

  it("canonicalizes project aliases and supports the legacy directory", () => {
    const { root } = fixture(true);
    const alias = `${root}-alias`;
    symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
    roots.unshift(alias);
    const cache = new GraphCache();
    expect(cache.get(alias)).toBe(cache.get(root));
    expect(cache.get(root).graphPath).toContain(".understand-anything");
  });

  it("reloads an equal-size replacement with preserved mtime and evicts the least recently used project", () => {
    const first = fixture();
    const second = fixture();
    const third = fixture();
    const cache = new GraphCache(2);
    const original = cache.get(first.root);
    const secondIndex = cache.get(second.root);
    expect(cache.get(first.root)).toBe(original);
    cache.get(third.root);
    expect(cache.get(first.root)).toBe(original);
    expect(cache.get(second.root)).not.toBe(secondIndex);
    const before = cache.get(first.root);
    const previousStat = statSync(first.graphPath);
    first.graph.nodes[0].name = "startUser";
    const replacement = `${first.graphPath}.pending`;
    writeFileSync(replacement, JSON.stringify(first.graph));
    expect(statSync(replacement).size).toBe(previousStat.size);
    utimesSync(replacement, previousStat.atime, previousStat.mtime);
    renameSync(replacement, first.graphPath);
    const changed = cache.get(first.root);
    expect(changed).not.toBe(before);
    expect(changed.nodes.get("login").name).toBe("startUser");
  });

  it("preserves schema validation and publication barriers on cache hits", () => {
    const { root, directory, graphPath } = fixture();
    const cache = new GraphCache();
    cache.get(root);
    writeFileSync(join(directory, "publication.json"), "{}");
    expect(() => cache.get(root)).toThrow(/publication is incomplete/);
    rmSync(join(directory, "publication.json"));
    writeFileSync(graphPath, "{invalid");
    expect(() => cache.get(root)).toThrow(SyntaxError);
    writeFileSync(graphPath, JSON.stringify({ nodes: [] }));
    expect(() => cache.get(root)).toThrow();
  });
});

describe("understand_search over stdio", () => {
  it("routes all graph consumers to a standalone domain graph and reports missing selections", async () => {
    const { root, directory, graph, graphPath } = fixture(true);
    graph.nodes = [
      { ...graph.nodes[0], id: "domain:auth", type: "domain", name: "Authentication domain", domainMeta: { businessRules: ["过期会话立即撤销"] } },
      { ...graph.nodes[0], id: "flow:login", type: "flow", name: "Login flow" },
    ];
    graph.edges = [{ source: "domain:auth", target: "flow:login", type: "contains_flow", direction: "forward", weight: 1 }];
    writeFileSync(join(directory, "domain-graph.json"), JSON.stringify(graph));
    rmSync(graphPath);
    writeFileSync(join(root, "auth.ts"), "export const changed = true;\n");
    const client = new Client({ name: "domain-test", version: "1.0.0" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [join(mcpRoot, "bin/understand-anything-mcp.mjs")], stderr: "pipe" }));
    for (const [name, args, expected] of [
      ["understand_status", {}, "domain-graph.json"],
      ["understand_search", { query: "过期会话" }, "Authentication domain"],
      ["understand_explain", { path: "domain:auth" }, "Internal Components"],
      ["understand_diff", {}, "Login flow"],
      ["understand_onboard", {}, "Component Map"],
    ]) {
      const result = await client.callTool({ name, arguments: { projectPath: root, graph: "domain", ...args } });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.content[0].text).toContain(expected);
      if (name !== "understand_status") expect(result.content[0].text).toContain("Re-run /understand-domain");
    }
    const missing = await client.callTool({ name: "understand_search", arguments: { projectPath: root, query: "login" } });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("knowledge-graph.json");
  }, 30000);

  it("serves fresh snippets, excludes changed files, reloads graph metadata, and bounds context", async () => {
    const { root, graphPath, git } = fixture();
    const client = new Client({ name: "retrieval-test", version: "1.0.0" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [join(mcpRoot, "bin/understand-anything-mcp.mjs")], stderr: "pipe" }));
    const call = async (extra = {}) => {
      const result = await client.callTool({ name: "understand_search", arguments: { projectPath: root, query: "loginUser", ...extra } });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return result.content.map((item) => item.text ?? "").join("\n");
    };
    const fresh = await call({ limit: 1, maxTokens: 500 });
    expect(fresh).toContain("return 'fresh-session'");
    expect(fresh).toContain("auth.ts:1-3");
    writeFileSync(join(root, "auth.ts"), "// moved\nexport function loginUser() { return 'dirty-session'; }\n");
    const dirty = await call();
    expect(dirty).toContain("Graph freshness: dirty");
    expect(dirty).toContain("Source omitted: file excluded by freshness check");
    expect(dirty).not.toContain("fresh-session");
    expect(dirty).not.toContain("dirty-session");
    git(["add", "."]);
    git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "change"]);
    expect(await call()).toContain("Graph freshness: stale");
    const graph = JSON.parse(readFileSync(graphPath, "utf8"));
    graph.project.name = "ReloadedProject";
    graph.project.gitCommitHash = "missing-commit";
    writeFileSync(graphPath, JSON.stringify(graph));
    const unknown = await call();
    expect(unknown).toContain("ReloadedProject");
    expect(unknown).toContain("Graph freshness: unknown");
    expect(unknown).not.toContain("dirty-session");
    rmSync(graphPath);
    const missing = await client.callTool({ name: "understand_search", arguments: { projectPath: root, query: "loginUser" } });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("Run /understand first");
  }, 30000);
});
