import { z } from "zod";

const relativePath = z.string().min(1).refine(path =>
  !path.includes("\\") && !path.includes("\0") && !/^[A-Za-z]:/.test(path)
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
});
