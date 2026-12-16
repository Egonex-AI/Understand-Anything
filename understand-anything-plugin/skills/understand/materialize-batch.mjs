import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { resolveUaDir } from '../../packages/core/dist/index.js';
import { materializeAnalysis } from '../../scripts/lib/materialize-analysis.mjs';

const [projectRoot, extractionPath, annotationsPath, outputPath] = process.argv.slice(2);
if (!projectRoot || !extractionPath || !annotationsPath || !outputPath || process.argv.length !== 6) {
  throw new Error('Usage: node materialize-batch.mjs <projectRoot> <structure.json> <annotations.json> <batch.json>');
}
if (!outputPath.endsWith('.json')) throw new Error('Output path must end with .json');
const extraction = JSON.parse(readFileSync(extractionPath, 'utf8'));
if (extraction.runId !== undefined) {
  const intermediate = join(resolveUaDir(projectRoot), 'intermediate');
  const run = JSON.parse(readFileSync(join(intermediate, 'analysis-run.json'), 'utf8'));
  const manifestDigest = createHash('sha256').update(readFileSync(join(intermediate, run.manifestFile ?? 'batches.json'))).digest('hex');
  if (extraction.runId !== run.runId || extraction.manifestDigest !== manifestDigest || run.manifestDigest !== manifestDigest) {
    throw new Error('Prepared structure belongs to a different analysis run');
  }
}
const result = materializeAnalysis(projectRoot, extraction, JSON.parse(readFileSync(annotationsPath, 'utf8')));
const partCount = result.failures.length > 0 && result.nodes.length === 0 && result.edges.length === 0
  ? 0 : Math.max(1, Math.ceil(result.nodes.length / 60), Math.ceil(result.edges.length / 120));
const directory = dirname(outputPath);
const outputName = basename(outputPath);
const stem = outputName.slice(0, -5);
const receiptName = `${stem}.complete.json`;
const partPrefix = `${stem}-part-`;
const names = readdirSync(directory);
const previous = [
  ...names.filter(name => name === receiptName),
  ...names.filter(name => name === outputName || (name.startsWith(partPrefix) && /^[1-9]\d*\.json$/.test(name.slice(partPrefix.length)))),
];
for (const name of previous) {
  if (!lstatSync(join(directory, name)).isFile()) throw new Error(`Existing batch output must be a regular file: ${name}`);
}
const replacement = mkdtempSync(join(directory, `.${stem}-replacement-`));
const parts = [];
for (let index = 0; index < partCount; index++) {
  const path = partCount === 1 ? outputPath : `${outputPath.slice(0, -5)}-part-${index + 1}.json`;
  writeFileSync(join(replacement, basename(path)), JSON.stringify({ nodes: result.nodes.slice(index * 60, (index + 1) * 60), edges: result.edges.slice(index * 120, (index + 1) * 120) }, null, 2), { flag: 'wx' });
  parts.push(path);
}
if (previous.length) {
  const archive = join(replacement, 'previous');
  mkdirSync(archive);
  for (const name of previous) renameSync(join(directory, name), join(archive, name));
}
for (const path of parts) renameSync(join(replacement, basename(path)), path);
if (previous.length === 0) rmdirSync(replacement);
console.log(JSON.stringify({ partCount, parts, failures: result.failures }));
