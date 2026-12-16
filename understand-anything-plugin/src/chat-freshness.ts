import { getGraphFreshnessBatch, type KnowledgeGraph, type GraphFreshnessResult } from "@understand-anything/core";

/** Shared by the Node MCP and CLI entry points before slicing graph line ranges. */
export async function getChatFreshness(projectRoot: string, graph: KnowledgeGraph, refreshCommand = "/understand"): Promise<{
  freshness: GraphFreshnessResult;
  excludeFiles: ReadonlySet<string>;
  warning: string;
}> {
  const { knowledge: freshness } = await getGraphFreshnessBatch(projectRoot, {
    knowledge: { graphCommitHash: graph.project.gitCommitHash, lastAnalyzedAt: graph.project.analyzedAt },
  });
  // Unknown freshness cannot establish that any stored source line range is current.
  const excluded = freshness.status === "unknown"
    ? graph.nodes.flatMap((node) => node.filePath ? [node.filePath] : [])
    : freshness.changedFiles;
  const excludeFiles = new Set(excluded);
  for (const recovery of graph.analysis?.recovery ?? []) excludeFiles.add(recovery.filePath);
  if (freshness.status === "fresh") return { freshness, excludeFiles, warning: "" };
  const summary = freshness.status === "unknown"
    ? `unknown (${freshness.reason}); source snippets omitted`
    : `${freshness.status} — ${freshness.changedFileCount} changed file(s): ${freshness.changedFiles.slice(0, 10).join(", ")}${freshness.changedFileCount > 10 ? " (additional files omitted)" : ""}`;
  return {
    freshness, excludeFiles,
    warning: `> **Graph freshness: ${summary}.** Graph-derived context may omit recent changes. Re-run ${refreshCommand} to refresh.\n\n`,
  };
}
