import { deepStrictEqual } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { cpus } from 'node:os';
import { LanguageRegistry, GraphIndex, SearchEngine } from '../understand-anything-plugin/packages/core/dist/index.js';
import { KnowledgeGraphSchema } from '../understand-anything-plugin/packages/core/dist/schema.js';
import * as current from '../understand-anything-plugin/dist/index.js';
import { AnalysisRuntime } from '../understand-anything-plugin/scripts/lib/analysis-runtime.mjs';

const { values } = parseArgs({ options: { source: { type: 'string' }, output: { type: 'string' }, baseline: { type: 'string' } } });
if (!values.source || !values.output || !values.baseline) throw new Error('Usage: node scripts/benchmark-efficiency.mjs --source <git repository> --baseline <previous skill dist/index.js> --output <report.json>');
const source = resolve(values.source);
const output = resolve(values.output);
const directory = `${output}.artifacts`;
if (existsSync(directory) && readdirSync(directory).length) throw new Error('Use a new output path to measure a cold analysis cache');
mkdirSync(directory, { recursive: true });
const baseline = await import(pathToFileURL(resolve(values.baseline)).href);
const languages = LanguageRegistry.createDefault();
const paths = [...new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: source, encoding: 'utf8' }).split('\0').filter(Boolean))]
  .filter((path) => languages.getForFile(path)?.treeSitter).sort();
const files = paths.map((path) => ({ path, language: languages.getForFile(path).id, fileCategory: 'code' }));
if (!files.length) throw new Error('No supported source files in the supplied repository');

async function parsePass() {
  const runtime = new AnalysisRuntime(source, { cacheDirectory: join(directory, 'analysis-cache') });
  const results = [];
  const started = performance.now();
  for (const file of files) {
    const content = readFileSync(join(source, file.path));
    const result = await runtime.analyze(file, content, (failure) => { throw new Error(`${file.path}: ${failure.message}`); });
    if (result.structureOutcome !== 'succeeded') throw new Error(`Unsupported structural extraction: ${file.path}`);
    const text = content.toString('utf8');
    results.push({ file, result, bytes: content.length, lines: text.split('\n').length - Number(text.endsWith('\n')) });
  }
  return { durationMs: performance.now() - started, cache: runtime.stats, results };
}

const cold = await parsePass();
const warm = await parsePass();
deepStrictEqual(warm.results, cold.results);
const graph = { version: '1.0.0', project: { name: 'Source-derived structural benchmark', description: 'File declarations, containment, and uniquely resolved same-file calls from real source. No LLM summaries.',
  languages: [...new Set(files.map((file) => file.language))], frameworks: [], analyzedAt: new Date().toISOString(),
  gitCommitHash: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim() }, nodes: [], edges: [], layers: [], tour: [] };
const layers = new Map();
let unresolvedCalls = 0;
for (const { file, result, lines } of cold.results) {
  const fileId = `file:${file.path}`;
  const directory = dirname(file.path);
  let layer = layers.get(directory);
  if (!layer) {
    layer = { id: `directory:${directory}`, name: directory, description: `Source directory ${directory}`, nodeIds: [] };
    layers.set(directory, layer);
  }
  const names = new Map();
  const add = (node) => {
    const span = node.lineRange ? node.lineRange[1] - node.lineRange[0] + 1 : lines;
    graph.nodes.push({ ...node, summary: `${node.type} ${node.name} in ${file.path}${node.lineRange ? ` at lines ${node.lineRange.join('-')}` : ''}`,
      tags: [], complexity: span < 50 ? 'simple' : span <= 200 ? 'moderate' : 'complex' });
    layer.nodeIds.push(node.id);
    if (!names.has(node.name)) names.set(node.name, []);
    names.get(node.name).push(node.id);
  };
  add({ id: fileId, name: file.path, filePath: file.path, type: 'file' });
  for (const [field, type] of [['functions', 'function'], ['classes', 'class']]) {
    for (const [ordinal, declaration] of result.analysis[field].entries()) {
      const id = `${type}:${file.path}:${ordinal}:${declaration.name}`;
      add({ id, name: declaration.name, type, filePath: file.path, lineRange: declaration.lineRange });
      graph.edges.push({ source: fileId, target: id, type: 'contains', direction: 'forward', weight: 1 });
    }
  }
  for (const call of result.callGraph ?? []) {
    const callers = names.get(call.caller) ?? [];
    const callees = names.get(call.callee) ?? [];
    if (callers.length !== 1 || callees.length !== 1) { unresolvedCalls++; continue; }
    graph.edges.push({ source: callers[0], target: callees[0], type: 'calls', direction: 'forward', weight: 1 });
  }
}
graph.layers = [...layers.values()];
KnowledgeGraphSchema.parse(graph);
writeFileSync(join(directory, 'source-graph.json'), JSON.stringify(graph));
const started = performance.now();
const index = new GraphIndex(graph);
const graphIndexBuildMs = performance.now() - started;
const baselineSearch = new SearchEngine(graph.nodes);
void index.searchEngine;
const targets = Array.from({ length: Math.min(8, files.length) }, (_, ordinal) => files[Math.floor(ordinal * files.length / Math.min(8, files.length))].path);

