import { z } from "zod";

const relativePath = z.string().min(1).refine(path =>
  !path.includes("\0")
  && path.split("/").every(part => part !== "" && part !== "." && part !== ".."),
"Expected a normalized project-relative path");

export const AnalysisFailureSchema = z.union([
  z.object({
    stage: z.enum(["file-analysis", "structure", "call-graph"]),
    filePath: relativePath,
    message: z.string().trim().min(1),
  }).strict(),
  z.object({
    stage: z.enum(["architecture", "tour", "review"]),
    message: z.string().trim().min(1),
  }).strict(),
]);

export const AnalysisReportSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  status: z.enum(["complete", "partial"]),
  expectedFiles: z.array(relativePath).min(1),
  completedFiles: z.array(relativePath),
  failures: z.array(AnalysisFailureSchema),
  recovery: z.array(z.object({
    filePath: relativePath,
    sourceCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    dependentFiles: z.array(relativePath).optional(),
    nodes: z.array(z.object({
      id: z.string().min(1), type: z.enum(["class", "function"]), name: z.string().min(1),
      filePath: relativePath, lineRange: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
    }).strict()),
    edges: z.array(z.object({ source: z.string(), target: z.string(), type: z.literal("contains") }).strict()),
  }).strict()).optional(),
}).strict().superRefine((report, ctx) => {
  const expected = new Set(report.expectedFiles);
  const completed = new Set(report.completedFiles);
  const failed = new Set(report.failures.flatMap(failure => "filePath" in failure ? [failure.filePath] : []));
  const invalid = expected.size !== report.expectedFiles.length
    || completed.size !== report.completedFiles.length
    || [...completed].some(path => !expected.has(path) || failed.has(path))
    || [...failed].some(path => !expected.has(path))
    || [...expected].some(path => !completed.has(path) && !failed.has(path))
    || (report.status === "complete") !== (report.failures.length === 0);
  if (invalid) ctx.addIssue({ code: "custom", message: "Analysis must account for each expected file as completed or failed, with a matching status" });
  const recovery = report.recovery ?? [];
  if (new Set(recovery.map(file => file.filePath)).size !== recovery.length || recovery.some(file => {
    const ids = new Set(file.nodes.map(node => node.id));
    return !failed.has(file.filePath) || ids.size !== file.nodes.length
      || file.dependentFiles?.some(path => !expected.has(path) || path === file.filePath)
      || file.nodes.some(node => node.filePath !== file.filePath || (node.lineRange && node.lineRange[1] < node.lineRange[0]))
      || file.edges.some(edge => !ids.has(edge.source) || !ids.has(edge.target));
  })) ctx.addIssue({ code: "custom", message: "Recovery evidence must describe pending files and valid symbol containment" });
});
