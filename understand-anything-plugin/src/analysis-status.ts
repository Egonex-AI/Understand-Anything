import type { KnowledgeGraph } from "@understand-anything/core";

export function analysisSummary(graph: KnowledgeGraph): string {
  const report = graph.analysis;
  if (!report) return '**Analysis completeness:** unknown (this graph has no completion report).';
  const lines = [`**Analysis completeness:** ${report.status}; ${report.completedFiles.length}/${report.expectedFiles.length} files completed.`];
  for (const failure of report.failures) {
    lines.push(`- ${failure.stage}${failure.filePath ? ` (${failure.filePath})` : ''}: ${failure.message}`);
  }
  if (report.status === 'partial') lines.push('Run /understand again to retry pending files and phases. Missing graph entries are not evidence that the corresponding code does not exist.');
  return lines.join('\n');
}

export function analysisWarning(graph: KnowledgeGraph): string {
  return graph.analysis?.status === 'complete' ? '' : `${analysisSummary(graph)}\n\n`;
}
