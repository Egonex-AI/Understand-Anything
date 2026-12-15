import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AnalysisFailureSchema, AnalysisReportSchema } from '../../packages/core/dist/schema.js';
import { readJson, assertFileCoverage } from './full-analysis-contract.mjs';

export function readIncrementalFailures(intermediate, plan) {
  const path = join(intermediate, 'incremental-failures.json');
  if (!existsSync(path)) return [];
  const record = readJson(path);
  if (!plan.runId || record.runId !== plan.runId || !Array.isArray(record.failures)) {
    throw new Error('Incremental failures belong to a different analysis run');
  }
  return record.failures.map(value => {
    const failure = AnalysisFailureSchema.parse(value);
    if ('filePath' in failure && !plan.filesToReanalyze.includes(failure.filePath)) {
      throw new Error('Incremental failure must identify a file assigned for analysis');
    }
    if (failure.stage === 'architecture' && !plan.rerunArchitecture) throw new Error('Architecture was not scheduled');
    if (failure.stage === 'tour' && !plan.rerunTour) throw new Error('Tour was not scheduled');
    return failure;
  });
}

export function incrementalAnalysisReport(intermediate, plan, scan, previous, graph) {
  const failures = readIncrementalFailures(intermediate, plan);
  const paths = scan.files.map(file => file.path);
  const pending = previous?.failures.filter(failure =>
    failure.filePath ? paths.includes(failure.filePath) && !plan.filesToReanalyze.includes(failure.filePath)
      : failure.stage === 'architecture' ? !plan.rerunArchitecture
        : failure.stage === 'tour' ? !plan.rerunTour : true,
  ) ?? [];
  const combined = [...pending, ...failures];
  const failed = new Set(combined.flatMap(failure => failure.filePath ? [failure.filePath] : []));
  const report = AnalysisReportSchema.parse({
    version: 1, runId: plan.runId, status: combined.length ? 'partial' : 'complete',
    expectedFiles: paths, completedFiles: paths.filter(path => !failed.has(path)), failures: combined,
  });
  if (graph) {
    assertFileCoverage(graph.nodes, report.completedFiles, 'incremental graph');
    if (graph.nodes.some(node => failed.has(node.filePath))) throw new Error('Failed files must not contribute graph nodes');
    if (report.completedFiles.length === 0) throw new Error('No files completed analysis; previous graph remains published');
  }
  return report;
}
