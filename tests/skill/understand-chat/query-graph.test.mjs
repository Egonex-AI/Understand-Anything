import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = resolve("understand-anything-plugin/skills/understand-chat/query-graph.mjs");
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture({ legacy = false, subproject = false } = {}) {
  const base = resolve(".private/chat-cli-tests");
  mkdirSync(base, { recursive: true });
  const repo = mkdtempSync(join(base, "repo-"));
  roots.push(repo);
  const project = subproject ? join(repo, "apps", "service") : repo;
  mkdirSync(project, { recursive: true });
  const git = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["init", "-q"]);
  writeFileSync(join(repo, ".gitignore"), ".ua/\n.understand-anything/\n");
  writeFileSync(join(project, "auth.ts"), "// Authentication\nexport function validateJWT() {\n  return 'verified-session';\n}\n");
  const commit = () => {
    git(["add", "."]);
    git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "source"]);
  };
  commit();
  const directory = join(project, legacy ? ".understand-anything" : ".ua");
  mkdirSync(directory);
  const graph = { version: "1.0.0", project: { name: "CLIProject", description: "Authentication", languages: ["TypeScript"], frameworks: [], analyzedAt: new Date().toISOString(), gitCommitHash: git(["rev-parse", "HEAD"]) },
    nodes: [{ id: "auth", name: "validateJWT", type: "function", filePath: "auth.ts", lineRange: [2, 4], summary: "登录失败时清除会话，权限校验中间件检查访问令牌", tags: ["login", "session"], complexity: "simple" }],
    edges: [], layers: [], tour: [] };
  const save = () => writeFileSync(join(directory, "knowledge-graph.json"), JSON.stringify(graph));
  save();
  const run = (args, cwd = repo) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
  return { repo, project, directory, graph, commit, save, run };
}

describe("chat query CLI", () => {
  it.each([false, true])("queries a fresh project with source snippets (legacy=%s)", (legacy) => {
    const { project, run } = fixture({ legacy });
    const result = run(["--project", project, "--limit", "1", "--max-tokens", "500", "--", "validate jwt"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("auth.ts:2-4");
    expect(result.stdout).toContain("return 'verified-session'");
    expect(result.stdout).not.toContain("// Authentication");
    expect(result.stdout).not.toContain("Graph freshness:");
  });

  it("accepts cwd, --query, code identifiers, and CJK questions", () => {
    const { run } = fixture();
    for (const query of ["validateJWT", "登录失败后会发生什么", "权限校验中间件"]) {
      const result = run(["--query", query]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("validateJWT (function)");
      expect(result.stdout).toContain("verified-session");
    }
  });

  it("warns for dirty and stale source and omits source slices", () => {
    const { project, run, commit } = fixture();
    writeFileSync(join(project, "auth.ts"), "// shifted\nexport const changed = 'current-session';\n");
    for (const status of ["dirty", "stale"]) {
      if (status === "stale") commit();
      const result = run(["--query", "validateJWT"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`Graph freshness: ${status}`);
      expect(result.stdout).toContain("file excluded by freshness check");
      expect(result.stdout).not.toContain("verified-session");
      expect(result.stdout).not.toContain("current-session");
    }
  });

  it("keeps monorepo sibling changes fresh and returns project-relative changed paths", () => {
    const { repo, project, commit, run } = fixture({ subproject: true });
    writeFileSync(join(repo, "sibling.ts"), "export const sibling = true;");
    commit();
    writeFileSync(join(repo, "sibling.ts"), "export const sibling = false;");
    const fresh = run(["--project", project, "--query", "validateJWT"]);
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.stdout).not.toContain("Graph freshness:");
    expect(fresh.stdout).toContain("verified-session");
    writeFileSync(join(project, "auth.ts"), "export const edited = true;\n");
    const dirty = run(["--project", project, "--query", "validateJWT"]);
    expect(dirty.stdout).toContain("Graph freshness: dirty");
    expect(dirty.stdout).not.toContain("verified-session");
  });

  it("continues with a warning and no snippets when graph freshness is unknown", () => {
    const { graph, save, run } = fixture();
    graph.project.gitCommitHash = "missing-commit";
    save();
    const result = run(["--query", "validateJWT"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Graph freshness: unknown");
    expect(result.stdout).toContain("validateJWT");
    expect(result.stdout).not.toContain("verified-session");
  });

  it("fails clearly for missing graphs, queries, and invalid limits", () => {
    const { directory, run } = fixture();
    for (const args of [[], ["--limit", "NaN", "login"], ["--limit", "0", "login"], ["--max-tokens", "499", "login"], ["--max-tokens", "20001", "login"]]) {
      const result = run(args);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Error:");
    }
    rmSync(join(directory, "knowledge-graph.json"));
    const missing = run(["--query", "login"]);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("No knowledge graph found");
    expect(missing.stderr).toContain("Run /understand first");
    expect(missing.stdout).toBe("");
  });
});
