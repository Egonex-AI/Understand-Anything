import { availableParallelism } from 'node:os';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { resolveUaDir } from '../../packages/core/dist/index.js';

const [root, concurrencyValue] = process.argv.slice(2);
if (!root || process.argv.length > 4) throw new Error('Usage: node prepare-structure.mjs <projectRoot> [concurrency]');
const concurrency = Number(concurrencyValue ?? Math.min(4, availableParallelism()));
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new Error('concurrency must be an integer from 1 to 32');
const projectRoot = resolve(root);
const intermediate = join(resolveUaDir(projectRoot), 'intermediate');
const run = JSON.parse(readFileSync(join(intermediate, 'analysis-run.json'), 'utf8'));
const manifestBytes = readFileSync(join(intermediate, run.manifestFile ?? 'batches.json'));
const manifestDigest = createHash('sha256').update(manifestBytes).digest('hex');
const manifest = JSON.parse(manifestBytes.toString('utf8'));
if (run.manifestDigest !== manifestDigest || typeof run.runId !== 'string') throw new Error('Batch manifest changed; rerun compute-batches');
const jobs = [...manifest.batches].sort((a, b) =>
  b.files.reduce((sum, file) => sum + file.sizeLines, 0) - a.files.reduce((sum, file) => sum + file.sizeLines, 0) || a.batchIndex - b.batchIndex);
const workers = [];
const schedule = [];
let next = 0;

function dispatch(worker, input) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.off('message', success);
      worker.off('error', failure);
      worker.off('exit', exited);
    };
    const success = (value) => { cleanup(); resolve(value); };
    const failure = (error) => { cleanup(); reject(error); };
    const exited = (code) => failure(new Error(`Structure worker exited before completing its batch: ${code}`));
    worker.once('message', success);
    worker.once('error', failure);
    worker.once('exit', exited);
    worker.postMessage(input);
  });
}

try {
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    const worker = new Worker(new URL('../../scripts/lib/structure-worker.mjs', import.meta.url));
    workers.push(worker);
    while (next < jobs.length) {
      const batch = jobs[next++];
      const output = await dispatch(worker, { projectRoot, batchFiles: batch.files, batchImportData: batch.batchImportData });
      const filename = `structure-${batch.batchIndex}.json`;
      const document = JSON.stringify({ ...output, batchIndex: batch.batchIndex, runId: run.runId, manifestDigest });
      const temporary = join(intermediate, `${filename}.pending-${process.pid}`);
      writeFileSync(temporary, document);
      renameSync(temporary, join(intermediate, filename));
      schedule.push({ batchIndex: batch.batchIndex, structurePath: filename, inputBytes: Buffer.byteLength(document) + Buffer.byteLength(JSON.stringify(batch.neighborMap ?? {})),
        analysisStatus: output.analysisStatus, filesAnalyzed: output.filesAnalyzed });
    }
  }));
} finally {
  await Promise.all(workers.map((worker) => worker.terminate()));
}
schedule.sort((a, b) => b.inputBytes - a.inputBytes || a.batchIndex - b.batchIndex);
const temporary = join(intermediate, `analysis-schedule.json.pending-${process.pid}`);
writeFileSync(temporary, JSON.stringify({ runId: run.runId, manifestDigest, batches: schedule }, null, 2));
renameSync(temporary, join(intermediate, 'analysis-schedule.json'));
console.log(`Prepared ${schedule.length} batches with ${workers.length} reusable structure workers`);
