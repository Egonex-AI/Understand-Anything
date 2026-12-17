import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AnalysisFailureSchema, AnalysisReportSchema } from '../../packages/core/dist/schema.js';
import { readJson, assertFileCoverage } from './full-analysis-contract.mjs';

export function readIncrementalFailures(intermediate, plan) {
  const path = join(intermediate, 'incremental-failures.json');
  if (!existsSync(path)) {
    if (plan.preparedFailures?.length) throw new Error('Prepared parser failures must remain recorded for this run');
    return [];
  }
  const record = readJson(path);
  if (!plan.runId || record.runId !== plan.runId || !Array.isArray(record.failures)) {
    throw new Error('Incremental failures belong to a different analysis run');
  }
  const failures = record.failures.map(value => {
    const failure = AnalysisFailureSchema.parse(value);
    if ('filePath' in failure && !plan.filesToReanalyze.includes(failure.filePath)) {
      throw new Error('Incremental failure must identify a file assigned for analysis');
    }
    if (failure.stage === 'architecture' && !plan.rerunArchitecture) throw new Error('Architecture was not scheduled');
    if (failure.stage === 'tour' && !plan.rerunTour) throw new Error('Tour was not scheduled');
    return failure;
  });
  for (const value of plan.preparedFailures ?? []) {
    const prepared = AnalysisFailureSchema.parse(value);
    if (!failures.some(failure => failure.stage === prepared.stage && failure.filePath === prepared.filePath
      && failure.message === prepared.message)) throw new Error('Prepared parser failures must retain their original stage and message');
  }
  return failures;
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
  const baseline = readJson(join(intermediate, 'incremental-symbol-baseline.json'));
  if (baseline.baseCommit !== plan.baseCommit || baseline.headCommit !== plan.headCommit) throw new Error('Recovery evidence does not match the analysis plan');
  const recovery = [...failed].map(filePath => {
    const file = baseline.files.find(file => file.filePath === filePath) ?? previous?.recovery?.find(file => file.filePath === filePath);
    if (!file) throw new Error(`Missing recovery evidence for ${filePath}`);
    const nodes = file.nodes.filter(node => ['class', 'function'].includes(node.type))
      .map(({ id, type, name, filePath, lineRange }) => ({ id, type, name, filePath, ...(lineRange ? { lineRange } : {}) }));
    const ids = new Set(nodes.map(node => node.id));
    return {
      filePath, sourceCommit: file.sourceCommit ?? plan.baseCommit, nodes,
      dependentFiles: (file.dependentFiles ?? []).filter(path => paths.includes(path)),
      edges: file.edges.filter(edge => edge.type === 'contains' && ids.has(edge.source) && ids.has(edge.target))
        .map(({ source, target, type }) => ({ source, target, type })),
    };
  });
  const report = AnalysisReportSchema.parse({
    version: 1, runId: plan.runId, status: combined.length ? 'partial' : 'complete',
    expectedFiles: paths, completedFiles: paths.filter(path => !failed.has(path)), failures: combined,
    ...(recovery.length ? { recovery } : {}),
  });
  if (graph) {
    assertFileCoverage(graph.nodes, report.completedFiles, 'incremental graph');
    if (graph.nodes.some(node => failed.has(node.filePath))) throw new Error('Failed files must not contribute graph nodes');
    if (report.completedFiles.length === 0) throw new Error('No files completed analysis; previous graph remains published');
  }
  return report;
}
