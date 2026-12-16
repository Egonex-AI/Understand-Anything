import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AnalysisFailureSchema } from '../../packages/core/dist/schema.js';
import { readFullManifest, readPhaseFailures } from './full-analysis-contract.mjs';

const [root, stage, message] = process.argv.slice(2);
if (!root || process.argv.length !== 5) throw new Error('Usage: node record-phase-failure.mjs <projectRoot> <architecture|tour|review> <message>');
const failure = AnalysisFailureSchema.parse({ stage, message });
const { intermediate, manifest } = readFullManifest(root);
const failures = readPhaseFailures(intermediate, manifest.runId).filter(item => item.stage !== stage);
failures.push(failure);
const target = join(intermediate, 'phase-failures.json');
const temporary = `${target}.pending-${process.pid}`;
writeFileSync(temporary, JSON.stringify({ runId: manifest.runId, failures }, null, 2));
renameSync(temporary, target);
process.stdout.write(`Recorded ${stage} failure for run ${manifest.runId}\n`);
