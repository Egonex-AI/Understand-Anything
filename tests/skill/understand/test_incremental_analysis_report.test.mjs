import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readIncrementalFailures } from '../../../understand-anything-plugin/skills/understand/incremental-analysis-report.mjs';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('prepared failure evidence', () => {
  it('retains normalized parser errors and rejects missing or substituted evidence', () => {
    const root = mkdtempSync(join(tmpdir(), 'ua-prepared-failures-'));
    roots.push(root);
    const failure = { stage: 'structure', filePath: 'src/a.ts', message: 'Import extraction: parser failed\n' };
    const plan = { runId: 'run', filesToReanalyze: ['src/a.ts'], preparedFailures: [failure] };
    expect(() => readIncrementalFailures(root, plan)).toThrow('must remain recorded');
    const record = failures => writeFileSync(join(root, 'incremental-failures.json'), JSON.stringify({ runId: plan.runId, failures }));
    record([failure]);
    expect(readIncrementalFailures(root, plan)).toEqual([{ ...failure, message: failure.message.trim() }]);
    record([{ ...failure, stage: 'file-analysis' }]);
    expect(() => readIncrementalFailures(root, plan)).toThrow('original stage and message');
    record([{ ...failure, message: 'Another reason' }]);
    expect(() => readIncrementalFailures(root, plan)).toThrow('original stage and message');
  });
});
