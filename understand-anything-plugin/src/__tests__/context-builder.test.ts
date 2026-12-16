import { afterEach, describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildChatContext, buildChatContextWithProvider, estimateTokens, formatContextForPrompt } from "../context-builder.js";
import { buildChatPrompt, buildChatPromptWithProvider } from "../understand-chat.js";
import type { KnowledgeGraph, GraphNode, GraphEdge, Layer } from "@understand-anything/core";

const makeNode = (
  overrides: Partial<GraphNode> & { id: string; name: string },
): GraphNode => ({
  type: "file",
  summary: "",
  tags: [],
  complexity: "simple",
  ...overrides,
});

const sampleNodes: GraphNode[] = [
  makeNode({
    id: "auth-ctrl",
    name: "AuthenticationController",
    type: "class",
    filePath: "src/controllers/auth.ts",
    summary: "Handles user login, logout, and session management",
    tags: ["auth", "controller", "security"],
    complexity: "complex",
    languageNotes: "Uses Express middleware pattern",
  }),
  makeNode({
    id: "db-pool",
    name: "DatabasePool",
    type: "class",
    filePath: "src/db/pool.ts",
    summary: "Manages PostgreSQL connection pooling",
    tags: ["database", "connection"],
    complexity: "moderate",
  }),
  makeNode({
    id: "user-model",
    name: "UserModel",
    type: "class",
    filePath: "src/models/user.ts",
    summary: "ORM model for the users table",
    tags: ["model", "database", "user"],
    complexity: "moderate",
  }),
  makeNode({
    id: "auth-middleware",
    name: "authMiddleware",
    type: "function",
    filePath: "src/middleware/auth.ts",
    summary: "Express middleware that validates JWT tokens for authentication",
    tags: ["auth", "middleware", "security"],
    complexity: "simple",
  }),
  makeNode({
    id: "config",
    name: "config.ts",
    type: "file",
    filePath: "src/config.ts",
    summary: "Application configuration and environment variables",
    tags: ["config", "env"],
    complexity: "simple",
  }),
];

const sampleEdges: GraphEdge[] = [
  {
    source: "auth-ctrl",
    target: "user-model",
    type: "depends_on",
    direction: "forward",
    description: "AuthenticationController uses UserModel for user lookup",
    weight: 0.9,
  },
  {
    source: "auth-ctrl",
    target: "auth-middleware",
    type: "calls",
    direction: "forward",
    description: "Controller registers auth middleware",
    weight: 0.7,
  },
  {
    source: "user-model",
    target: "db-pool",
    type: "depends_on",
    direction: "forward",
    description: "UserModel uses DatabasePool for queries",
    weight: 0.8,
  },
];

const sampleLayers: Layer[] = [
  {
    id: "layer-api",
    name: "API Layer",
    description: "HTTP controllers and middleware",
    nodeIds: ["auth-ctrl", "auth-middleware"],
  },
  {
    id: "layer-data",
    name: "Data Layer",
    description: "Database models and connections",
    nodeIds: ["user-model", "db-pool"],
  },
];

const sampleGraph: KnowledgeGraph = {
  version: "1.0.0",
  project: {
    name: "test-project",
    languages: ["TypeScript"],
    frameworks: ["Express"],
    description: "A test project for unit tests",
    analyzedAt: "2026-03-14T00:00:00Z",
    gitCommitHash: "abc123",
  },
  nodes: sampleNodes,
  edges: sampleEdges,
  layers: sampleLayers,
  tour: [],
};

