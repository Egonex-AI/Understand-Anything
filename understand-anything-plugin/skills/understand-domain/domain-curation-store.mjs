import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateDomainGraph, validateState } from './domain-curation-merge.mjs';

export const files = ['domain-graph.generated.json', 'domain-curated.json', 'domain-graph.json'];
const transactionName = '.domain-curation-transaction';
const historyName = '.domain-curation-history';
const serialize = value => `${JSON.stringify(value, null, 2)}\n`;

export function readText(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Expected a regular file: ${file}`);
  return fs.readFileSync(file, 'utf8');
}

export function readJson(file) {
  const text = readText(file);
  return text === null ? null : JSON.parse(text.replace(/^\uFEFF/, ''));
}

export function readStore(directory) {
  if (fs.existsSync(path.join(directory, transactionName))) throw new Error('A domain curation transaction is pending. After its process has stopped, run recover before any further edits.');
  const original = Object.fromEntries(files.map(name => [name, readText(path.join(directory, name))]));
  const parsed = Object.fromEntries(files.map(name => [name, original[name] === null ? null : JSON.parse(original[name].replace(/^\uFEFF/, ''))]));
  const state = parsed['domain-curated.json'];
  const generated = parsed['domain-graph.generated.json'];
  const graph = parsed['domain-graph.json'];
  if (original['domain-graph.json'] !== null) validateDomainGraph(graph, 'current domain graph');
  if (original['domain-graph.generated.json'] !== null) validateDomainGraph(generated, 'generated baseline');
  if (original['domain-curated.json'] !== null) {
    validateState(state);
    if (!graph || !isDeepStrictEqual(generated, state.generated)) throw new Error('The published graph, generated baseline and curated state must be kept together. Restore their matching files before continuing.');
  }
  return { original, state, generated, graph };
}

function writeDurable(file, text) {
  const fd = fs.openSync(file, 'wx');
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function validateManifest(manifest) {
  if (manifest?.version !== 1 || typeof manifest.id !== 'string' || !/^[a-f0-9-]+$/.test(manifest.id)
    || !Array.isArray(manifest.files) || !isDeepStrictEqual(manifest.files.map(file => file.name), files)
    || manifest.files.some(file => (file.before !== null && typeof file.before !== 'string') || typeof file.after !== 'string')) {
    throw new Error('Invalid domain curation transaction; preserve it for manual recovery.');
  }
  const [baseline, state, graph] = manifest.files.map(file => JSON.parse(file.after));
  validateState(state);
  validateDomainGraph(graph, 'transaction graph');
  if (!isDeepStrictEqual(baseline, state.generated) || !isDeepStrictEqual(graph, state.published)) throw new Error('Inconsistent domain curation transaction');
  return manifest;
}

export function stageTransaction(directory, original, state) {
  validateState(state);
  const after = [state.generated, state, state.published].map(serialize);
  const manifest = validateManifest({ version: 1, id: randomUUID(), files: files.map((name, index) => ({ name, before: original[name], after: after[index] })) });
  fs.mkdirSync(directory, { recursive: true });
  const transaction = path.join(directory, transactionName);
  fs.mkdirSync(transaction);
  let staged = false;
  try {
    for (const file of manifest.files) {
      if (readText(path.join(directory, file.name)) !== file.before) throw new Error(`Concurrent edit detected: ${file.name}. No graph was published.`);
    }
    writeDurable(path.join(transaction, 'transaction.json'), serialize(manifest));
    staged = true;
  } finally {
    if (!staged) fs.rmSync(transaction, { recursive: true });
  }
  return manifest;
}

export function finishTransaction(directory) {
  const transaction = path.join(directory, transactionName);
  const manifest = validateManifest(readJson(path.join(transaction, 'transaction.json')));
  // 先核对所有文件；恢复操作不能覆盖事务开始后的人工作品。
  for (const file of manifest.files) {
    const current = readText(path.join(directory, file.name));
    if (current !== file.before && current !== file.after) throw new Error(`Concurrent edit detected: ${file.name}. The pending transaction and all backups were retained.`);
  }
  for (const file of manifest.files) {
    const target = path.join(directory, file.name);
    const current = readText(target);
    if (current === file.after) continue;
    if (current !== file.before) throw new Error(`Concurrent edit detected: ${file.name}. Recover only after preserving that edit.`);
    const temporary = path.join(directory, `.domain-curation-${randomUUID()}.tmp`);
    writeDurable(temporary, file.after);
    if (readText(target) !== file.before) throw new Error(`Concurrent edit detected: ${file.name}. The staged output and transaction were retained.`);
    fs.renameSync(temporary, target);
  }
  const history = path.join(directory, historyName);
  fs.mkdirSync(history, { recursive: true });
  fs.renameSync(transaction, path.join(history, manifest.id));
  return { recovered: true, backup: path.join(history, manifest.id, 'transaction.json') };
}

export function publishState(directory, original, state) {
  stageTransaction(directory, original, state);
  return finishTransaction(directory);
}
