import { describe, expect, it } from "vitest";
import { AnalysisReportSchema, validateGraph } from "../schema.js";

const report = {
  version: 1, runId: "run-1", status: "partial",
  expectedFiles: ["a.ts", "b.ts"], completedFiles: ["a.ts"],
  failures: [{ stage: "file-analysis", filePath: "b.ts", message: "Agent timed out after two attempts" }],
};

describe("durable analysis reports", () => {
  it("preserves partial coverage through repeated graph validation", () => {
    const graph = {
      version: "1.0.0", analysis: report,
      project: { name: "test", description: "test", languages: [], frameworks: [], analyzedAt: "2026-12-15", gitCommitHash: "" },
      nodes: [{ id: "file:a.ts", type: "file", name: "a.ts", filePath: "a.ts", summary: "Module a", tags: [], complexity: "simple" }], edges: [], layers: [], tour: [],
    };
    const first = validateGraph(graph);
    expect(first.success).toBe(true);
    expect(first.issues).toEqual([]);
    expect(first.data?.analysis).toEqual(report);
    expect(validateGraph(first.data).data).toEqual(first.data);
  });

  it.each([
    { status: "complete" },
    { failures: [] },
    { completedFiles: ["a.ts", "b.ts"] },
    { completedFiles: ["a.ts", "a.ts"] },
    { expectedFiles: ["a.ts", "a.ts", "b.ts"] },
    { failures: [{ stage: "structure", filePath: "../b.ts", message: "Failed" }] },
    { failures: [{ stage: "file-analysis", message: "Failed" }] },
  ])("rejects inconsistent coverage: %j", patch => {
    expect(AnalysisReportSchema.safeParse({ ...report, ...patch }).success).toBe(false);
  });

  it("records a failed phase even when every file completed", () => {
    expect(AnalysisReportSchema.parse({
      ...report, completedFiles: report.expectedFiles,
      failures: [{ stage: "tour", message: "Agent timed out" }],
    }).status).toBe("partial");
  });

  it("retains pending symbol evidence and rejects unrelated recovery descriptors", () => {
    const recovery = [{ filePath: "b.ts", sourceCommit: "a".repeat(40), nodes: [{ id: "class:b.ts:B", type: "class", name: "B", filePath: "b.ts" }], edges: [] }];
    expect(AnalysisReportSchema.parse({ ...report, recovery }).recovery).toEqual(recovery);
    expect(AnalysisReportSchema.safeParse({ ...report, recovery: [{ ...recovery[0], filePath: "a.ts" }] }).success).toBe(false);
    expect(AnalysisReportSchema.safeParse({ ...report, recovery: [{ ...recovery[0], edges: [{ source: "class:b.ts:B", target: "missing", type: "contains" }] }] }).success).toBe(false);
    expect(AnalysisReportSchema.safeParse({ ...report, recovery: [{ ...recovery[0], sourceCommit: "HEAD" }] }).success).toBe(false);
  });

  it("preserves literal characters in POSIX relative filenames", () => {
    const paths = ["src/name\\part.ts", "C:\\module.ts", "中文/a.ts"];
    expect(AnalysisReportSchema.parse({ ...report, status: "complete", expectedFiles: paths, completedFiles: paths, failures: [] }).expectedFiles).toEqual(paths);
  });
});
