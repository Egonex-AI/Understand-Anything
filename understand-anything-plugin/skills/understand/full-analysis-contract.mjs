import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIgnoreFilter, resolveUaDir } from '../../packages/core/dist/index.js';
import { AnalysisReportSchema, AnalysisFailureSchema } from '../../packages/core/dist/schema.js';

const wholeFileTypes = new Set(['file', 'config', 'document', 'service', 'pipeline', 'schema', 'resource', 'table', 'endpoint']);
export const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
export const fileDigest = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function pathsFrom(files, label) {
  if (!Array.isArray(files)) throw new Error(`${label}: files must be an array`);
  const paths = files.map(file => file?.path);
  for (const path of paths) {
    if (typeof path !== 'string' || !path || path === '.' || path === '..' || posix.isAbsolute(path) || posix.normalize(path) !== path || path.startsWith('../')) {
      throw new Error(`${label}: invalid project-relative file path ${JSON.stringify(path)}`);
    }
  }
  if (new Set(paths).size !== paths.length) throw new Error(`${label}: duplicate file assignments`);
  return paths;
}

function assertSamePaths(expected, actual, label) {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const missing = expected.filter(path => !actualSet.has(path));
  const extra = actual.filter(path => !expectedSet.has(path));
  if (missing.length || extra.length) {
    throw new Error(`${label}: missing [${missing.join(', ')}]; unexpected [${extra.join(', ')}]`);
  }
}

export function assertFileCoverage(nodes, expected, label) {
  if (!Array.isArray(nodes)) throw new Error(`${label}: nodes must be an array`);
  const covered = nodes.filter(node => wholeFileTypes.has(node?.type)
    && typeof node.filePath === 'string' && node.id === `${node.type}:${node.filePath}`).map(node => node.filePath);
  assertSamePaths(expected, covered, `${label}: whole-file coverage`);
}

export function readFullManifest(projectRoot) {
  const intermediate = join(resolveUaDir(projectRoot), 'intermediate');
  const scan = readJson(join(intermediate, 'scan-result.json'));
  const manifest = readJson(join(intermediate, 'batches.json'));
  const run = readJson(join(intermediate, 'analysis-run.json'));
  if (typeof run.runId !== 'string' || !run.runId || run.manifestDigest !== fileDigest(join(intermediate, 'batches.json'))) {
    throw new Error('Batch manifest does not match the analysis run; rerun compute-batches');
  }
  manifest.runId = run.runId;
  if (scan.failures?.length) throw new Error('Project scan has unresolved failures');
  const files = pathsFrom(scan.files, 'scan-result.json');
  const importFailures = scan.importFailures ?? [];
  if (!Array.isArray(importFailures) || importFailures.some(failure => failure?.stage !== 'file-analyze'
    || !files.includes(failure.path) || typeof failure.message !== 'string' || !failure.message.trim())) {
    throw new Error('Import extraction has invalid or global failures');
  }
  if (files.length === 0 || scan.totalFiles !== files.length) throw new Error('Scan inventory is empty or its file count is inconsistent');
  if (typeof manifest.runId !== 'string' || !manifest.runId) throw new Error('Batch manifest has no run ID; rerun compute-batches');
  if (!Array.isArray(manifest.batches) || manifest.totalBatches !== manifest.batches.length) throw new Error('Batch manifest count is inconsistent');
  const assigned = [];
  const batchIds = new Set();
  for (const batch of manifest.batches) {
    if (!Number.isSafeInteger(batch.batchIndex) || batch.batchIndex < 1 || batchIds.has(batch.batchIndex)) throw new Error('Batch manifest has invalid or duplicate batch indices');
    batchIds.add(batch.batchIndex);
    const batchFiles = pathsFrom(batch.files, `batch ${batch.batchIndex}`);
    if (batchFiles.length === 0) throw new Error(`batch ${batch.batchIndex}: no files assigned`);
    assigned.push(...batchFiles);
  }
  if (new Set(assigned).size !== assigned.length) throw new Error('Batch manifest assigns a file more than once');
  assertSamePaths(files, assigned, 'Batch manifest inventory');
  return { intermediate, scan, manifest, files, batchIds };
}

export function readBatchOutput(intermediate, batch, partCount, failures = []) {
  if (!Array.isArray(failures)) throw new Error('Batch failures must be an array');
  const assigned = pathsFrom(batch.files, `batch ${batch.batchIndex}`);
  const failed = new Set(failures.map(value => {
    const failure = AnalysisFailureSchema.parse(value);
    if (!('filePath' in failure) || !assigned.includes(failure.filePath)) throw new Error('Batch failure must identify an assigned file');
    return failure.filePath;
  }));
  const completed = assigned.filter(path => !failed.has(path));
  if (!Number.isSafeInteger(partCount) || partCount < 0 || (partCount === 0 && completed.length > 0)) throw new Error(`batch ${batch.batchIndex}: invalid part count`);
  const prefix = `batch-${batch.batchIndex}`;
  const present = readdirSync(intermediate).filter(name => name === `${prefix}.json` || name.startsWith(`${prefix}-part-`));
  if (partCount > present.length) {
    const existing = new Set(present);
    let missingPart = 1;
    while (existing.has(`${prefix}-part-${missingPart}.json`)) missingPart += 1;
    throw new Error(`batch ${batch.batchIndex}: output parts: missing [${prefix}-part-${missingPart}.json]; expected ${partCount}, found ${present.length}`);
  }
  const names = partCount === 1 && present.includes(`${prefix}.json`)
    ? [`${prefix}.json`]
    : Array.from({ length: partCount }, (_, index) => `${prefix}-part-${index + 1}.json`);
  assertSamePaths(names, present, `batch ${batch.batchIndex}: output parts`);
  const nodes = [];
  const parts = names.map(name => {
    const path = join(intermediate, name);
    const output = readJson(path);
    if (!Array.isArray(output.nodes) || !Array.isArray(output.edges)) throw new Error(`${name}: nodes and edges must be arrays`);
    nodes.push(...output.nodes);
    return { name, sha256: fileDigest(path) };
  });
  assertFileCoverage(nodes, completed, prefix);
  if (nodes.some(node => failed.has(node.filePath))) throw new Error(`${prefix}: failed files must not contribute graph nodes`);
  return parts;
}

