#!/usr/bin/env node
/**
 * Prepare a deterministic incremental /understand update.
 *
 * Usage:
 *   node prepare-incremental.mjs <projectRoot> <baseCommit>
 *     [--exclude <comma-separated-patterns>]
 *
 * Writes under <UA_DIR>/intermediate:
 *   - incremental-plan.json
 *   - changed-files.json
 *   - fingerprint-patch.json
 *   - incremental-baseline.json (retry-safe copy of the pre-update scan)
 *   - incremental-symbol-baseline.json (old nodes for reanalyzed files, and
 *     old edges into them from files that are not reanalyzed)
 *   - batch-existing.json (PARTIAL/ARCHITECTURE only)
 *
 * It also atomically refreshes scan-result.json (except for a commit whose
 * only changes are generated analysis artifacts). All git subprocess
 * arguments are parameterized and all path lists use Git's NUL-delimited
 * format so spaces, renames, and non-ASCII filenames round-trip safely.
 */

import { createRequire } from 'node:module';
import { dirname, basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { AnalysisReportSchema } from '../../packages/core/dist/schema.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, '../..');
const require = createRequire(resolve(pluginRoot, 'package.json'));

let core;
try {
  core = await import(pathToFileURL(require.resolve('@understand-anything/core')).href);
} catch {
  core = await import(pathToFileURL(resolve(pluginRoot, 'packages/core/dist/index.js')).href);
}

const {
  TreeSitterPlugin,
  PluginRegistry,
  builtinLanguageConfigs,
  registerAllParsers,
  buildFingerprintStore,
  FINGERPRINT_ANALYSIS_POLICY,
  compareFingerprints,
  classifyUpdate,
  createIgnoreFilter,
  resolveUaDir,
  recoverAnalysisPublication,
} = core;

const SCAN_SCRIPT = join(__dirname, 'scan-project.mjs');
const IMPORT_SCRIPT = join(__dirname, 'extract-import-map.mjs');
const GENERATED_ROOTS = new Set(['.ua', '.understand-anything']);
const WHOLE_FILE_TYPES = new Set([
  'file',
  'config',
  'document',
  'service',
  'pipeline',
  'schema',
  'resource',
]);

function comparePaths(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function sorted(values) {
  return [...new Set(values)].sort(comparePaths);
}

function normalizeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || isAbsolute(value)) return null;
  const platformPath = process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
  const posix = platformPath.replace(/^\.\//, '');
  if (!posix || posix.split('/').some(part => part === '..')) return null;
  return posix;
}

function isGeneratedArtifact(path) {
  return GENERATED_ROOTS.has(path.split('/')[0]);
}

function isImportResolverConfig(path) {
  const name = path.split('/').at(-1);
  return name === 'tsconfig.json'
    || name === 'go.mod'
    || name === 'composer.json'
    || name === 'Package.swift';
}

function readJson(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    throw new Error(`Could not parse ${path}: ${error.message}`);
  }
}

function atomicWriteJson(path, value) {
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
  renameSync(tempPath, path);
}

function clearIncrementalScratch(intermediateDir) {
  const exactNames = new Set([
    'assembled-graph.json',
    'batch-existing.json',
    'batches.json',
    'layers.json',
    'tour.json',
    'code-lessons.json',
    'code-lessons.normalized.json',
    'incremental-symbol-report.json',
    'incremental-edge-candidates.json',
    'incremental-failures.json',
    'phase-failures.json',
    'analysis-run.json',
  ]);
  for (const name of readdirSync(intermediateDir)) {
    if (exactNames.has(name) || /^batch-\d+(?:-part-\d+|\.complete)?\.json$/.test(name)) {
      unlinkSync(join(intermediateDir, name));
    }
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: 'utf-8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const detail = result.stderr?.trim() || result.stdout?.trim() || `exit ${result.status}`;
    throw new Error(`${command} failed: ${detail}`);
  }
  if (result.stderr) process.stderr.write(result.stderr);
  return result.stdout;
}

