import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readFullManifest, readBatchOutput, readJson } from './full-analysis-contract.mjs';

const [root, index, count, failurePath] = process.argv.slice(2);
if (!root || !index || count === undefined || process.argv.length > 6) throw new Error('Usage: node complete-batch.mjs <projectRoot> <batchIndex> <partCount> [failures.json]');
const { intermediate, manifest } = readFullManifest(root);
const batchIndex = Number(index);
const batch = manifest.batches.find(item => item.batchIndex === batchIndex);
if (!batch) throw new Error(`Unknown batch index: ${index}`);
const partCount = Number(count);
const failures = failurePath ? readJson(failurePath) : [];
const parts = readBatchOutput(intermediate, batch, partCount, failures);
const target = join(intermediate, `batch-${batchIndex}.complete.json`);
const temporary = `${target}.pending-${process.pid}`;
writeFileSync(temporary, JSON.stringify({ runId: manifest.runId, batchIndex, partCount, parts, failures }, null, 2));
renameSync(temporary, target);
process.stdout.write(`Recorded batch ${batchIndex}: ${parts.length} part(s), ${failures.length} failure(s)\n`);