describe("buildChatContext", () => {
  it("finds relevant nodes for a query", () => {
    const ctx = buildChatContext(sampleGraph, "authentication");
    expect(ctx.relevantNodes.length).toBeGreaterThan(0);
    const nodeNames = ctx.relevantNodes.map((n) => n.name);
    expect(nodeNames).toContain("AuthenticationController");
  });

  it("includes connected nodes via 1-hop expansion", () => {
    // Searching for "authentication" should find auth-ctrl directly.
    // auth-ctrl connects to user-model and auth-middleware via edges,
    // so those should also appear in relevantNodes.
    const ctx = buildChatContext(sampleGraph, "authentication");
    const nodeIds = ctx.relevantNodes.map((n) => n.id);
    // auth-ctrl is a direct match
    expect(nodeIds).toContain("auth-ctrl");
    // user-model and auth-middleware are 1-hop connected
    expect(nodeIds).toContain("user-model");
    expect(nodeIds).toContain("auth-middleware");
  });

  it("includes project metadata", () => {
    const ctx = buildChatContext(sampleGraph, "database");
    expect(ctx.projectName).toBe("test-project");
    expect(ctx.projectDescription).toBe("A test project for unit tests");
    expect(ctx.languages).toEqual(["TypeScript"]);
    expect(ctx.frameworks).toEqual(["Express"]);
  });

  it("includes relevant layers containing matched nodes", () => {
    const ctx = buildChatContext(sampleGraph, "authentication");
    const layerNames = ctx.relevantLayers.map((l) => l.name);
    // auth-ctrl is in API Layer
    expect(layerNames).toContain("API Layer");
  });

  it("includes relevant edges between relevant nodes", () => {
    const ctx = buildChatContext(sampleGraph, "authentication");
    expect(ctx.relevantEdges.length).toBeGreaterThan(0);
    // Should include the edge from auth-ctrl to user-model
    const hasAuthToUser = ctx.relevantEdges.some(
      (e) => e.source === "auth-ctrl" && e.target === "user-model",
    );
    expect(hasAuthToUser).toBe(true);
  });

  it("stores the original query", () => {
    const ctx = buildChatContext(sampleGraph, "database pool");
    expect(ctx.query).toBe("database pool");
  });

  it("respects maxNodes parameter", () => {
    const ctx = buildChatContext(sampleGraph, "auth", 1);
    // With maxNodes=1, only 1 search result (before expansion)
    // Expansion may add connected nodes, but initial search is limited
    expect(ctx.relevantNodes.length).toBeGreaterThanOrEqual(1);
    // Should still be bounded reasonably
    expect(ctx.relevantNodes.length).toBeLessThanOrEqual(sampleNodes.length);
  });

  it("returns empty relevantNodes for a query with no matches", () => {
    const ctx = buildChatContext(sampleGraph, "xyznonexistent");
    expect(ctx.relevantNodes.length).toBe(0);
    expect(ctx.relevantEdges.length).toBe(0);
    expect(ctx.relevantLayers.length).toBe(0);
  });
});

describe("formatContextForPrompt", () => {
  it("produces a string containing node names and summaries", () => {
    const ctx = buildChatContext(sampleGraph, "authentication");
    const formatted = formatContextForPrompt(ctx);
    expect(formatted).toContain("AuthenticationController");
    expect(formatted).toContain("Handles user login, logout, and session management");
  });

  it("includes project header information", () => {
    const ctx = buildChatContext(sampleGraph, "authentication");
    const formatted = formatContextForPrompt(ctx);
    expect(formatted).toContain("test-project");
    expect(formatted).toContain("TypeScript");
    expect(formatted).toContain("Express");
  });

  it("includes edge/relationship descriptions", () => {
    const ctx = buildChatContext(sampleGraph, "authentication");
    const formatted = formatContextForPrompt(ctx);
    // Should reference the relationship between auth-ctrl and user-model
    expect(formatted).toContain("AuthenticationController");
    expect(formatted).toContain("UserModel");
    // Edge type or description should appear
    expect(formatted).toContain("depends_on");
  });

  it("includes layer information when layers are present", () => {
    const ctx = buildChatContext(sampleGraph, "authentication");
    const formatted = formatContextForPrompt(ctx);
    expect(formatted).toContain("API Layer");
  });

  it("includes file paths for nodes that have them", () => {
    const ctx = buildChatContext(sampleGraph, "authentication");
    const formatted = formatContextForPrompt(ctx);
    expect(formatted).toContain("src/controllers/auth.ts");
  });

  it("includes complexity and type information", () => {
    const ctx = buildChatContext(sampleGraph, "authentication");
    const formatted = formatContextForPrompt(ctx);
    expect(formatted).toContain("complex");
    expect(formatted).toContain("class");
  });
});

