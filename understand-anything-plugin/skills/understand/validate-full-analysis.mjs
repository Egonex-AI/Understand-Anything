import { readJson, validateFullAnalysis } from './full-analysis-contract.mjs';

const [root, graphPath] = process.argv.slice(2);
if (!root || process.argv.length > 4) throw new Error('Usage: node validate-full-analysis.mjs <projectRoot> [assembledGraph]');
const { files } = validateFullAnalysis(root, graphPath ? readJson(graphPath) : undefined);
process.stdout.write(`Full analysis coverage validated: ${files.length} files\n`);
