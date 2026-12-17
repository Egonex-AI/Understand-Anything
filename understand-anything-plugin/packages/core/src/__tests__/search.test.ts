import { describe, it, expect } from "vitest";
import { SearchEngine } from "../search.js";
import { tokenize, tokenizeQuery } from "../search-tokenizer.js";
import type { GraphNode } from "../types.js";

const makeNode = (overrides: Partial<GraphNode> & { id: string; name: string }): GraphNode => ({
  type: "file",
  summary: "",
  tags: [],
  complexity: "simple",
  ...overrides,
});

describe("design metadata and exact IDs", () => {
  it("retrieves token values and component metadata with field evidence", () => {
    const engine = new SearchEngine([
      makeNode({ id: "token:brand", name: "Brand", type: "token", figmaMeta: { tokenKind: "color", tokenValue: "#AC15EF" } }),
      makeNode({ id: "component:button", name: "Button", type: "component", figmaMeta: { componentKey: "libraryPrimaryButton", prototypeTargets: ["checkoutScreen"] } }),
    ]);
    for (const [query, id] of [["AC15EF", "token:brand"], ["color", "token:brand"], ["libraryPrimaryButton", "component:button"], ["checkoutScreen", "component:button"]]) {
      const [result] = engine.search(query);
      expect(result.nodeId).toBe(id);
      expect(result.matchedFields).toContain("figmaMeta");
    }
    expect(engine.search("token:brand")[0]).toMatchObject({ nodeId: "token:brand", score: 0 });
  });
});

const sampleNodes: GraphNode[] = [
  makeNode({
    id: "auth-ctrl",
    name: "AuthenticationController",
    type: "class",
    summary: "Handles user login, logout, and session management",
    tags: ["auth", "controller", "security"],
    languageNotes: "Uses Express middleware pattern",
  }),
  makeNode({
    id: "db-pool",
    name: "DatabasePool",
    type: "class",
    summary: "Manages PostgreSQL connection pooling",
    tags: ["database", "connection"],
  }),
  makeNode({
    id: "user-model",
    name: "UserModel",
    type: "class",
    summary: "ORM model for the users table",
    tags: ["model", "database", "user"],
  }),
  makeNode({
    id: "config",
    name: "config.ts",
    type: "file",
    summary: "Application configuration and environment variables",
    tags: ["config", "env"],
  }),
  makeNode({
    id: "helpers",
    name: "helpers.ts",
    type: "function",
    summary: "Utility helper functions for string manipulation",
    tags: ["utils", "helpers"],
  }),
  makeNode({
    id: "auth-middleware",
    name: "authMiddleware",
    type: "function",
    summary: "Express middleware that validates JWT tokens for authentication",
    tags: ["auth", "middleware", "security"],
  }),
];