export function readPhaseFailures(intermediate, runId) {
  const path = join(intermediate, 'phase-failures.json');
  if (!existsSync(path)) return [];
  const record = readJson(path);
  if (record.runId !== runId || !Array.isArray(record.failures)) throw new Error('Phase failures belong to a different analysis run');
  return record.failures.map(value => {
    const failure = AnalysisFailureSchema.parse(value);
    if ('filePath' in failure) throw new Error('Phase failures must identify a graph-wide phase');
    return failure;
  });
}

export function validateFullAnalysis(projectRoot, graph) {
  const input = readFullManifest(projectRoot);
  const { intermediate, manifest, batchIds, files } = input;
  const failures = [];
  for (const name of readdirSync(intermediate).filter(name => name.startsWith('batch-') && name.endsWith('.json'))) {
    const match = /^batch-([1-9]\d*)(?:-part-[1-9]\d*|\.complete)?\.json$/.exec(name);
    if (!match || !batchIds.has(Number(match[1]))) throw new Error(`Unexpected batch output: ${name}`);
  }
  for (const batch of manifest.batches) {
    const receipt = readJson(join(intermediate, `batch-${batch.batchIndex}.complete.json`));
    if (receipt.runId !== manifest.runId || receipt.batchIndex !== batch.batchIndex) throw new Error(`batch ${batch.batchIndex}: completion receipt belongs to a different run`);
    const parts = readBatchOutput(intermediate, batch, receipt.partCount, receipt.failures);
    const unreported = (input.scan.importFailures ?? []).filter(failure =>
      batch.files.some(file => file.path === failure.path)
      && !(receipt.failures ?? []).some(item => item.filePath === failure.path
        && item.stage === 'structure' && item.message.trim() === failure.message.trim()));
    if (unreported.length) throw new Error(`batch ${batch.batchIndex}: import parser failures require explicit failed-file coverage with the original structure error`);
    if (JSON.stringify(parts) !== JSON.stringify(receipt.parts)) throw new Error(`batch ${batch.batchIndex}: output changed after completion`);
    failures.push(...(receipt.failures ?? []));
  }
  failures.push(...readPhaseFailures(intermediate, manifest.runId));
  const failedFiles = new Set(failures.flatMap(failure => failure.filePath ? [failure.filePath] : []));
  const completedFiles = files.filter(path => !failedFiles.has(path));
  const analysis = AnalysisReportSchema.parse({
    version: 1, runId: manifest.runId, status: failures.length ? 'partial' : 'complete',
    expectedFiles: files, completedFiles, failures,
  });
  if (graph !== undefined) {
    assertFileCoverage(graph.nodes, completedFiles, 'assembled graph');
    if (graph.nodes.some(node => failedFiles.has(node.filePath))) throw new Error('Failed files must not contribute graph nodes');
  }
  return { ...input, analysis };
}

export function verifySourceSnapshot(projectRoot, scan, commit, { allowAdvancedHead = false } = {}) {
  if (typeof scan.contentDigest !== 'string' || !Array.isArray(scan.excludePatterns) || scan.excludeAnalysisData !== true) {
    throw new Error('Scan snapshot is incomplete; rerun project-scanner with --exclude-analysis-data');
  }
  const verificationPath = join(resolveUaDir(projectRoot), 'intermediate', 'publication-scan.json');
  const scanArgs = [join(dirname(fileURLToPath(import.meta.url)), 'scan-project.mjs'), projectRoot, verificationPath, '--exclude-analysis-data'];
  if (scan.excludePatterns.length) scanArgs.push('--exclude', scan.excludePatterns.join(','));
  execFileSync(process.execPath, scanArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  const currentScan = readJson(verificationPath);
  if (currentScan.failures.length || currentScan.contentDigest !== scan.contentDigest) {
    throw new Error('Source inventory changed since analysis; graph baseline not published');
  }
  assertSamePaths(pathsFrom(currentScan.files, 'publication scan'), pathsFrom(scan.files, 'analysis scan'), 'Scan inventory');
  if (commit) {
    const git = args => execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8' });
    if (!allowAdvancedHead && git(['rev-parse', 'HEAD']).trim() !== commit) {
      throw new Error('Graph commit no longer matches HEAD; rerun analysis');
    }
    const ignore = createIgnoreFilter(projectRoot, scan.excludePatterns);
    const dirty = new Set([
      ...git(['diff', 'HEAD', '--name-only', '-z', '--relative', '--', '.']).split('\0'),
      ...git(['ls-files', '--others', '--exclude-standard', '-z', '--', '.']).split('\0'),
    ].filter(path => path && !['.ua', '.understand-anything'].includes(path.split('/')[0])
      && (['.gitignore', '.understandignore'].includes(path.split('/').at(-1)) || !ignore.isIgnored(path))));
    if (dirty.size) throw new Error(`Working tree has relevant uncommitted changes: ${[...dirty].join(', ')}; graph baseline not published`);
  }
  return pathsFrom(currentScan.files, 'publication scan');
}