describe("ranked graph expansion", () => {
  const edge = (source: string, target: string, type: GraphEdge["type"], weight = 1): GraphEdge =>
    ({ source, target, type, weight, direction: "forward" });

  it("penalizes import hubs, prioritizes behavior, and never expands a second hop", () => {
    const unrelated = Array.from({ length: 50 }, (_, i) => makeNode({ id: `other-${i}`, name: `Other${i}` }));
    const graph = { ...sampleGraph,
      nodes: [makeNode({ id: "seed", name: "LoginController" }), makeNode({ id: "hub", name: "types.ts" }),
        makeNode({ id: "call", name: "Session" }), makeNode({ id: "flow", name: "Workflow" }), ...unrelated],
      edges: [edge("seed", "hub", "imports"), edge("seed", "call", "calls"), edge("seed", "flow", "flow_step"),
        ...unrelated.map((node) => edge(node.id, "hub", "imports"))],
    };
    const context = buildChatContext(graph, "LoginController", 1);
    expect(context.relevantNodes.map((node) => node.id)).toEqual(["seed", "call", "flow", "hub"]);
    expect(context.nodeReasons?.call).toBe("neighbor: calls from LoginController");
    const limited = buildChatContext(graph, "LoginController", { maxSeedNodes: 1, maxExpandedNodes: 2 });
    expect(limited.relevantNodes.map((node) => node.id)).toEqual(["seed", "call", "flow"]);
    expect(limited.omittedNeighbors).toBe(1);
    const hub = buildChatContext(graph, "types.ts", 1);
    expect(hub.relevantNodes).toHaveLength(16);
  });

  it("sums evidence from seeds and uses total undirected degree", async () => {
    const graph = { ...sampleGraph,
      nodes: ["s1", "s2", "shared", "single", "low"].map((id) => makeNode({ id, name: id })),
      edges: [edge("s1", "shared", "calls"), edge("shared", "s2", "calls"), edge("s1", "single", "calls"), edge("s1", "low", "imports")],
    };
    const context = await buildChatContextWithProvider(graph, "question", { retrieve: () => ["s1", "s2"] });
    expect(context.relevantNodes.map((node) => node.id)).toEqual(["s1", "s2", "shared", "single", "low"]);
    expect(context.nodeReasons?.shared).toContain("calls to s2");
    expect(buildChatContext(graph, "s1", { maxSeedNodes: 1, maxExpandedNodes: 0 }).relevantNodes).toHaveLength(1);
  });

  it("uses default edge confidence and deterministic tie ordering", async () => {
    const graph = { ...sampleGraph, nodes: ["seed", "z", "a"].map((id) => makeNode({ id, name: id })),
      edges: [edge("seed", "z", "calls"), { ...edge("seed", "a", "calls"), weight: undefined } as unknown as GraphEdge] };
    const retrieve = () => ["seed"];
    expect((await buildChatContextWithProvider(graph, "q", { retrieve })).relevantNodes.map((node) => node.id)).toEqual(["seed", "z", "a"]);
    graph.edges[1].weight = 1;
    expect((await buildChatContextWithProvider(graph, "q", { retrieve })).relevantNodes.map((node) => node.id)).toEqual(["seed", "a", "z"]);
  });

  it("derives neighbor relationship labels and arrows from edge.direction", async () => {
    const graph: KnowledgeGraph = {
      ...sampleGraph,
      nodes: [
        makeNode({ id: "a", name: "ServiceA" }),
        makeNode({ id: "b", name: "CallerB" }),
        makeNode({ id: "c", name: "PeerC" }),
      ],
      edges: [
        { source: "a", target: "b", type: "calls", direction: "backward", weight: 1 },
        { source: "a", target: "c", type: "calls", direction: "bidirectional", weight: 1 },
      ],
    };
    const fromA = await buildChatContextWithProvider(graph, "q", { retrieve: () => ["a"] });
    expect(fromA.nodeReasons?.b).toBe("neighbor: calls to ServiceA");
    expect(fromA.nodeReasons?.c).toBe("neighbor: calls from ServiceA; calls to ServiceA");
    const formattedA = formatContextForPrompt(fromA);
    expect(formattedA).toContain("ServiceA ← CallerB (calls, backward)");
    expect(formattedA).toContain("ServiceA ↔ PeerC (calls, bidirectional)");

    const fromB = await buildChatContextWithProvider(graph, "q", { retrieve: () => ["b"] });
    expect(fromB.nodeReasons?.a).toBe("neighbor: calls from CallerB");
  });
});