function resolveCommit(projectRoot, value) {
  return run(
    'git',
    ['rev-parse', '--verify', '--end-of-options', `${value}^{commit}`],
    { cwd: projectRoot },
  ).trim();
}

function parseNameStatusZ(output) {
  if (!output) return [];
  const fields = output.split('\0');
  if (fields.at(-1) === '') fields.pop();
  const changes = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    if (!status) continue;
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const oldPath = normalizeRelativePath(fields[i++]);
      const newPath = normalizeRelativePath(fields[i++]);
      if (!oldPath || !newPath) throw new Error(`Invalid ${kind} path in git diff`);
      changes.push({ status, oldPath, newPath });
    } else {
      const path = normalizeRelativePath(fields[i++]);
      if (!path) throw new Error(`Invalid path in git diff for status ${status}`);
      changes.push({ status, path });
    }
  }
  return changes;
}

function pathsFromChanges(changes) {
  const paths = [];
  for (const change of changes) {
    if (change.path) paths.push(change.path);
    if (change.oldPath) paths.push(change.oldPath);
    if (change.newPath) paths.push(change.newPath);
  }
  return sorted(paths);
}

function parseNulPaths(output) {
  return output
    .split('\0')
    .map(normalizeRelativePath)
    .filter(Boolean);
}

function relevantWorktreeChanges(projectRoot, excludePatterns) {
  const paths = sorted([
    ...parseNulPaths(run(
      'git',
      ['diff', '--cached', '--name-only', '-z', '--relative', '--', '.'],
      { cwd: projectRoot },
    )),
    ...parseNulPaths(run(
      'git',
      ['diff', '--name-only', '-z', '--relative', '--', '.'],
      { cwd: projectRoot },
    )),
    ...parseNulPaths(run(
      'git',
      ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'],
      { cwd: projectRoot },
    )),
  ]);
  const ignoreFilter = createIgnoreFilter(projectRoot, excludePatterns);
  return paths.filter(path => {
    if (isGeneratedArtifact(path)) return false;
    const name = path.split('/').at(-1);
    // These control which files the live scanner can see, so a dirty version
    // is relevant even though the control file itself is not analyzed.
    if (name === '.gitignore' || name === '.understandignore') return true;
    return !ignoreFilter.isIgnored(path);
  });
}

function isTrackedSymlink(projectRoot, filePath) {
  try {
    return lstatSync(join(projectRoot, filePath)).isSymbolicLink();
  } catch {
    return false;
  }
}

function normalizeFingerprintStore(raw, baseCommit) {
  if (raw && raw.files && typeof raw.files === 'object' && !Array.isArray(raw.files)) {
    return raw;
  }
  // Compatibility with the early auto-update prompt, which wrote a bare
  // path -> fingerprint dictionary instead of FingerprintStore.
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      version: '1.0.0',
      gitCommitHash: baseCommit,
      generatedAt: new Date(0).toISOString(),
      files: raw,
    };
  }
  return {
    version: '1.0.0',
    gitCommitHash: baseCommit,
    generatedAt: new Date(0).toISOString(),
    files: {},
  };
}

function inventoryFrom(scan, graph, fingerprints) {
  const paths = [];
  for (const file of scan?.files ?? []) paths.push(file?.path);
  for (const node of graph?.nodes ?? []) paths.push(node?.filePath);
  paths.push(...Object.keys(fingerprints.files ?? {}));
  return sorted(
    paths
      .map(normalizeRelativePath)
      .filter(path => path && !isGeneratedArtifact(path)),
  );
}

function contentOnlyFingerprint(filePath) {
  const bytes = readFileSync(filePath.absolutePath);
  const content = bytes.toString('utf8');
  const contentHash = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  return {
    filePath: filePath.relativePath,
    contentHash,
    functions: [],
    classes: [],
    imports: [],
    exports: [],
    totalLines: content.split('\n').length,
    hasStructuralAnalysis: false,
  };
}

