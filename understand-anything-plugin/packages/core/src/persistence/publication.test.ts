import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitAnalysisPublication, recoverAnalysisPublication, stageAnalysisPublication } from "./publication.js";
import { loadGraph, loadMeta, loadFingerprints } from "./index.js";

const roots: string[] = [];
const names = ["knowledge-graph.json", "fingerprints.json", "meta.json"] as const;
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(existing = true) {
  const root = mkdtempSync(join(tmpdir(), "ua-publication-"));
  roots.push(root);
  const directory = join(root, ".ua");
  mkdirSync(directory);
  const next = { "knowledge-graph.json": { generation: 2 }, "fingerprints.json": { generation: 2 }, "meta.json": { generation: 2 } };
  if (existing) for (const name of names) writeFileSync(join(directory, name), JSON.stringify({ generation: 1, name }));
  stageAnalysisPublication(directory, next);
  return { root, directory, next };
}

// 发布和恢复执行真实 fsync，集成测试预算包含 CI 存储延迟。
describe("analysis publication with a real filesystem", { timeout: 30_000 }, () => {
  it("publishes all artifacts and removes the recovery journal", () => {
    const { directory, next } = fixture();
    commitAnalysisPublication(directory);
    for (const name of names) expect(JSON.parse(readFileSync(join(directory, name), "utf8"))).toEqual(next[name]);
    expect(recoverAnalysisPublication(directory)).toBe(false);
  });

  it.each([0, 1, 2, 3])("recovers an interrupted transaction after %i replaced artifacts", count => {
    const { root, directory } = fixture();
    const journal = JSON.parse(readFileSync(join(directory, "publication.json"), "utf8"));
    for (const name of names.slice(0, count)) writeFileSync(join(directory, name), journal.next[name]);
    for (const load of [loadGraph, loadMeta, loadFingerprints]) expect(() => load(root)).toThrow("publication is incomplete");
    expect(() => stageAnalysisPublication(directory, journal.next)).toThrow("publication is incomplete");
    expect(recoverAnalysisPublication(directory)).toBe(true);
    for (const name of names) expect(readFileSync(join(directory, name), "utf8")).toBe(journal.previous[name]);
    expect(recoverAnalysisPublication(directory)).toBe(false);
  });

  it("recovers the absence of artifacts on an interrupted initial publication", () => {
    const { directory } = fixture(false);
    writeFileSync(join(directory, names[0]), "{}");
    recoverAnalysisPublication(directory);
    for (const name of names) expect(existsSync(join(directory, name))).toBe(false);
  });

  it.each(["foreign-kind", "extra-artifact"])("rejects a mismatched analysis journal: %s", corruption => {
    const { directory } = fixture();
    const path = join(directory, "publication.json");
    const journal = JSON.parse(readFileSync(path, "utf8"));
    const previous = { ...journal.previous };
    if (corruption === "foreign-kind") journal.kind = "subdomain-merge";
    else {
      journal.previous["merge-report.json"] = null;
      journal.next["merge-report.json"] = "{}";
    }
    writeFileSync(path, JSON.stringify(journal));
    expect(() => recoverAnalysisPublication(directory)).toThrow("Invalid publication");
    for (const name of names) expect(readFileSync(join(directory, name), "utf8")).toBe(previous[name]);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(journal));
    expect(existsSync(join(directory, "merge-report.json"))).toBe(false);
  });

  it("retains recovery evidence when a filesystem obstruction prevents rollback", () => {
    const { directory } = fixture();
    const journal = JSON.parse(readFileSync(join(directory, "publication.json"), "utf8"));
    rmSync(join(directory, "meta.json"));
    mkdirSync(join(directory, "meta.json"));
    expect(() => commitAnalysisPublication(directory)).toThrow("not a regular file");
    expect(existsSync(join(directory, "publication.json"))).toBe(true);
    rmSync(join(directory, "meta.json"), { recursive: true });
    recoverAnalysisPublication(directory);
    for (const name of names) expect(readFileSync(join(directory, name), "utf8")).toBe(journal.previous[name]);
  });
});