describe("SearchEngine", () => {
  it("splits identifiers while retaining symbols and basenames", () => {
    expect(tokenize("src/XMLParser/login_handler.ts:validateJWT")).toEqual(expect.arrayContaining([
      "src/xmlparser/login_handler.ts:validatejwt", "xmlparser", "xml", "parser",
      "login_handler.ts", "login", "handler", "validatejwt", "validate", "jwt",
    ]));
    expect(tokenize("auth-controller")).toEqual(expect.arrayContaining(["auth-controller", "auth", "controller"]));
  });

  it("strips conversational tokens and retains stop-word-only queries", () => {
    expect(tokenizeQuery("how does login session management work?")).toEqual(["login", "session", "management"]);
    expect(tokenizeQuery("the")).toEqual(["the"]);
    expect(tokenizeQuery("什么")).toContain("什么");
  });

  it("indexes paths, IDs, identifiers, and language notes", () => {
    const nodes = [...sampleNodes, makeNode({ id: "unique:billing", name: "XMLParser", filePath: "controllers/auth/login_handler.ts" })];
    const engine = new SearchEngine(nodes);
    for (const query of ["controllers/auth", "login_handler", "xml parser", "unique:billing"]) {
      expect(engine.search(query)[0].nodeId).toBe("unique:billing");
    }
    expect(engine.search("middleware validate jwt")[0].nodeId).toBe("auth-middleware");
    expect(engine.search("Express").find((hit) => hit.nodeId === "auth-ctrl")?.matchedFields).toContain("languageNotes");
  });

  it("indexes every domain and knowledge metadata field", () => {
    const engine = new SearchEngine([
      makeNode({ id: "domain", name: "Payments", domainMeta: {
        entities: ["Invoice"], businessRules: ["Overdraft"], crossDomainInteractions: ["Ledger"], entryPoint: "checkout", entryType: "cron",
      } }),
      makeNode({ id: "article", name: "Guide", knowledgeMeta: {
        wikilinks: ["Reconciliation"], backlinks: ["Handbook"], category: "Accounting", content: "Settlement",
      } }),
    ]);
    for (const term of ["Invoice", "Overdraft", "Ledger", "checkout", "cron"]) expect(engine.search(term)[0].nodeId).toBe("domain");
    for (const term of ["Reconciliation", "Handbook", "Accounting", "Settlement"]) expect(engine.search(term)[0].nodeId).toBe("article");
  });

  it("retrieves English and CJK questions with conversational noise removed", () => {
    const engine = new SearchEngine([...sampleNodes,
      makeNode({ id: "cn-auth", name: "身份验证", summary: "登录失败会清除会话，权限校验中间件检查访问权限" }),
      makeNode({ id: "noise", name: "Overview", summary: "How does the application work and what happens after the work is done" }),
      makeNode({ id: "ja", name: "認証処理", summary: "ログイン失敗を処理する" }),
      makeNode({ id: "ko", name: "인증", summary: "로그인실패 처리" }),
    ]);
    expect(engine.search("how does login session management work?")[0].nodeId).toBe("auth-ctrl");
    for (const query of ["登录失败后会发生什么", "权限校验中间件"]) expect(engine.search(query)[0].nodeId).toBe("cn-auth");
    expect(engine.search("ログイン失敗")[0].nodeId).toBe("ja");
    expect(engine.search("로그인실패")[0].nodeId).toBe("ko");
  });

  it("supports CJK bigrams when Intl.Segmenter is unavailable", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Intl, "Segmenter")!;
    Object.defineProperty(Intl, "Segmenter", { value: undefined, configurable: true });
    try {
      const engine = new SearchEngine([
        makeNode({ id: "auth", name: "认证", summary: "权限校验中间件处理登录失败" }),
        makeNode({ id: "dest", name: "目的地", summary: "配置消息投递目的地" }),
      ]);
      expect(engine.search("登录失败后会发生什么")[0].nodeId).toBe("auth");
      expect(engine.search("目的地")[0]).toMatchObject({ nodeId: "dest", score: 0 });
    } finally {
      Object.defineProperty(Intl, "Segmenter", descriptor);
    }
  });

  it("preserves Chinese words containing stop-word characters as substrings", () => {
    const engine = new SearchEngine([
      makeNode({ id: "dest", name: "目的地", summary: "路由转发目的地配置" }),
      makeNode({ id: "gen", name: "事件发生器", summary: "定时派发领域事件" }),
    ]);
    expect(engine.search("目的地")[0]).toMatchObject({ nodeId: "dest", score: 0 });
    expect(engine.search("如何配置用户的目的地")[0].nodeId).toBe("dest");
    expect(engine.search("事件发生器")[0]).toMatchObject({ nodeId: "gen", score: 0 });
  });

  it("prioritizes exact filenames and symbols with dashboard-compatible scores", () => {
    const engine = new SearchEngine([...sampleNodes,
      makeNode({ id: "file", name: "Entry point", filePath: "src/auth.ts" }),
      makeNode({ id: "noisy", name: "AuthDocumentation", summary: "AuthenticationController auth.ts ".repeat(40) }),
    ]);
    expect(engine.search("auth.ts")[0]).toMatchObject({ nodeId: "file", score: 0 });
    expect(engine.search("AuthenticationController")[0]).toMatchObject({ nodeId: "auth-ctrl", score: 0 });
    expect(engine.search("AuthenticationCont")[0].nodeId).toBe("auth-ctrl");
    const scores = engine.search("auth").map((hit) => hit.score);
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
    expect(scores.every((score) => score >= 0 && score <= 1)).toBe(true);
    expect(engine.search("auth", { limit: 0 })).toEqual([]);
    engine.updateNodes([]);
    expect(engine.search("auth")).toEqual([]);
  });

  it("does not apply fuzzy matching to short or CJK terms", () => {
    const engine = new SearchEngine([makeNode({ id: "one", name: "cat", summary: "登录" })]);
    expect(engine.search("bat")).toEqual([]);
    expect(engine.search("登出")).toEqual([]);
  });

  it("returns empty results for empty query", () => {
    const engine = new SearchEngine(sampleNodes);
    expect(engine.search("")).toEqual([]);
    expect(engine.search("  ")).toEqual([]);
  });

  it("finds exact name match", () => {
    const engine = new SearchEngine(sampleNodes);
    const results = engine.search("AuthenticationController");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].nodeId).toBe("auth-ctrl");
  });

  it("finds fuzzy name match", () => {
    const engine = new SearchEngine(sampleNodes);
    const results = engine.search("auth contrl");
    expect(results.length).toBeGreaterThan(0);
    expect(results.some((r) => r.nodeId === "auth-ctrl")).toBe(true);
  });

  it("searches across summary field", () => {
    const engine = new SearchEngine(sampleNodes);
    const results = engine.search("PostgreSQL connection");
    expect(results.length).toBeGreaterThan(0);
    expect(results.some((r) => r.nodeId === "db-pool")).toBe(true);
  });

  it("searches across tags", () => {
    const engine = new SearchEngine(sampleNodes);
    const results = engine.search("security");
    expect(results.length).toBeGreaterThan(0);
    const nodeIds = results.map((r) => r.nodeId);
    expect(nodeIds).toContain("auth-ctrl");
    expect(nodeIds).toContain("auth-middleware");
  });

  it("ranks name matches higher than summary matches", () => {
    const engine = new SearchEngine(sampleNodes);
    const results = engine.search("UserModel");
    expect(results.length).toBeGreaterThan(0);
    // UserModel is an exact name match; it should rank first
    expect(results[0].nodeId).toBe("user-model");
  });

  it("returns scored results with score between 0 and 1", () => {
    const engine = new SearchEngine(sampleNodes);
    const results = engine.search("database");
    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(1);
    }
  });

  it("can updateNodes and re-index", () => {
    const engine = new SearchEngine(sampleNodes);

    // Initially no "PaymentService" results
    const before = engine.search("PaymentService");
    const hadPayment = before.some((r) => r.nodeId === "payment");

    // Add a new node
    engine.updateNodes([
      ...sampleNodes,
      makeNode({
        id: "payment",
        name: "PaymentService",
        type: "class",
        summary: "Handles payment processing",
        tags: ["payment", "billing"],
      }),
    ]);

    const after = engine.search("PaymentService");
    expect(hadPayment).toBe(false);
    expect(after.length).toBeGreaterThan(0);
    expect(after[0].nodeId).toBe("payment");
  });

  it("filters by node type", () => {
    const engine = new SearchEngine(sampleNodes);
    const results = engine.search("auth", { types: ["function"] });
    expect(results.length).toBeGreaterThan(0);
    // Should only return function-type nodes
    for (const result of results) {
      const node = sampleNodes.find((n) => n.id === result.nodeId);
      expect(node?.type).toBe("function");
    }
    // Specifically, authMiddleware (function) should appear but AuthenticationController (class) should not
    expect(results.some((r) => r.nodeId === "auth-middleware")).toBe(true);
    expect(results.some((r) => r.nodeId === "auth-ctrl")).toBe(false);
  });

  it("respects the limit option", () => {
    const engine = new SearchEngine(sampleNodes);
    const results = engine.search("auth", { limit: 1 });
    expect(results.length).toBe(1);
  });
});