function measure(fn) {
  const samplesMs = [];
  for (let repetition = 0; repetition < 3; repetition++) {
    const start = performance.now();
    for (const target of targets) fn(target);
    samplesMs.push((performance.now() - start) / targets.length);
  }
  return { samplesMs, medianMs: [...samplesMs].sort((a, b) => a - b)[1] };
}
const workloads = [
  ['explain', (target) => baseline.buildExplainContext(graph, `file:${target}`), (target) => current.buildExplainContext(graph, `file:${target}`, index)],
  ['diff', (target) => baseline.buildDiffContext(graph, [target]), (target) => current.buildDiffContext(graph, [target], index)],
  ['search-with-cached-bm25', (target) => baseline.buildChatContext(graph, target, { searchEngine: baselineSearch }), (target) => current.buildChatContext(graph, target, { graphIndex: index })],
];
const queries = {};
for (const [name, before, after] of workloads) {
  for (const target of targets) deepStrictEqual(after(target), before(target));
  const previous = measure(before);
  const optimized = measure(after);
  queries[name] = { previous, optimized, speedup: previous.medianMs / optimized.medianMs, outputsEqual: true };
}

const queryProject = join(directory, 'query-project');
mkdirSync(join(queryProject, '.ua'), { recursive: true });
writeFileSync(join(queryProject, '.ua', 'knowledge-graph.json'), JSON.stringify(graph));
const cli = fileURLToPath(new URL('../understand-anything-plugin/scripts/query-graph.mjs', import.meta.url));
const requests = targets.map((target, id) => ({ id, mode: 'explain', query: `file:${target}` }));
const env = { ...process.env, GIT_CEILING_DIRECTORIES: directory };
const independentStart = performance.now();
const separate = requests.map((request) => execFileSync(process.execPath, [cli, '--project', queryProject, '--mode', request.mode, '--', request.query], { encoding: 'utf8', env }));
const independentMs = performance.now() - independentStart;
const sessionStart = performance.now();
const session = spawnSync(process.execPath, [cli, '--project', queryProject, '--session'], { input: requests.map((request) => JSON.stringify(request)).join('\n') + '\n', encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
if (session.status !== 0) throw new Error(session.stderr);
const sessionMs = performance.now() - sessionStart;
const responses = session.stdout.trim().split('\n').map((line) => JSON.parse(line));
deepStrictEqual(responses.map((response) => response.text.trim()), separate.map((text) => text.trim()));
const report = {
  source, sourceCommit: graph.project.gitCommitHash, sourceDirty: !!execFileSync('git', ['status', '--porcelain'], { cwd: source, encoding: 'utf8' }).trim(),
  environment: { node: process.version, platform: process.platform, architecture: process.arch, cpu: cpus()[0]?.model },
  dataset: { files: files.length, bytes: cold.results.reduce((sum, item) => sum + item.bytes, 0), nodes: graph.nodes.length, edges: graph.edges.length, layers: graph.layers.length, unresolvedCalls,
    description: graph.project.description, complexity: 'Derived from declaration/file line counts; no semantic evaluation.' },
  parsing: { coldMs: cold.durationMs, warmMs: warm.durationMs, speedup: cold.durationMs / warm.durationMs, coldCache: cold.cache, warmCache: warm.cache, outputsEqual: true },
  queries: { graphIndexBuildMs, targets, workloads: queries },
  cli: { requests: requests.length, independentMs, sessionMs, speedup: independentMs / sessionMs, outputsEqual: true, freshness: 'Both paths use an isolated non-Git query project and omit source snippets.' },
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  model: { invoked: false, note: 'This benchmark measures deterministic parsing and query execution. LLM latency, token usage, and semantic quality require a model-backed analysis run.' },
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
