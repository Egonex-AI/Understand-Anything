import { readJson, validateFullAnalysis } from './full-analysis-contract.mjs';

const [root, graphPath] = process.argv.slice(2);
if (!root || process.argv.length > 4) throw new Error('Usage: node validate-full-analysis.mjs <projectRoot> [assembledGraph]');
const { analysis } = validateFullAnalysis(root, graphPath ? readJson(graphPath) : undefined);
process.stdout.write(`Analysis coverage validated (${analysis.status}): ${analysis.completedFiles.length}/${analysis.expectedFiles.length} files\n`);
