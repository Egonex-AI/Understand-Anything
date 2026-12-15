import { existsSync, lstatSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildFingerprintStore, builtinLanguageConfigs, PluginRegistry, registerAllParsers, resolveUaDir, TreeSitterPlugin, validateGraph } from '../../packages/core/dist/index.js';
import { readJson, validateFullAnalysis, verifySourceSnapshot } from './full-analysis-contract.mjs';

const [argument] = process.argv.slice(2);
if (!argument || process.argv.length !== 3) throw new Error('Usage: node finalize-full.mjs <projectRoot>');
const root = realpathSync(argument);
const uaDir = resolveUaDir(root);
const intermediate = join(uaDir, 'intermediate');
const candidate = readJson(join(intermediate, 'assembled-graph.json'));
const { scan, analysis } = validateFullAnalysis(root, candidate);
const files = analysis.completedFiles;
if (files.length === 0) throw new Error('No files completed analysis; previous graph remains published');
candidate.analysis = analysis;
if (analysis.failures.some(failure => failure.stage === 'architecture')) candidate.layers = [];
if (analysis.failures.some(failure => failure.stage === 'tour')) candidate.tour = [];
const validation = validateGraph(candidate);
if (!validation.success || validation.issues.length > 0) {
  throw new Error(`Graph validation failed: ${validation.fatal ?? validation.issues.map(issue => issue.message).join('; ')}`);
}
const graph = validation.data;
const commit = graph.project.gitCommitHash;
verifySourceSnapshot(root, scan, commit);

const configs = builtinLanguageConfigs.filter(config => config.treeSitter);
const parser = new TreeSitterPlugin(configs);
await parser.init();
const registry = new PluginRegistry();
registry.register(parser);
registerAllParsers(registry);
const fingerprints = buildFingerprintStore(root, files, registry, commit, {
  structuralFingerprintLanguages: new Set(configs.map(config => config.id)),
});
if (Object.keys(fingerprints.files).length !== files.length) throw new Error('Fingerprint inventory is incomplete');
const analyzedAt = new Date().toISOString();
graph.project.analyzedAt = analyzedAt;
const artifacts = [
  ['fingerprints.json', fingerprints],
  ['meta.json', { lastAnalyzedAt: analyzedAt, gitCommitHash: commit, version: '1.0.0', analyzedFiles: files.length }],
  ['knowledge-graph.json', graph],
];
for (const [name] of artifacts) {
  const target = join(uaDir, name);
  if (existsSync(target) && !lstatSync(target).isFile()) throw new Error(`Publication target is not a regular file: ${target}`);
}
for (const [name, data] of artifacts) {
  writeFileSync(join(intermediate, `${name}.pending-${process.pid}`), JSON.stringify(data, null, 2));
}
// 图谱最后发布，读取方只会在指纹和元数据就绪后看到新图谱。
for (const [name] of artifacts) renameSync(join(intermediate, `${name}.pending-${process.pid}`), join(uaDir, name));
process.stdout.write(`Analysis finalized (${analysis.status}): ${files.length}/${analysis.expectedFiles.length} files\n`);
