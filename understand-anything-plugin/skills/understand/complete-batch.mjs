import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readFullManifest, readBatchOutput } from './full-analysis-contract.mjs';

const [root, index, count] = process.argv.slice(2);
if (!root || !index || !count || process.argv.length !== 5) throw new Error('Usage: node complete-batch.mjs <projectRoot> <batchIndex> <partCount>');
const { intermediate, manifest } = readFullManifest(root);
const batchIndex = Number(index);
const batch = manifest.batches.find(item => item.batchIndex === batchIndex);
if (!batch) throw new Error(`Unknown batch index: ${index}`);
const partCount = Number(count);
const parts = readBatchOutput(intermediate, batch, partCount);
const target = join(intermediate, `batch-${batchIndex}.complete.json`);
const temporary = `${target}.pending-${process.pid}`;
writeFileSync(temporary, JSON.stringify({ runId: manifest.runId, batchIndex, partCount, parts }, null, 2));
renameSync(temporary, target);
process.stdout.write(`Completed batch ${batchIndex}: ${parts.length} part(s)\n`);