describe("source snippets and prompt budgets", () => {
  const directories: string[] = [];
  afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
  function fixture() {
    const base = resolve(".private/retrieval-tests");
    mkdirSync(base, { recursive: true });
    const directory = mkdtempSync(join(base, "source-"));
    directories.push(directory);
    const root = join(directory, "project");
    mkdirSync(root);
    writeFileSync(join(root, "auth.ts"), Array.from({ length: 70 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\r\n") + "\r\n");
    const node = makeNode({ id: "auth", name: "LoginController", filePath: "auth.ts", lineRange: [2, 60], summary: "Login session management" });
    return { directory, root, node, graph: { ...sampleGraph, nodes: [node], edges: [], layers: [] } };
  }

  it("slices inclusive source lines, caps 45 lines, and renders locations and metadata", () => {
    const { root, node, graph } = fixture();
    node.domainMeta = { entities: ["Session"], businessRules: ["Reject expired tokens"], entryPoint: "/login" };
    node.knowledgeMeta = { category: "Authentication", content: "Session reference" };
    const context = buildChatContext(graph, "LoginController", { projectRoot: root });
    expect(context.snippets?.auth.lineRange).toEqual([2, 46]);
    expect(context.snippets?.auth.code.split("\n")).toHaveLength(45);
    expect(context.snippets?.auth.code).toContain("const line2 = 2;");
    expect(context.snippets?.auth.code).not.toContain("const line47");
    const formatted = formatContextForPrompt(context);
    for (const value of ["auth.ts:2-60", "auth.ts:2-46", "Source truncated to 45 lines", "**Match:** seed", "Reject expired tokens", "Session reference"]) expect(formatted).toContain(value);
    expect(buildChatPrompt(graph, "LoginController", { projectRoot: root })).toContain("const line2 = 2;");
  });

  it("omits excluded, missing, binary, invalid-range, and out-of-root sources", () => {
    const { directory, root, node, graph } = fixture();
    writeFileSync(join(directory, "outside.ts"), "outside source");
    writeFileSync(join(root, "binary.ts"), Buffer.from([0, 1, 2]));
    const excluded = buildChatContext(graph, "LoginController", { projectRoot: root, excludeFiles: new Set(["./auth.ts"]) });
    expect(excluded.snippets).toEqual({});
    expect(formatContextForPrompt(excluded)).toContain("file excluded by freshness check");
    for (const filePath of ["missing.ts", "binary.ts", "../outside.ts", join(directory, "outside.ts"), "."]) {
      const context = buildChatContext({ ...graph, nodes: [{ ...node, filePath }] }, "LoginController", { projectRoot: root });
      expect(context.snippets).toEqual({});
      expect(context.snippetNotes?.auth).toContain("Source omitted:");
    }
    for (const lineRange of [[0, 3], [3, 1], [1.5, 2], [1, 100]] as [number, number][]) {
      expect(buildChatContext({ ...graph, nodes: [{ ...node, lineRange }] }, "LoginController", { projectRoot: root }).snippets).toEqual({});
    }
  });

  it("jails symlink targets to the canonical project root", () => {
    const { directory, root, node, graph } = fixture();
    const outside = join(directory, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.ts"), "outside source");
    symlinkSync(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    const context = buildChatContext({ ...graph, nodes: [{ ...node, filePath: "linked/secret.ts", lineRange: [1, 1] }] }, "LoginController", { projectRoot: root });
    expect(context.snippets).toEqual({});
    expect(context.snippetNotes?.auth).toContain("outside the project");
    symlinkSync(root, join(directory, "project-alias"), process.platform === "win32" ? "junction" : "dir");
    expect(buildChatContext(graph, "LoginController", { projectRoot: join(directory, "project-alias") }).snippets?.auth).toBeDefined();
  });

  it("keeps fences balanced when source contains markdown delimiters", () => {
    const { root, node, graph } = fixture();
    writeFileSync(join(root, "auth.ts"), "const template = `\n```\n`;\n");
    node.lineRange = [1, 3];
    const formatted = formatContextForPrompt(buildChatContext(graph, "LoginController", { projectRoot: root }));
    expect(formatted.match(/^````$/gm)).toHaveLength(2);
  });

  it("enforces the entire context budget for ASCII and CJK, including oversized metadata", () => {
    for (const text of ["authentication context ", "权限校验中间件"]) {
      const graph = { ...sampleGraph, project: { ...sampleGraph.project, description: text.repeat(1000) },
        nodes: sampleNodes.map((node) => ({ ...node, summary: text.repeat(1000), domainMeta: { businessRules: [text.repeat(1000)] } })) };
      for (const maxTokens of [0, 1, 20, 100, 500, 1000, 3500]) {
        const formatted = formatContextForPrompt(buildChatContext(graph, "auth", { maxTokens }));
        expect(estimateTokens(formatted)).toBeLessThanOrEqual(maxTokens);
        if (maxTokens >= 500) {
          expect(formatted).toContain("AuthenticationController");
          expect(formatted).toContain("omitted");
        }
      }
    }
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("权限校")).toBe(2);
    expect(() => formatContextForPrompt(buildChatContext(sampleGraph, "auth"), { maxTokens: -1 })).toThrow(RangeError);
  });

  it("formats supporting nodes compactly and remains compatible with legacy contexts", () => {
    const context = buildChatContext(sampleGraph, "AuthenticationController", 1);
    const formatted = formatContextForPrompt(context);
    expect(formatted).toContain("Connected Supporting Components");
    expect(formatted).toContain("neighbor: calls from AuthenticationController");
    const legacy = { ...context, seedNodeIds: undefined, nodeReasons: undefined };
    expect(formatContextForPrompt(legacy)).toContain("### UserModel (class)");
  });
});

describe("optional retrieval providers", () => {
  it("validates and deduplicates ranked IDs before applying the seed limit", async () => {
    const context = await buildChatContextWithProvider(sampleGraph, " remote query ", {
      retrieve(request) {
        expect(request).toEqual({ query: "remote query", limit: 1, project: sampleGraph.project });
        return ["unknown", "db-pool", "db-pool", "config"];
      },
    }, 1);
    expect(context.seedNodeIds).toEqual(["db-pool"]);
    expect(context.relevantNodes.map((node) => node.id)).toEqual(["db-pool", "user-model"]);
    expect(context.relevantEdges).toEqual([sampleEdges[2]]);
  });

  it("accepts asynchronous providers and builds the shared prompt", async () => {
    const prompt = await buildChatPromptWithProvider(sampleGraph, "custom query", {
      retrieve: async () => ["config"],
    }, { maxExpandedNodes: 0 });
    expect(prompt).toContain("src/config.ts");
    expect(prompt).toContain("**User question:** custom query");
    expect(prompt).not.toContain("src/db/pool.ts");
  });

  it("does not retrieve empty queries or zero limits and rejects invalid budgets", async () => {
    const provider = { retrieve(): string[] { throw new Error("Retrieval must not run"); } };
    expect((await buildChatContextWithProvider(sampleGraph, " ", provider)).relevantNodes).toEqual([]);
    expect((await buildChatContextWithProvider(sampleGraph, "auth", provider, 0)).relevantNodes).toEqual([]);
    for (const invalid of [-1, 1.5, Infinity, NaN]) {
      await expect(buildChatContextWithProvider(sampleGraph, "auth", provider, invalid)).rejects.toThrow(RangeError);
      expect(() => buildChatContext(sampleGraph, "auth", { maxExpandedNodes: invalid })).toThrow(RangeError);
    }
  });

  it("propagates provider failures", async () => {
    const error = new Error("index unavailable");
    await expect(buildChatContextWithProvider(sampleGraph, "auth", { retrieve: async () => { throw error; } })).rejects.toBe(error);
  });
});
