import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
