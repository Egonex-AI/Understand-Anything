import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const script = join(repoRoot, 'understand-anything-plugin', 'hooks', 'update-check.mjs');
const installed = JSON.parse(readFileSync(join(repoRoot, 'understand-anything-plugin', 'package.json'), 'utf8')).version;
const [major] = installed.split('.').map(Number);
const NEWER = `${major + 1}.0.0`;

let home;
let server;
let url;
let hits;
let release;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'ua-update-check-'));
  hits = 0;
  release = { status: 200, body: { tag_name: `v${NEWER}`, name: `v${NEWER} — Team workspaces`, html_url: `https://github.com/KnowifyLab/Understand-Anything/releases/tag/v${NEWER}` } };
  server = createServer((req, res) => {
    hits++;
    res.writeHead(release.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(release.body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  rmSync(home, { recursive: true, force: true });
});

async function check(args = [], extraEnv = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, UA_UPDATE_CHECK_URL: url, ...extraEnv };
  for (const k of ['CI', 'UA_NO_UPDATE_CHECK', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) if (!(k in extraEnv)) delete env[k];
  const { stdout } = await run(process.execPath, [script, ...args], { env });
  return stdout;
}

const cacheFile = () => join(home, '.understand-anything', 'update-check.json');

async function waitFor(predicate, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe('update-check', () => {
  it('announces a newer release with its headline and checks GitHub at most once a day', async () => {
    const out = await check();
    expect(out).toContain(`Understand Anything ${NEWER} is available (installed: ${installed}): Team workspaces.`);
    expect(out).toContain(`releases/tag/v${NEWER}`);
    expect(out.trim().split('\n')).toHaveLength(1);
    await check();
    expect(hits).toBe(1);
  });

  it('stays quiet when the installed version is current', async () => {
    release.body = { ...release.body, tag_name: `v${installed}`, name: `v${installed}` };
    expect(await check()).toBe('');
  });

  it('ignores pre-release tags and failed requests', async () => {
    release.body = { ...release.body, tag_name: `v${NEWER}-beta.1` };
    expect(await check()).toBe('');
    rmSync(cacheFile());
    release = { status: 500, body: {} };
    expect(await check()).toBe('');
  });

  it('does nothing when turned off', async () => {
    for (const env of [{ UA_NO_UPDATE_CHECK: '1' }, { CI: 'true' }, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }]) {
      expect(await check([], env)).toBe('');
      expect(await check(['--session-start'], env)).toBe('');
    }
    expect(hits).toBe(0);
    expect(existsSync(cacheFile())).toBe(false);
  });

  it('never waits on the network at session start and announces each release once', async () => {
    // No cache yet: nothing to say, and the refresh happens in the background.
    expect(await check(['--session-start'])).toBe('');
    expect(await waitFor(() => existsSync(cacheFile()) && JSON.parse(readFileSync(cacheFile(), 'utf8')).latest)).toBe(true);

    const first = JSON.parse(await check(['--session-start']));
    expect(first.systemMessage).toContain(`Understand Anything ${NEWER} is available`);
    expect(await check(['--session-start'])).toBe('');
    expect(hits).toBe(1);
  });
});
