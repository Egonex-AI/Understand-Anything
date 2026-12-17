import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertPublicationComplete, resolveUaDir, validateGraph } from '../../packages/core/dist/index.js';
import { assertFileCoverage, readJson, validateFullAnalysis, verifySourceSnapshot } from './full-analysis-contract.mjs';

const [argument, mode] = process.argv.slice(2);
if (!argument || !['full', 'published'].includes(mode) || process.argv.length !== 4) {
  throw new Error('Usage: node validate-review.mjs <projectRoot> <full|published>');
}
const root = realpathSync(argument);
const uaDir = resolveUaDir(root);
assertPublicationComplete(uaDir);
const intermediate = join(uaDir, 'intermediate');
const candidate = readJson(join(intermediate, 'assembled-graph.json'));
const scan = readJson(join(intermediate, 'scan-result.json'));
let analysis;
if (mode === 'full') {
  analysis = validateFullAnalysis(root, candidate).analysis;
} else {
  const previous = readJson(join(uaDir, 'knowledge-graph.json'));
  const validation = validateGraph(previous);
  if (!validation.success || validation.issues.length) throw new Error('Published graph is invalid');
  if (candidate.project?.gitCommitHash !== previous.project.gitCommitHash
    || JSON.stringify(candidate.analysis) !== JSON.stringify(validation.data.analysis)) {
    throw new Error('Review candidate must preserve the published commit and analysis report');
  }
  analysis = validation.data.analysis;
}
const inventory = verifySourceSnapshot(root, scan, candidate.project?.gitCommitHash, { allowAdvancedHead: mode === 'published' });
const completed = analysis?.completedFiles ?? inventory;
if (!completed.length) throw new Error('No files completed analysis');
if (analysis && JSON.stringify([...analysis.expectedFiles].sort()) !== JSON.stringify([...inventory].sort())) {
  throw new Error('Review inventory does not match the analysis report');
}
assertFileCoverage(candidate.nodes, completed, 'review candidate');
const failedFiles = new Set(analysis?.failures.flatMap(failure => failure.filePath ? [failure.filePath] : []) ?? []);
if (candidate.nodes.some(node => failedFiles.has(node.filePath))) throw new Error('Failed files must not contribute graph nodes');
if (analysis) candidate.analysis = analysis;
const validation = validateGraph(candidate);
if (!validation.success || validation.issues.length) {
  throw new Error(`Review graph validation failed: ${validation.fatal ?? validation.issues.map(issue => issue.message).join('; ')}`);
}
const graph = validation.data;
const failedPhases = new Set(analysis?.failures.filter(failure => !failure.filePath).map(failure => failure.stage) ?? []);
const issues = [];
const warnings = [];
const domain = graph.nodes.some(node => ['domain', 'flow', 'step'].includes(node.type));
if (!graph.layers.length && !domain && !failedPhases.has('architecture')) issues.push('Architecture layers are missing without a recorded failure');
if (!graph.tour.length && !domain && !failedPhases.has('tour')) issues.push('Tour is missing without a recorded failure');
for (const [phase, entries] of [['architecture', graph.layers], ['tour', graph.tour]]) {
  if (failedPhases.has(phase) && entries.length) issues.push(`Failed ${phase} must not contribute output`);
}
if (graph.layers.length) {
  const assignments = new Map();
  for (const layer of graph.layers) {
    for (const id of layer.nodeIds) assignments.set(id, (assignments.get(id) ?? 0) + 1);
  }
  for (const node of graph.nodes.filter(node => node.filePath && node.id === `${node.type}:${node.filePath}`)) {
    if (assignments.get(node.id) !== 1) issues.push(`File node '${node.id}' must appear in exactly one layer`);
  }
}
if (!graph.edges.length) warnings.push('No relationships among completed nodes');
const report = {
  scriptCompleted: true, runId: analysis?.runId ?? graph.project.gitCommitHash,
  analysis, issues, warnings,
  stats: { totalNodes: graph.nodes.length, totalEdges: graph.edges.length, totalLayers: graph.layers.length, tourSteps: graph.tour.length },
};
writeFileSync(join(intermediate, 'review-validation.json'), JSON.stringify(report, null, 2));
if (issues.length) throw new Error(issues.join('; '));
writeFileSync(join(intermediate, 'assembled-graph.json'), JSON.stringify(graph, null, 2));
process.stdout.write(`Review validation passed (${analysis?.status ?? 'legacy'}): ${completed.length}/${inventory.length} files\n`);
