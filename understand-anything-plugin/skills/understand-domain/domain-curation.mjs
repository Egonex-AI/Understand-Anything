#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { captureGraph, graphsEqual, initialState, mergeGenerated, validateDomainGraph } from './domain-curation-merge.mjs';
import { files, finishTransaction, publishState, readJson, readStore } from './domain-curation-store.mjs';

const args = process.argv.slice(2);
const command = args.shift();
if (!['capture', 'apply', 'status', 'recover'].includes(command)) throw new Error('Usage: domain-curation.mjs <capture|apply|status|recover> [--dir <data-dir>] [--root <project-root>] [--input <generated-graph>] [--note <text>]');
const options = new Map();
while (args.length) {
  const name = args.shift();
  if (!['--dir', '--root', '--input', '--note'].includes(name) || options.has(name) || !args.length || args[0].startsWith('--')) throw new Error(`Invalid option: ${name}`);
  options.set(name, args.shift());
}
if (options.has('--input') && command !== 'apply') throw new Error('--input is only supported by apply');
if (options.has('--note') && !['capture', 'apply'].includes(command)) throw new Error('--note is only supported by capture and apply');
const rootOption = path.resolve(options.get('--root') ?? process.cwd());
const directory = path.resolve(options.get('--dir') ?? path.join(rootOption, fs.existsSync(path.join(rootOption, '.understand-anything')) ? '.understand-anything' : '.ua'));
const root = options.has('--root') ? rootOption : path.dirname(directory);

function report(state) {
  const byType = {};
  for (const node of Object.values(state.protected.nodes)) byType[node.type] = (byType[node.type] ?? 0) + 1;
  return { nodes: state.published.nodes.length, edges: state.published.edges.length, curatedNodesByType: byType, curatedEdges: Object.keys(state.protected.edges).length, ownedFlows: state.ownedFlows, lastLog: state.log.slice(-3) };
}

function reviewReferences(state) {
  const needsReview = [], possibleDuplicates = [];
  const realRoot = fs.realpathSync(root);
  for (const node of state.published.nodes) {
    if (!Object.hasOwn(state.protected.nodes, node.id) || !node.filePath) continue;
    const file = path.resolve(root, node.filePath);
    let reason;
    if (!fs.existsSync(file)) reason = 'file missing';
    else {
      const relative = path.relative(realRoot, fs.realpathSync(file));
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) reason = 'file resolves outside the project';
      else if (!fs.statSync(file).isFile()) reason = 'path is not a file';
      else if (node.lineRange && node.lineRange[1] > fs.readFileSync(file, 'utf8').split(/\r?\n/).length) reason = 'lineRange exceeds file length';
    }
    if (reason) { node.tags.push('needs-review'); needsReview.push(`${node.id}: ${reason}`); }
  }
  const words = name => new Set(name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const curated = state.published.nodes.filter(node => Object.hasOwn(state.protected.nodes, node.id));
  for (const fresh of state.published.nodes) {
    if (Object.hasOwn(state.protected.nodes, fresh.id) || !['flow', 'domain'].includes(fresh.type)) continue;
    for (const old of curated.filter(node => node.type === fresh.type)) {
      const left = words(old.name), right = words(fresh.name);
      const intersection = [...left].filter(word => right.has(word)).length;
      const similarity = intersection / (left.size + right.size - intersection || 1);
      if ((fresh.type === 'flow' && fresh.domainMeta?.entryPoint && fresh.domainMeta.entryPoint === old.domainMeta?.entryPoint) || similarity >= 0.5) possibleDuplicates.push(`${fresh.id} ~ ${old.id}`);
    }
  }
  return { needsReview, possibleDuplicates };
}

function run() {
  if (command === 'recover') return finishTransaction(directory);
  const store = readStore(directory);
  if (command === 'status') return store.state
    ? { ...report(store.state), baseline: true, graphMatchesPublished: graphsEqual(store.graph, store.state.published) }
    : { baseline: !!store.generated, graphExists: !!store.graph, initialized: false };
  if (command === 'capture') {
    if (!store.graph) throw new Error('No domain-graph.json to capture');
    const adoptedLegacy = !store.state && !store.generated;
    const initial = store.state ?? initialState(store.generated ?? store.graph, adoptedLegacy);
    const state = captureGraph(initial, store.graph, options.get('--note') ?? null);
    const review = reviewReferences(state);
    const publication = publishState(directory, store.original, state);
    return { ...report(state), ...review, adoptedLegacy, ...publication };
  }
  const input = options.get('--input');
  if (!input && store.state) {
    if (!graphsEqual(store.graph, store.state.published)) throw new Error('The live graph contains edits. Capture them, then use apply --input <generated-candidate>; never overwrite domain-graph.json with generated output.');
    return { ...report(store.state), unchanged: true };
  }
  if (input && files.some(file => path.resolve(input) === path.join(directory, file))) throw new Error('--input must be a separate generated candidate, not a published graph or curation file');
  const generated = input ? readJson(path.resolve(input)) : store.graph;
  if (!generated) throw new Error('No generated candidate. Pass apply --input <generated-candidate>.');
  validateDomainGraph(generated, 'generated candidate');
  const adoptedLegacy = !!input && !!store.graph && !store.state && !store.generated;
  let state = store.state ?? initialState(store.generated ?? store.graph ?? generated, adoptedLegacy);
  if (store.graph && (input || store.generated)) state = captureGraph(state, store.graph, options.get('--note') ?? 'capture before regenerate');
  state = mergeGenerated(state, generated);
  const review = reviewReferences(state);
  const publication = publishState(directory, store.original, state);
  return { ...report(state), ...review, adoptedLegacy, ...publication };
}

console.log(JSON.stringify(run(), null, 2));
