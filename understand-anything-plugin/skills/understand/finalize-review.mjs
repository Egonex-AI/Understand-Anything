import { readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { contentHash, FINGERPRINT_ANALYSIS_POLICY, recoverAnalysisPublication, resolveUaDir, validateGraph } from '../../packages/core/dist/index.js';
import { assertFileCoverage, readJson, verifySourceSnapshot } from './full-analysis-contract.mjs';

const [argument, flag, failureMessage] = process.argv.slice(2);
if (!argument || (process.argv.length !== 3 && !(process.argv.length === 5 && flag === '--failure' && failureMessage?.trim()))) throw new Error('Usage: node finalize-review.mjs <projectRoot> [--failure <message>]');
const root = realpathSync(argument);
const uaDir = resolveUaDir(root);
recoverAnalysisPublication(uaDir);
const intermediate = join(uaDir, 'intermediate');
const previous = readJson(join(uaDir, 'knowledge-graph.json'));
const fingerprints = readJson(join(uaDir, 'fingerprints.json'));
if (fingerprints.analysisPolicy !== FINGERPRINT_ANALYSIS_POLICY) {
  throw new Error('Fingerprint analysis policy requires a full rebuild before review publication');
}
const candidate = failureMessage ? previous : readJson(join(intermediate, 'assembled-graph.json'));
const validation = validateGraph(candidate);
if (!validation.success || validation.issues.length > 0) {
  throw new Error(`Reviewed graph validation failed: ${validation.fatal ?? validation.issues.map(issue => issue.message).join('; ')}`);
}
const graph = validation.data;
if (JSON.stringify(graph.analysis) !== JSON.stringify(previous.analysis)) {
  throw new Error('Review must preserve the published analysis report; retry analysis to resolve failures');
}
const commit = previous.project.gitCommitHash;
if (graph.project.gitCommitHash !== commit || fingerprints.gitCommitHash !== commit) {
  throw new Error('Reviewed graph does not match the published analysis baseline');
}
const scan = readJson(join(intermediate, 'scan-result.json'));
const inventory = verifySourceSnapshot(root, scan, commit, { allowAdvancedHead: true });
const files = previous.analysis?.completedFiles ?? inventory;
if (previous.analysis && JSON.stringify([...previous.analysis.expectedFiles].sort()) !== JSON.stringify([...inventory].sort())) {
  throw new Error('Reviewed analysis inventory does not match the current source');
}
assertFileCoverage(graph.nodes, files, 'reviewed graph');
const failed = new Set(previous.analysis?.failures.flatMap(failure => failure.filePath ? [failure.filePath] : []) ?? []);
if (graph.nodes.some(node => failed.has(node.filePath))) throw new Error('Review cannot introduce nodes for failed files');
if (Object.keys(fingerprints.files).length !== files.length) throw new Error('Published fingerprint inventory is incomplete');
for (const path of files) {
  if (fingerprints.files[path]?.contentHash !== contentHash(readFileSync(join(root, path)))) {
    throw new Error(`Published fingerprint does not match source: ${path}`);
  }
}
if (failureMessage && !graph.analysis) {
  graph.analysis = { version: 1, runId: randomUUID(), status: 'partial', expectedFiles: inventory, completedFiles: files, failures: [] };
}
if (graph.analysis) {
  graph.analysis.failures = graph.analysis.failures.filter(failure => failure.stage !== 'review');
  if (failureMessage) graph.analysis.failures.push({ stage: 'review', message: failureMessage.trim() });
  graph.analysis.status = graph.analysis.failures.length ? 'partial' : 'complete';
}
// 复核只更新图谱，已发布的分析基线保持不变。
verifySourceSnapshot(root, scan, commit, { allowAdvancedHead: true });
const staged = join(intermediate, `knowledge-graph.review-${process.pid}.json`);
writeFileSync(staged, JSON.stringify(graph, null, 2));
renameSync(staged, join(uaDir, 'knowledge-graph.json'));
process.stdout.write(`Reviewed graph finalized: ${files.length} files\n`);
