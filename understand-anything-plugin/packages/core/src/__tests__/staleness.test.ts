import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it, expect } from "vitest";
import type { KnowledgeGraph, GraphNode, GraphEdge } from "../types.js";
import {
  getChangedFiles,
  isStale,
  mergeGraphUpdate,
} from "../staleness.js";

const fixturesRoot = fileURLToPath(
  new URL("../../../../../.private/staleness-tests/", import.meta.url),
);
const repositories: string[] = [];

function git(projectDir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c", "user.name=Staleness Tests",
      "-c", "user.email=staleness-tests@example.invalid",
      "-c", "commit.gpgSign=false",
      "-c", "tag.gpgSign=false",
      "-c", `core.hooksPath=${join(fixturesRoot, "empty-hooks")}`,
      ...args,
    ],
    { cwd: projectDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function createRepository(): { projectDir: string; baseline: string } {
  const templateDir = join(fixturesRoot, "empty-template");
  mkdirSync(templateDir, { recursive: true });
  mkdirSync(join(fixturesRoot, "empty-hooks"), { recursive: true });
  const projectDir = mkdtempSync(join(fixturesRoot, "repo-"));
  repositories.push(projectDir);
  git(projectDir, "init", "--template", templateDir);
  writeFileSync(join(projectDir, "first.txt"), "first baseline\n");
  writeFileSync(join(projectDir, "second.txt"), "second baseline\n");
  git(projectDir, "add", "--force", "--", "first.txt", "second.txt");
  git(projectDir, "commit", "-m", "baseline");
  const baseline = git(projectDir, "rev-parse", "HEAD");
  git(projectDir, "tag", "-a", "baseline-tag", "-m", "baseline");
  writeFileSync(join(projectDir, "first.txt"), "first change\n");
  writeFileSync(join(projectDir, "second.txt"), "second change\n");
  git(projectDir, "add", "--", "first.txt", "second.txt");
  git(projectDir, "commit", "-m", "change");
  return { projectDir, baseline };
}

afterEach(() => {
  for (const projectDir of repositories.splice(0)) {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

const makeNode = (
  overrides: Partial<GraphNode> & { id: string; name: string },
): GraphNode => ({
  type: "file",
  summary: "",
  tags: [],
  complexity: "simple",
  ...overrides,
});

const makeEdge = (
  overrides: Partial<GraphEdge> & { source: string; target: string },
): GraphEdge => ({
  type: "imports",
  direction: "forward",
  weight: 1,
  ...overrides,
});

function makeGraph(overrides?: Partial<KnowledgeGraph>): KnowledgeGraph {
  return {
    version: "1.0.0",
    project: {
      name: "test-project",
      languages: ["typescript"],
      frameworks: [],
      description: "A test project",
      analyzedAt: "2026-01-01T00:00:00.000Z",
      gitCommitHash: "abc123",
    },
    nodes: [],
    edges: [],
    layers: [],
    tour: [],
    ...overrides,
  };
}

describe("getChangedFiles", { timeout: 30_000 }, () => {
  it("returns changed file list from git diff", () => {
    const { projectDir, baseline } = createRepository();
    expect(getChangedFiles(projectDir, baseline)).toEqual(["first.txt", "second.txt"]);
  });

  it("returns empty array when no changes", () => {
    const { projectDir } = createRepository();
    expect(getChangedFiles(projectDir, "HEAD")).toEqual([]);
  });

  it.each(["HEAD~1", "baseline-tag"])("resolves the commit revision %s", (revision) => {
    const { projectDir } = createRepository();
    expect(getChangedFiles(projectDir, revision)).toEqual(["first.txt", "second.txt"]);
  });

  it.each(["missing-commit", "--not-a-revision", "HEAD^{tree}"])(
    "rejects the invalid commit revision %s",
    (revision) => {
      const { projectDir } = createRepository();
      expect(getChangedFiles(projectDir, revision)).toEqual([]);
    },
  );

  it("separates revisions from a filename matching the revision range", () => {
    const { projectDir, baseline } = createRepository();
    const rangeName = `${baseline}..HEAD`;
    writeFileSync(join(projectDir, rangeName), "range filename\n");
    git(projectDir, "add", "--force", "--", rangeName);
    git(projectDir, "commit", "-m", "add range filename");
    expect(getChangedFiles(projectDir, baseline)).toEqual([
      rangeName,
      "first.txt",
      "second.txt",
    ]);
  });
});

describe("isStale", { timeout: 30_000 }, () => {
  it("returns stale when files have changed", () => {
    const { projectDir, baseline } = createRepository();
    expect(isStale(projectDir, baseline)).toEqual({
      stale: true,
      changedFiles: ["first.txt", "second.txt"],
    });
  });

  it("returns not stale when no files changed", () => {
    const { projectDir } = createRepository();
    expect(isStale(projectDir, "HEAD")).toEqual({
      stale: false,
      changedFiles: [],
    });
  });
});

describe("mergeGraphUpdate", () => {
  it("replaces nodes for changed files", () => {
    const existingGraph = makeGraph({
      nodes: [
        makeNode({
          id: "file-a",
          name: "a.ts",
          filePath: "src/a.ts",
          summary: "Old summary",
        }),
        makeNode({
          id: "file-b",
          name: "b.ts",
          filePath: "src/b.ts",
          summary: "Unchanged",
        }),
        makeNode({
          id: "func-a1",
          name: "funcA1",
          type: "function",
          filePath: "src/a.ts",
          summary: "Old function",
        }),
      ],
    });

    const newNodes = [
      makeNode({
        id: "file-a-v2",
        name: "a.ts",
        filePath: "src/a.ts",
        summary: "New summary",
      }),
      makeNode({
        id: "func-a2",
        name: "funcA2",
        type: "function",
        filePath: "src/a.ts",
        summary: "New function",
      }),
    ];

    const result = mergeGraphUpdate(
      existingGraph,
      ["src/a.ts"],
      newNodes,
      [],
      "def456",
    );

    // Old nodes from src/a.ts should be gone
    expect(result.nodes.find((n) => n.id === "file-a")).toBeUndefined();
    expect(result.nodes.find((n) => n.id === "func-a1")).toBeUndefined();

    // New nodes should be present
    expect(result.nodes.find((n) => n.id === "file-a-v2")).toBeDefined();
    expect(result.nodes.find((n) => n.id === "func-a2")).toBeDefined();

    // Unchanged file should remain
    expect(result.nodes.find((n) => n.id === "file-b")).toBeDefined();
  });

  it("removes edges originating from changed files", () => {
    const existingGraph = makeGraph({
      nodes: [
        makeNode({ id: "file-a", name: "a.ts", filePath: "src/a.ts" }),
        makeNode({ id: "file-b", name: "b.ts", filePath: "src/b.ts" }),
        makeNode({ id: "file-c", name: "c.ts", filePath: "src/c.ts" }),
      ],
      edges: [
        // Edge from changed file -> should be removed
        makeEdge({ source: "file-a", target: "file-b" }),
        // Edge between unchanged files -> should remain
        makeEdge({ source: "file-b", target: "file-c" }),
        // Edge to changed file from unchanged -> should remain
        makeEdge({ source: "file-c", target: "file-a" }),
      ],
    });

    const newNodes = [
      makeNode({
        id: "file-a-v2",
        name: "a.ts",
        filePath: "src/a.ts",
        summary: "Updated",
      }),
    ];

    const newEdges = [
      makeEdge({ source: "file-a-v2", target: "file-c" }),
    ];

    const result = mergeGraphUpdate(
      existingGraph,
      ["src/a.ts"],
      newNodes,
      newEdges,
      "def456",
    );

    // Old edge from file-a should be removed
    expect(
      result.edges.find(
        (e) => e.source === "file-a" && e.target === "file-b",
      ),
    ).toBeUndefined();

    // Edge between unchanged files should remain
    expect(
      result.edges.find(
        (e) => e.source === "file-b" && e.target === "file-c",
      ),
    ).toBeDefined();

    // Edge to changed file from unchanged should be removed (dangling target)
    expect(
      result.edges.find(
        (e) => e.source === "file-c" && e.target === "file-a",
      ),
    ).toBeUndefined();

    // New edge should be added
    expect(
      result.edges.find(
        (e) => e.source === "file-a-v2" && e.target === "file-c",
      ),
    ).toBeDefined();
  });

  it("updates analyzedAt timestamp and gitCommitHash", () => {
    const existingGraph = makeGraph();

    const before = new Date().toISOString();
    const result = mergeGraphUpdate(existingGraph, [], [], [], "def456");
    const after = new Date().toISOString();

    expect(result.project.gitCommitHash).toBe("def456");
    expect(result.project.analyzedAt >= before).toBe(true);
    expect(result.project.analyzedAt <= after).toBe(true);
  });
});