async function buildCurrentFingerprints(projectRoot, paths, headCommit) {
  if (paths.length === 0) {
    return {
      version: '1.0.0',
      gitCommitHash: headCommit,
      generatedAt: new Date().toISOString(),
      files: {},
    };
  }

  try {
    const tsConfigs = builtinLanguageConfigs.filter(config => config.treeSitter);
    const treeSitter = new TreeSitterPlugin(tsConfigs);
    await treeSitter.init();
    const registry = new PluginRegistry();
    registry.register(treeSitter);
    registerAllParsers(registry);
    const structuralFingerprintLanguages = new Set(tsConfigs.map(config => config.id));
    return buildFingerprintStore(projectRoot, paths, registry, headCommit, {
      structuralFingerprintLanguages,
    });
  } catch (error) {
    process.stderr.write(
      `Warning: prepare-incremental: structural parser initialization failed ` +
      `(${error.message}); changed files will be classified conservatively\n`,
    );
    const files = {};
    for (const relativePath of paths) {
      files[relativePath] = contentOnlyFingerprint({
        relativePath,
        absolutePath: join(projectRoot, relativePath),
      });
    }
    return {
      version: '1.0.0',
      gitCommitHash: headCommit,
      generatedAt: new Date().toISOString(),
      files,
    };
  }
}

function analyzeInventoryChanges({
  currentChangedPaths,
  currentFingerprints,
  oldFingerprints,
  oldInventory,
  deletedFiles,
}) {
  const oldInventorySet = new Set(oldInventory);
  const fileChanges = [];
  const newFiles = [];
  const structurallyChangedFiles = [];
  const contentChangedFiles = [];
  const unchangedFiles = [];

  for (const filePath of currentChangedPaths) {
    const current = currentFingerprints.files[filePath];
    if (!current) {
      throw new Error(`File disappeared while preparing incremental update: ${filePath}`);
    }
    const previous = oldFingerprints.files[filePath];
    if (!oldInventorySet.has(filePath)) {
      newFiles.push(filePath);
      fileChanges.push({ filePath, changeLevel: 'STRUCTURAL', details: ['new file'] });
      continue;
    }
    if (!previous) {
      structurallyChangedFiles.push(filePath);
      fileChanges.push({
        filePath,
        changeLevel: 'STRUCTURAL',
        details: ['no fingerprint baseline — conservative classification'],
      });
      continue;
    }
    const result = compareFingerprints(previous, current);
    fileChanges.push(result);
    if (result.changeLevel === 'STRUCTURAL') structurallyChangedFiles.push(filePath);
    else if (result.changeLevel === 'CONTENT') contentChangedFiles.push(filePath);
    else unchangedFiles.push(filePath);
  }

  for (const filePath of deletedFiles) {
    fileChanges.push({ filePath, changeLevel: 'STRUCTURAL', details: ['file deleted or ignored'] });
  }

  return {
    fileChanges,
    newFiles: sorted(newFiles),
    deletedFiles: sorted(deletedFiles),
    structurallyChangedFiles: sorted(structurallyChangedFiles),
    contentChangedFiles: sorted(contentChangedFiles),
    unchangedFiles: sorted(unchangedFiles),
  };
}

function runScan(projectRoot, outputPath, excludePatterns) {
  const args = [SCAN_SCRIPT, projectRoot, outputPath, '--exclude-analysis-data'];
  if (excludePatterns.length > 0) args.push('--exclude', excludePatterns.join(','));
  run(process.execPath, args);
  return readJson(outputPath);
}