describe("subdomain publication recovery with a real filesystem", { timeout: 30_000 }, () => {
  function subdomainFixture() {
    const root = mkdtempSync(join(tmpdir(), "ua-subdomain-publication-"));
    roots.push(root);
    const directory = join(root, ".ua");
    mkdirSync(directory);
    const previous = {
      "merge-report.json": JSON.stringify({ droppedEdges: [] }),
      "knowledge-graph.json": JSON.stringify({ nodes: [], edges: [], project: { name: "before" } }),
    };
    const next = {
      "merge-report.json": JSON.stringify({ droppedEdges: [], recoveredStructuralEdges: 1 }),
      "knowledge-graph.json": JSON.stringify({ nodes: [], edges: [], project: { name: "after" } }),
    };
    const journal = { version: 2, kind: "subdomain-merge", previous, next };
    for (const [name, content] of Object.entries(previous)) writeFileSync(join(directory, name), content);
    writeFileSync(join(directory, "publication.json"), JSON.stringify(journal));
    return { root, directory, journal };
  }

  it.each([0, 1, 2])("recovers only the owned subdomain artifacts after %i replacements", count => {
    const { root, directory, journal } = subdomainFixture();
    writeFileSync(join(directory, "meta.json"), "untouched");
    for (const name of Object.keys(journal.next).slice(0, count) as Array<keyof typeof journal.next>) {
      writeFileSync(join(directory, name), journal.next[name]);
    }
    expect(() => loadGraph(root)).toThrow("publication is incomplete");
    expect(recoverAnalysisPublication(directory)).toBe(true);
    for (const [name, content] of Object.entries(journal.previous)) expect(readFileSync(join(directory, name), "utf8")).toBe(content);
    expect(readFileSync(join(directory, "meta.json"), "utf8")).toBe("untouched");
  });

  it("commits the graph and merge report through the shared publication API", () => {
    const { directory, journal } = subdomainFixture();
    commitAnalysisPublication(directory);
    for (const [name, content] of Object.entries(journal.next)) expect(readFileSync(join(directory, name), "utf8")).toBe(content);
    expect(existsSync(join(directory, "publication.json"))).toBe(false);
  });

  it("retains a later graph edit and the pending journal", () => {
    const { directory } = subdomainFixture();
    const edited = JSON.stringify({ nodes: [], edges: [], project: { name: "edited" } });
    writeFileSync(join(directory, "knowledge-graph.json"), edited);
    expect(() => recoverAnalysisPublication(directory)).toThrow("Concurrent edit");
    expect(readFileSync(join(directory, "knowledge-graph.json"), "utf8")).toBe(edited);
    expect(existsSync(join(directory, "publication.json"))).toBe(true);
  });

  it.skipIf(process.platform !== "win32" && process.getuid?.() === 0)("checks all file permissions before restoring either artifact", () => {
    const { directory, journal } = subdomainFixture();
    for (const [name, content] of Object.entries(journal.next)) writeFileSync(join(directory, name), content);
    const report = join(directory, "merge-report.json");
    chmodSync(report, 0o444);
    try {
      expect(() => recoverAnalysisPublication(directory)).toThrow();
      for (const [name, content] of Object.entries(journal.next)) expect(readFileSync(join(directory, name), "utf8")).toBe(content);
      expect(existsSync(join(directory, "publication.json"))).toBe(true);
    } finally {
      chmodSync(report, 0o644);
    }
    expect(recoverAnalysisPublication(directory)).toBe(true);
  });

  it("rejects extra publication targets before any recovery write", () => {
    const { directory, journal } = subdomainFixture();
    const invalid = { ...journal, next: { ...journal.next, "meta.json": "{}" }, previous: { ...journal.previous, "meta.json": null } };
    writeFileSync(join(directory, "publication.json"), JSON.stringify(invalid));
    expect(() => recoverAnalysisPublication(directory)).toThrow("artifact inventory");
    for (const [name, content] of Object.entries(journal.previous)) expect(readFileSync(join(directory, name), "utf8")).toBe(content);
    expect(existsSync(join(directory, "meta.json"))).toBe(false);
  });

  it.each(["publication.json", "knowledge-graph.json", "merge-report.json"])(
    "rejects a dangling link at %s before changing transaction files", name => {
      const { directory, journal } = subdomainFixture();
      const target = join(directory, name);
      const missing = join(directory, "missing-directory");
      rmSync(target);
      symlinkSync(missing, target, process.platform === "win32" ? "junction" : "dir");
      expect(() => recoverAnalysisPublication(directory)).toThrow("not a regular file");
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(readlinkSync(target)).toContain("missing-directory");
      for (const [artifact, content] of Object.entries(journal.previous)) {
        if (artifact !== name) expect(readFileSync(join(directory, artifact), "utf8")).toBe(content);
      }
      expect(existsSync(missing)).toBe(false);
    },
  );
});
