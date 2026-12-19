#!/usr/bin/env node
/**
 * extract-structure.mjs
 *
 * Deterministic structural extraction script for the file-analyzer agent.
 * Uses PluginRegistry (TreeSitterPlugin + non-code parsers) from @understand-anything/core
 * to replace the LLM-generated throwaway regex scripts in Phase 1.
 *
 * Usage:
 *   node extract-structure.mjs <input.json> <output.json>
 *
 * Input JSON:
 *   { projectRoot, batchFiles: [{path, language, sizeLines, fileCategory}], batchImportData }
 *
 * Output JSON:
 *   { scriptCompleted, analysisStatus, failures, filesAnalyzed, filesSkipped, filesUnreadable, results: [...] }
 *
 * `filesSkipped` contains readable files without a registered parser.
 * Parser failures are recorded per file; successful files remain available.
 * Read failures stop extraction because the scanned source snapshot is unavailable.
 */

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import {
  buildResult as buildExtractResult,
} from './extract-structure-result.mjs';
import { AnalysisRuntime } from '../../scripts/lib/analysis-runtime.mjs';

export {
  analyzeFileWithOutcomes,
  buildResult,
} from './extract-structure-result.mjs';

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export async function extractStructure(input) {
  const { projectRoot, batchFiles, batchImportData } = input;

  if (!projectRoot || !Array.isArray(batchFiles)) {
    throw new Error('Invalid input: must contain projectRoot and batchFiles array');
  }

  const runtime = new AnalysisRuntime(projectRoot);

  const results = [];
  const filesSkipped = [];
  const filesUnreadable = [];
  const failures = [];
  const sourceHashes = Object.create(null);
  const analysisOutcomes = {
    structure: { succeeded: 0, failed: 0 },
    callGraph: { succeeded: 0, failed: 0, skipped: 0 },
  };

  for (const file of batchFiles) {
    const absolutePath = join(projectRoot, file.path);

    const bytes = readFileSync(absolutePath);
    const content = bytes.toString('utf8');
    sourceHashes[file.path] = createHash('sha256').update(bytes).digest('hex');

    // Line counts. POSIX text files end in a trailing newline, which makes
    // `split('\n')` produce one extra empty element. Match `wc -l` semantics
    // (used by the project scanner for `sizeLines`) so the two counts agree.
    const lines = content.split('\n');
    const totalLines = content.endsWith('\n') ? Math.max(0, lines.length - 1) : lines.length;
    const nonEmptyLines = lines.filter(l => l.trim().length > 0).length;

    const { analysis, callGraph, structureOutcome, callGraphOutcome } =
      await runtime.analyze(file, content, failure => failures.push({ ...failure, filePath: file.path }));

    if (structureOutcome === 'skipped') {
      filesSkipped.push(file.path);
      continue;
    }

    analysisOutcomes.structure[structureOutcome] += 1;
    analysisOutcomes.callGraph[callGraphOutcome] += 1;
    if (structureOutcome === 'failed' || callGraphOutcome === 'failed') continue;

    // Build result object
    const result = buildExtractResult(file, totalLines, nonEmptyLines, analysis, callGraph, batchImportData);
    results.push(result);
  }

  // Write output
  return {
    scriptCompleted: true,
    analysisStatus: failures.length ? 'partial' : 'complete',
    failures,
    filesAnalyzed: results.length,
    filesSkipped,
    filesUnreadable,
    analysisOutcomes,
    sourceHashes,
    results,
  };
}

async function main() {
  const [,, inputPath, outputPath] = process.argv;
  if (inputPath === '--session') {
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      if (line.trim()) console.log(JSON.stringify(await extractStructure(JSON.parse(line))));
    }
    return;
  }
  if (!inputPath || !outputPath) throw new Error('Usage: node extract-structure.mjs <input.json> <output.json> | --session');
  const output = await extractStructure(JSON.parse(readFileSync(inputPath, 'utf8')));

  writeFileSync(outputPath, JSON.stringify(output, null, 2), 'utf-8');

  if (!existsSync(outputPath)) {
    throw new Error(`output file missing after write: ${outputPath}`);
  }

}

// ---------------------------------------------------------------------------
// Run only when executed directly as a CLI; importing the module (e.g. from
// tests) must not trigger main().
//
// Canonicalize both sides through realpathSync. Node ESM resolves
// import.meta.url through symlinks but pathToFileURL(process.argv[1]) preserves
// them, so a raw equality check silently no-ops when the script is invoked via
// a symlinked plugin install path (the default in Claude Code / Copilot CLI
// caches). See GitHub issue #162.
// ---------------------------------------------------------------------------
function isCliEntry() {
  if (!process.argv[1]) return false;
  try {
    const modulePath = realpathSync(fileURLToPath(import.meta.url));
    const argvPath = realpathSync(process.argv[1]);
    return modulePath === argvPath;
  } catch {
    return false;
  }
}

if (isCliEntry()) {
  try {
    await main();
  } catch (err) {
    process.stderr.write(`extract-structure.mjs failed: ${err.message}\n${err.stack}\n`);
    // Not process.exit(): on Windows, exiting while V8 still compiles the
    // tree-sitter WASM in the background aborts Node (libuv assertion).
    process.exitCode = 1;
  }
}
