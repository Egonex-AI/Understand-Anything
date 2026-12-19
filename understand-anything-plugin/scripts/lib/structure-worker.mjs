import { parentPort } from 'node:worker_threads';
import { extractStructure } from '../../skills/understand/extract-structure.mjs';

parentPort.on('message', async (input) => {
  parentPort.postMessage(await extractStructure(input));
});