function refreshImportMap({ projectRoot, intermediateDir, previousScan, currentScan, analysisPaths }) {
  const inputPath = join(intermediateDir, 'incremental-import-input.json');
  const outputPath = join(intermediateDir, 'incremental-import-output.json');
  atomicWriteJson(inputPath, {
    projectRoot,
    files: currentScan.files,
    analysisPaths,
  });
  run(process.execPath, [IMPORT_SCRIPT, inputPath, outputPath]);
  const extraction = readJson(outputPath);
  const failures = Array.isArray(extraction?.failures) ? extraction.failures : [];
  const currentPaths = new Set(currentScan.files.map(file => file.path));
  const fatalFailures = failures.filter(failure => failure.stage !== 'file-analyze' || !currentPaths.has(failure.path));
  if (fatalFailures.length > 0) {
    const preview = fatalFailures
      .slice(0, 5)
      .map(failure => `${failure.path ?? '<global>'} (${failure.stage})`)
      .join(', ');
    const suffix = fatalFailures.length > 5 ? ` (+${fatalFailures.length - 5} more)` : '';
    throw new Error(`Import extraction reported failures: ${preview}${suffix}`);
  }
  const selective = extraction?.importMap ?? {};
  const importMap = {};
  for (const file of currentScan.files) {
    const path = file.path;
    const candidate = Object.hasOwn(selective, path)
      ? selective[path]
      : previousScan?.importMap?.[path];
    importMap[path] = Array.isArray(candidate)
      ? sorted(candidate.filter(target => typeof target === 'string' && currentPaths.has(target)))
      : [];
  }
  return {
    importMap,
    failures: failures.map(failure => ({ stage: 'structure', filePath: failure.path, message: `Import extraction: ${failure.message}`.trim() })),
  };
}

function pruneExistingGraph(graph, pathsToReplace, importPathsToRefresh = new Set()) {
  const removedNodeIds = new Set();
  const refreshedImportSourceIds = new Set();
  const nodes = [];
  for (const node of graph?.nodes ?? []) {
    const path = normalizeRelativePath(node?.filePath);
    if (path && pathsToReplace.has(path)) removedNodeIds.add(node.id);
    else {
      nodes.push(node);
      if (
        path
        && importPathsToRefresh.has(path)
        && WHOLE_FILE_TYPES.has(node.type)
        && node.id === `${node.type}:${path}`
      ) {
        refreshedImportSourceIds.add(node.id);
      }
    }
  }
  const retainedIds = new Set(nodes.map(node => node.id));
  const edges = (graph?.edges ?? []).filter(
    edge =>
      !removedNodeIds.has(edge.source)
      && !removedNodeIds.has(edge.target)
      && !(edge.type === 'imports' && refreshedImportSourceIds.has(edge.source))
      && retainedIds.has(edge.source)
      && retainedIds.has(edge.target),
  );
  return { nodes, edges };
}

