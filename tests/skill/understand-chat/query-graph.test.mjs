import { execFileSync, spawnSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  return { repo, project, directory, graph, git, commit, save, run };
}

describe("chat query CLI", { timeout: 30_000 }, () => {
  it("reuses a live session while observing source edits and graph replacement", async () => {
    const { project, graph, save } = fixture();
    const child = spawn(process.execPath, [script, "--project", project, "--session"], { stdio: ["pipe", "pipe", "pipe"] });
    const exit = once(child, "exit");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const request = async (query) => {
      child.stdin.write(JSON.stringify(query) + "\n");
      const line = await lines.next();
      expect(line.done, stderr).toBe(false);
      return JSON.parse(line.value);
    };
    try {
      const first = await request({ id: 1, query: "validateJWT" });
      expect(first.id).toBe(1);
      expect(first.text).toContain("verified-session");
      writeFileSync(join(project, "auth.ts"), "export const replacement = true;\n");
      const dirty = await request({ id: 2, query: "validateJWT" });
      expect(dirty.text).toContain("Graph freshness: dirty");
      expect(dirty.text).not.toContain("verified-session");
      graph.nodes[0].name = "validateOTP";
      save();
      const replaced = await request({ id: 3, mode: "explain", query: "auth" });
      expect(replaced.text).toContain("Deep Dive: validateOTP");
      child.stdin.end();
      expect((await exit)[0], stderr).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });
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

  it("serves explain and full onboarding through the canonical CLI and compatibility entry point", () => {
    const { project, graph, save, run } = fixture();
    graph.layers.push({ id: "auth-layer", name: "Authentication Layer", description: "Session lifecycle", nodeIds: ["auth"] });
    graph.tour.push({ order: 1, title: "Start with authentication", description: "Trace session validation", nodeIds: ["auth"] });
    save();
    for (const target of ["auth", "validateJWT", "auth.ts:validateJWT"]) {
      const result = run(["--mode", "explain", "--", target]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Deep Dive: validateJWT");
    }
    const candidates = run(["--mode", "explain", "--", "登录失败"]);
    expect(candidates.status, candidates.stderr).toBe(0);
    expect(candidates.stdout).toContain("Ranked candidates");
    const result = spawnSync(process.execPath, [resolve("understand-anything-plugin/scripts/query-graph.mjs"), "--project", project,
      "--mode", "onboard", "--query", "validateJWT", "--limit", "1"], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Authentication Layer");
    expect(result.stdout).toContain("Start with authentication");
    expect(result.stdout).toContain("Primary Matched Components");
  });

  it.each([false, true])("retrieves and explains a standalone domain graph (legacy=%s)", (legacy) => {
    const { directory, graph, run } = fixture({ legacy });
    graph.nodes = [
      { id: "domain:auth", type: "domain", name: "身份认证", summary: "会话管理", tags: [], complexity: "simple" },
      { id: "flow:login", type: "flow", name: "登录流程", summary: "检查访问权限", tags: [], complexity: "simple", domainMeta: { businessRules: ["失效令牌必须清除会话"] } },
      { id: "step:login:clear", type: "step", name: "清除会话", summary: "退出认证状态", tags: [], complexity: "simple", filePath: "auth.ts", lineRange: [2, 4] },
    ];
    graph.edges = [
      { source: "domain:auth", target: "flow:login", type: "contains_flow", direction: "forward", weight: 1 },
      { source: "flow:login", target: "step:login:clear", type: "flow_step", direction: "forward", weight: 1 },
    ];
    writeFileSync(join(directory, "domain-graph.json"), JSON.stringify(graph));
    rmSync(join(directory, "knowledge-graph.json"));
    const search = run(["--graph", "domain", "--", "失效令牌"]);
    expect(search.status, search.stderr).toBe(0);
    expect(search.stdout).toContain("登录流程");
    expect(search.stdout).toContain("step:login:clear");
    const explain = run(["--graph", "domain", "--mode", "explain", "--", "flow:login"]);
    expect(explain.status, explain.stderr).toBe(0);
    expect(explain.stdout).toContain("Internal Components");
    expect(explain.stdout).toContain("清除会话");
    const onboard = run(["--graph", "domain", "--mode", "onboard"]);
    expect(onboard.status, onboard.stderr).toBe(0);
    expect(onboard.stdout).toContain("Component Map");
    expect(onboard.stdout).toContain("flow:login");
    const diff = run(["--graph", "domain", "--mode", "diff", "--file", "auth.ts"]);
    expect(diff.status, diff.stderr).toBe(0);
    expect(diff.stdout).toContain("登录流程");
  });

  it.each(["knowledge", "design"])("retrieves %s metadata and includes its nodes in onboarding", (kind) => {
    const { graph, save, run } = fixture();
    graph.kind = kind;
    graph.nodes = kind === "knowledge" ? [{ id: "article:auth", type: "article", name: "Access notes", summary: "Security notes", tags: [], complexity: "simple", knowledgeMeta: { content: "撤销凭据之后清除会话", category: "Sessions" } }]
      : [{ id: "token:accent", type: "token", name: "Accent", summary: "Brand token", tags: [], complexity: "simple", figmaMeta: { nodeId: "12:34", tokenKind: "color", tokenValue: "#AC15EF" } }];
    save();
    const result = run(["--", kind === "knowledge" ? "撤销凭据" : "AC15EF"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(graph.nodes[0].id);
    const onboard = run(["--mode", "onboard"]);
    expect(onboard.status, onboard.stderr).toBe(0);
    expect(onboard.stdout).toContain(graph.nodes[0].name);
  });

  it("maps all git scopes and writes exact overlays independently of search limits", () => {
    const { repo, project, directory, graph, git, commit, save, run } = fixture({ subproject: true });
    graph.nodes.push({ ...graph.nodes[0], id: "caller", name: "caller", filePath: "caller.ts" });
    graph.edges.push({ source: "caller", target: "auth", type: "calls", direction: "forward", weight: 1 });
    save();
    git(["branch", "baseline"]);
    writeFileSync(join(project, "auth.ts"), "export function validateJWT() { return false; }\n");
    writeFileSync(join(project, "新文件.ts"), "export const created = true;\n");
    writeFileSync(join(repo, "sibling.ts"), "export const sibling = true;\n");
    const overlayPath = join(directory, "diff-overlay.json");
    const readOnly = run(["--project", project, "--mode", "diff"]);
    expect(readOnly.status, readOnly.stderr).toBe(0);
    expect(existsSync(overlayPath)).toBe(false);
    const result = run(["--project", project, "--mode", "diff", "--write-overlay", "--query", "validateJWT", "--limit", "1"]);
    expect(result.status, result.stderr).toBe(0);
    const overlay = JSON.parse(readFileSync(overlayPath, "utf8"));
    expect(overlay.changedFiles.sort()).toEqual(["auth.ts", "新文件.ts"].sort());
    expect(overlay.changedNodeIds).toEqual(["auth"]);
    expect(overlay.affectedNodeIds).toEqual(["caller"]);
    expect(result.stdout).toContain("Graph freshness: dirty");
    expect(result.stdout).toContain("Unmapped Files");
    git(["add", "apps/service/auth.ts"]);
    const staged = run(["--project", project, "--mode", "diff", "--staged", "--write-overlay"]);
    expect(staged.status, staged.stderr).toBe(0);
    expect(JSON.parse(readFileSync(overlayPath, "utf8")).changedFiles).toEqual(["auth.ts"]);
    commit();
    const base = run(["--project", project, "--mode", "diff", "--base", "baseline", "--write-overlay"]);
    expect(base.status, base.stderr).toBe(0);
    expect(JSON.parse(readFileSync(overlayPath, "utf8")).changedFiles.sort()).toEqual(["auth.ts", "新文件.ts"].sort());
    const list = join(directory, "files.json");
    writeFileSync(list, JSON.stringify(["auth.ts"]));
    const explicit = run(["--project", project, "--mode", "diff", "--files-json", list]);
    expect(explicit.status, explicit.stderr).toBe(0);
    expect(explicit.stdout).toContain("validateJWT");
    writeFileSync(list, '{"files":[]}');
    expect(run(["--mode", "diff", "--files-json", list]).status).not.toBe(0);
  });

  it("fails for missing selected graphs and incompatible options without writing an overlay", () => {
    const { directory, run } = fixture();
    for (const args of [
      ["--graph", "domain", "login"], ["--graph", "unknown", "login"],
      ["--mode", "missing", "login"], ["--staged", "login"],
      ["--mode", "diff", "--staged", "--base", "HEAD"],
      ["--mode", "diff", "--file", "auth.ts", "--base", "HEAD"],
      ["--mode", "diff", "--base=--output=unexpected"],
      ["--mode", "diff", "--graph", "domain", "--write-overlay"],
    ]) {
      const result = run(args);
      expect(result.status, result.stdout).not.toBe(0);
      expect(existsSync(join(directory, "diff-overlay.json"))).toBe(false);
    }
    expect(run(["--graph", "domain", "login"]).stderr).toContain("Run /understand-domain first");
    writeFileSync(join(directory, "domain-graph.json"), "{invalid");
    expect(run(["--graph", "domain", "login"]).status).not.toBe(0);
    writeFileSync(join(directory, "publication.json"), "{}");
    expect(run(["login"]).stderr).toContain("publication is incomplete");
  });
});