function parseArgs(argv) {
  const positionals = [];
  const excludePatterns = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--exclude') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--exclude requires patterns');
      excludePatterns.push(...value.split(',').map(item => item.trim()).filter(Boolean));
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length !== 2) {
    throw new Error(
      'Usage: node prepare-incremental.mjs <projectRoot> <baseCommit> [--exclude <patterns>]',
    );
  }
  return { projectRoot: positionals[0], baseCommit: positionals[1], excludePatterns };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const projectRoot = realpathSync(args.projectRoot);
  const uaDir = resolveUaDir(projectRoot);
  recoverAnalysisPublication(uaDir);
  const intermediateDir = join(uaDir, 'intermediate');
  mkdirSync(intermediateDir, { recursive: true });

  const baseCommit = resolveCommit(projectRoot, args.baseCommit);
  const headCommit = resolveCommit(projectRoot, 'HEAD');
  const dirtyPaths = relevantWorktreeChanges(projectRoot, args.excludePatterns);
  if (dirtyPaths.length > 0) {
    const preview = dirtyPaths.slice(0, 10).join(', ');
    const suffix = dirtyPaths.length > 10 ? ` (+${dirtyPaths.length - 10} more)` : '';
    throw new Error(
      `Working tree has relevant uncommitted changes: ${preview}${suffix}. ` +
      `Commit or stash them before incremental analysis so the HEAD baseline remains reproducible.`,
    );
  }
  const changes = parseNameStatusZ(
    run(
      'git',
      ['diff', '--name-status', '-z', '--relative', baseCommit, headCommit, '--', '.'],
      { cwd: projectRoot },
    ),
  );
  const diffPaths = pathsFromChanges(changes);

  const scanPath = join(intermediateDir, 'scan-result.json');
  const oldScan = readJson(scanPath, {});
  const graph = readJson(join(uaDir, 'knowledge-graph.json'), {});
  const previousAnalysis = graph.analysis === undefined ? undefined : AnalysisReportSchema.parse(graph.analysis);
  const oldFingerprints = normalizeFingerprintStore(
    readJson(join(uaDir, 'fingerprints.json'), null),
    baseCommit,
  );
  const baselineSnapshotPath = join(intermediateDir, 'incremental-baseline.json');
  const existingSnapshot = readJson(baselineSnapshotPath, null);
  const baselineScan = existingSnapshot?.baseCommit === baseCommit
    ? existingSnapshot.scan
    : oldScan;
  const baselineGraph = existingSnapshot?.baseCommit === baseCommit && existingSnapshot.graph
    ? existingSnapshot.graph
    : graph;
  if (!Array.isArray(baselineGraph.nodes) || !Array.isArray(baselineGraph.edges)) {
    throw new Error('A valid previous graph is required for incremental symbol protection');
  }
  if (existingSnapshot?.baseCommit !== baseCommit || !existingSnapshot.graph) {
    if (graph?.project?.gitCommitHash && graph.project.gitCommitHash !== baseCommit) {
      throw new Error('Previous graph commit does not match the requested base and no symbol baseline exists; cannot safely retry');
    }
    atomicWriteJson(baselineSnapshotPath, { baseCommit, scan: baselineScan, graph: baselineGraph });
  }
  // A failed prior attempt can leave complete or split analyzer batches behind.
  // Remove only known internal scratch names before planning the retry so the
  // merge cannot resurrect deleted nodes from stale output.
  clearIncrementalScratch(intermediateDir);

  const currentScanPath = join(intermediateDir, 'current-scan.json');
  const currentScan = runScan(projectRoot, currentScanPath, args.excludePatterns);
  const scanFailures = Array.isArray(currentScan?.failures) ? currentScan.failures : [];
  if (scanFailures.length > 0) {
    const preview = scanFailures
      .slice(0, 5)
      .map(failure => `${failure.path ?? '<global>'} (${failure.stage})`)
      .join(', ');
    const suffix = scanFailures.length > 5 ? ` (+${scanFailures.length - 5} more)` : '';
    throw new Error(`Project scan reported failures: ${preview}${suffix}`);
  }
  const currentInventory = sorted(currentScan.files.map(file => file.path));
  const currentInventorySet = new Set(currentInventory);
  const pendingFiles = sorted(previousAnalysis?.failures.flatMap(failure =>
    failure.filePath && currentInventorySet.has(failure.filePath) ? [failure.filePath] : [],
  ) ?? []);
  const recoveryFiles = sorted([...pendingFiles, ...(previousAnalysis?.recovery ?? [])
    .flatMap(file => file.dependentFiles ?? []).filter(path => currentInventorySet.has(path))]);
  // The durable graph may have advanced before a failed fingerprints/meta save.
  // Use only the preserved graph, even when retrying against a different HEAD.
  const oldInventory = inventoryFrom(baselineScan, baselineGraph, oldFingerprints);
  const oldInventorySet = new Set(oldInventory);
  const trackedPaths = new Set(parseNulPaths(run(
    'git',
    ['ls-files', '--cached', '-z', '--', '.'],
    { cwd: projectRoot },
  )));
  const currentIgnoreFilter = createIgnoreFilter(projectRoot, args.excludePatterns);
  const unexplainedMissingFiles = oldInventory.filter(path =>
    !currentInventorySet.has(path)
    && trackedPaths.has(path)
    && !currentIgnoreFilter.isIgnored(path)
    && !isTrackedSymlink(projectRoot, path),
  );
  if (unexplainedMissingFiles.length > 0) {
    throw new Error(
      `Project scan omitted tracked, non-ignored files: ` +
      `${unexplainedMissingFiles.slice(0, 10).join(', ')}. Baseline not advanced.`,
    );
  }

  const generatedArtifactFiles = sorted(diffPaths.filter(isGeneratedArtifact));
  const nonGeneratedDiffPaths = diffPaths.filter(path => !isGeneratedArtifact(path));
  const deletedFiles = sorted(oldInventory.filter(path => !currentInventorySet.has(path)));
  const ignoredFiles = sorted(
    nonGeneratedDiffPaths.filter(
      path => !currentInventorySet.has(path) && !oldInventorySet.has(path),
    ),
  );
  const currentChangedPaths = sorted([
    ...nonGeneratedDiffPaths.filter(path => currentInventorySet.has(path)),
    ...currentInventory.filter(path => !oldInventorySet.has(path)),
    ...recoveryFiles,
  ]);

  const currentFingerprints = await buildCurrentFingerprints(
    projectRoot,
    currentChangedPaths,
    headCommit,
  );
  const analysis = analyzeInventoryChanges({
    currentChangedPaths,
    currentFingerprints,
    oldFingerprints,
    oldInventory,
    deletedFiles,
  });
  const requiresBaselineRebuild = oldFingerprints.analysisPolicy !== FINGERPRINT_ANALYSIS_POLICY;
  const decision = requiresBaselineRebuild ? {
    action: 'FULL_UPDATE',
    filesToReanalyze: currentInventory,
    rerunArchitecture: true,
    rerunTour: true,
    reason: 'Fingerprint analysis policy requires a full rebuild before incremental updates',
  } : classifyUpdate(
    analysis,
    oldInventory.length,
    oldInventory,
    currentInventory,
  );
  if (!requiresBaselineRebuild && previousAnalysis?.status === 'partial') {
    const pendingPhases = previousAnalysis.failures.filter(failure => !failure.filePath);
    const sourceChanges = currentChangedPaths.filter(path => !recoveryFiles.includes(path));
    if (sourceChanges.length === 0 && deletedFiles.length === 0) {
      decision.action = pendingPhases.length ? 'ARCHITECTURE_UPDATE' : 'PARTIAL_UPDATE';
      decision.filesToReanalyze = recoveryFiles;
      decision.rerunArchitecture = pendingPhases.some(failure => failure.stage === 'architecture');
      decision.rerunTour = pendingPhases.some(failure => failure.stage === 'tour');
    }
    decision.filesToReanalyze = sorted([...decision.filesToReanalyze, ...recoveryFiles]);
    if (pendingPhases.some(failure => failure.stage === 'architecture')) decision.rerunArchitecture = true;
    if (pendingPhases.some(failure => failure.stage === 'tour')) decision.rerunTour = true;
    if (pendingPhases.length && decision.action === 'SKIP') decision.action = 'ARCHITECTURE_UPDATE';
    if (decision.action === 'PARTIAL_UPDATE' && (decision.rerunArchitecture || decision.rerunTour)) {
      decision.action = 'ARCHITECTURE_UPDATE';
    }
    decision.reason += '; retry unresolved analysis';
  }

  const onlyGeneratedArtifacts =
    !requiresBaselineRebuild
    && generatedArtifactFiles.length > 0
    && nonGeneratedDiffPaths.length === 0
    && deletedFiles.length === 0
    && currentChangedPaths.length === 0;
  if (decision.action === 'SKIP') {
    if (onlyGeneratedArtifacts) {
      decision.reason = 'Only generated analysis artifacts changed; baseline not advanced';
    } else if (ignoredFiles.length > 0) {
      decision.reason = `${ignoredFiles.length} changed file(s) are outside the current analysis inventory`;
    }
  }

  let filesToReanalyze = sorted(
    decision.filesToReanalyze.filter(path => currentInventorySet.has(path)),
  );
  const missingImportEntries = currentInventory.filter(
    path => !Object.hasOwn(baselineScan?.importMap ?? {}, path),
  );
  // Adding/removing a resolution candidate can change an unchanged importer's
  // winner (foo.ts vs foo.js vs foo/index.ts). Resolver configuration edits
  // likewise affect importers that did not change. Recompute the complete map
  // for those inventory/context changes; ordinary file edits remain selective.
  const importResolutionContextChanged =
    analysis.newFiles.length > 0
    || deletedFiles.length > 0
    || currentChangedPaths.some(isImportResolverConfig);
  // A Go external test's imports include the in-package `_test.go` files
  // beside it, so a changed test file (whose package clause may have changed)
  // re-resolves the other test files in its directory.
  const goTestDir = path => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
  const changedGoTestDirs = new Set(
    currentChangedPaths.filter(path => path.endsWith('_test.go')).map(goTestDir),
  );
  const goTestNeighbors = currentInventory.filter(
    path => path.endsWith('_test.go') && changedGoTestDirs.has(goTestDir(path)),
  );
  const importAnalysisPaths = importResolutionContextChanged
    ? currentInventory
    : sorted([...currentChangedPaths, ...missingImportEntries, ...goTestNeighbors]);
  const { importMap, failures: importFailures } = refreshImportMap({
    projectRoot,
    intermediateDir,
    previousScan: baselineScan,
    currentScan,
    analysisPaths: importAnalysisPaths,
  });
  if (importFailures.length) {
    filesToReanalyze = sorted([...filesToReanalyze, ...importFailures.map(failure => failure.filePath)]);
    if (decision.action === 'SKIP') decision.action = 'PARTIAL_UPDATE';
    decision.reason += '; file parser failures recorded for partial publication';
  }

  const refreshedScan = {
    ...oldScan,
    contentDigest: currentScan.contentDigest,
    excludePatterns: currentScan.excludePatterns,
    excludeAnalysisData: currentScan.excludeAnalysisData,
    failures: currentScan.failures,
    files: currentScan.files,
    totalFiles: currentScan.totalFiles,
    filteredByIgnore: currentScan.filteredByIgnore,
    estimatedComplexity: currentScan.estimatedComplexity,
    importMap,
    importFailures: importFailures.map(failure => ({ path: failure.filePath, stage: 'file-analyze', message: failure.message })),
  };
  delete refreshedScan.scriptCompleted;
  delete refreshedScan.stats;
  if (!Object.hasOwn(refreshedScan, 'name')) refreshedScan.name = basename(projectRoot);
  if (!Object.hasOwn(refreshedScan, 'description')) refreshedScan.description = 'No description available';
  if (!Array.isArray(refreshedScan.languages)) refreshedScan.languages = [];
  if (!Array.isArray(refreshedScan.frameworks)) refreshedScan.frameworks = [];

  // Generated-only commits intentionally keep every baseline artifact tied to
  // the last analyzed source commit. Other zero-token paths still refresh the
  // deterministic scan so inventory and ignore changes are saved.
  if (!onlyGeneratedArtifacts) atomicWriteJson(scanPath, refreshedScan);

  const plan = {
    runId: randomUUID(),
    baseCommit,
    headCommit,
    action: decision.action,
    filesToReanalyze,
    filesToAnalyze: filesToReanalyze.filter(path => !importFailures.some(failure => failure.filePath === path)),
    preparedFailures: importFailures,
    deletedFiles,
    contentFiles: analysis.contentChangedFiles,
    ignoredFiles,
    generatedArtifactFiles,
    importMapRefreshPaths: importAnalysisPaths,
    rerunArchitecture: decision.rerunArchitecture,
    rerunTour: decision.rerunTour,
    rerunReview: previousAnalysis?.failures.some(failure => failure.stage === 'review') ?? false,
    reason: decision.reason,
  };
  if (importFailures.length) {
    atomicWriteJson(join(intermediateDir, 'incremental-failures.json'), { runId: plan.runId, failures: importFailures });
  }

  const pathsToReplace = new Set([...filesToReanalyze, ...deletedFiles]);
  const existingGraph = pruneExistingGraph(
    baselineGraph,
    pathsToReplace,
    new Set(importAnalysisPaths),
  );
  const keptNodeIds = new Set(existingGraph.nodes.map(node => node.id));

  // Always derive this manifest from the immutable pre-update graph, including
  // on repeated prepare calls after an unsuccessful merge/finalization.
  const baselinePaths = new Map(baselineGraph.nodes.map(node => [node.id, normalizeRelativePath(node.filePath)]));
  const symbolFiles = filesToReanalyze.map(filePath => {
    const pending = previousAnalysis?.recovery?.find(file => file.filePath === filePath);
    if (pending) return pending;
    const nodes = baselineGraph.nodes.filter(node => normalizeRelativePath(node.filePath) === filePath);
    const ids = new Set(nodes.map(node => node.id));
    return {
      filePath,
      sourceCommit: baseCommit,
      dependentFiles: sorted(baselineGraph.edges.filter(edge => edge.type !== 'imports' && ids.has(edge.target) && !ids.has(edge.source))
        .map(edge => baselinePaths.get(edge.source))
        .filter(path => currentInventorySet.has(path))),
      nodes,
      edges: baselineGraph.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target)),
      // No analyzer revisits the files these edges start from, so symbol
      // validation maps their targets onto the new nodes instead. Imports are
      // rebuilt from the refreshed import map.
      inboundEdges: baselineGraph.edges.filter(
        edge => keptNodeIds.has(edge.source) && ids.has(edge.target) && edge.type !== 'imports',
      ),
    };
  });
  atomicWriteJson(join(intermediateDir, 'incremental-symbol-baseline.json'), {
    version: 1, baseCommit, headCommit, files: symbolFiles,
  });
  const retryPath = join(intermediateDir, 'incremental-symbol-retry.json');
  const retry = readJson(retryPath);
  if (retry && (retry.baseCommit !== baseCommit || retry.headCommit !== headCommit)) {
    unlinkSync(retryPath);
  } else if (retry) {
    // Retain the attempt limit, but never import current-analysis candidates
    // from a discarded batch generation into a fresh prepare run.
    delete retry.inboundEdgeCandidates;
    delete retry.replacedFiles;
    delete retry.currentFiles;
    atomicWriteJson(retryPath, retry);
  }

  atomicWriteJson(join(intermediateDir, 'fingerprint-patch.json'), {
    version: '1.0.0',
    baseCommit,
    headCommit,
    generatedAt: currentFingerprints.generatedAt,
    files: currentFingerprints.files,
    deletedFiles,
  });
  atomicWriteJson(join(intermediateDir, 'changed-files.json'), plan.filesToAnalyze);

  if (decision.action === 'PARTIAL_UPDATE' || decision.action === 'ARCHITECTURE_UPDATE') {
    atomicWriteJson(join(intermediateDir, 'batch-existing.json'), existingGraph);
  }
  atomicWriteJson(join(intermediateDir, 'incremental-plan.json'), plan);

  process.stdout.write(
    `Incremental plan: ${plan.action}; analyze=${filesToReanalyze.length}; ` +
    `delete=${deletedFiles.length}; content=${plan.contentFiles.length}; ` +
    `ignored=${ignoredFiles.length}; generated=${generatedArtifactFiles.length}\n`,
  );
}

function isCliEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isCliEntry()) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`prepare-incremental.mjs failed: ${error.message}\n${error.stack}\n`);
    process.exit(1);
  }
}

export {
  isGeneratedArtifact,
  isImportResolverConfig,
  normalizeRelativePath,
  relevantWorktreeChanges,
  parseNameStatusZ,
  pruneExistingGraph,
};
