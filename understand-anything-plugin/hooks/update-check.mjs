#!/usr/bin/env node
/**
 * update-check.mjs — tells the user when a newer Understand Anything release
 * is available on GitHub.
 *
 * Asks the GitHub Releases API for the latest release at most once a day and
 * caches the answer in ~/.understand-anything/update-check.json. Sends no
 * project data. Turn it off with UA_NO_UPDATE_CHECK=1; it also stays off
 * under CI and CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC.
 *
 * Modes:
 *   (default)        Print one plain-text line when an update is available,
 *                    nothing otherwise. Used at the end of /understand and
 *                    /understand-dashboard. Refreshes a stale cache inline
 *                    (5 s timeout).
 *   --session-start  SessionStart hook. Never waits on the network: reads the
 *                    cache, prints {"systemMessage": ...} once per new
 *                    release, and refreshes a stale cache in a detached
 *                    background process.
 *   --refresh        Fetch the latest release and update the cache.
 *
 * Every failure is silent and exits 0.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'KnowifyLab/Understand-Anything';
const API_URL = process.env.UA_UPDATE_CHECK_URL || `https://api.github.com/repos/${REPO}/releases/latest`;
const DAY_MS = 24 * 60 * 60 * 1000;
// Background refreshes can wait; inline checks keep the user waiting at most a few seconds.
const BACKGROUND_TIMEOUT_MS = 10_000;
const INLINE_TIMEOUT_MS = 5_000;

const SELF = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = dirname(dirname(SELF));
const CACHE_DIR = join(homedir(), '.understand-anything');
const CACHE_FILE = join(CACHE_DIR, 'update-check.json');

const truthy = (v) => !!v && !['0', 'false', 'no', 'off'].includes(String(v).toLowerCase());

function disabled() {
  return truthy(process.env.UA_NO_UPDATE_CHECK)
    || truthy(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC)
    || truthy(process.env.CI);
}

function installedVersion() {
  for (const file of ['package.json', join('.claude-plugin', 'plugin.json')]) {
    try {
      const v = JSON.parse(readFileSync(join(PLUGIN_ROOT, file), 'utf8')).version;
      if (typeof v === 'string' && parse(v)) return v;
    } catch {
      // Try the next manifest.
    }
  }
  return null;
}

/** "v2.10.0" → [2, 10, 0]; null for anything else, including pre-releases. */
function parse(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version).trim());
  return m ? m.slice(1).map(Number) : null;
}

function newer(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return false;
}

function readCache() {
  try {
    return JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeCache(cache) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache, null, 2));
    renameSync(tmp, CACHE_FILE);
  } catch {
    // A read-only home directory just means no cache.
  }
}

const fresh = (cache) => typeof cache.checkedAt === 'number' && Date.now() - cache.checkedAt < DAY_MS;

/** Printable, single-line, bounded text from a release field. */
function clean(text, max) {
  const s = Array.from(String(text ?? ''), (ch) => {
    const c = ch.codePointAt(0);
    return c < 0x20 || (c >= 0x7f && c < 0xa0) ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

async function refresh(timeoutMs) {
  let latest;
  try {
    const res = await fetch(API_URL, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'understand-anything-update-check' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(String(res.status));
    const release = await res.json();
    const version = String(release.tag_name ?? '').replace(/^v/, '');
    if (parse(version)) {
      latest = {
        version,
        // Release names read "v2.10.0 — Headline"; keep the headline.
        title: clean(String(release.name ?? '').replace(/^v?\d+\.\d+\.\d+\s*[—–:-]?\s*/, ''), 120),
        url: /^https:\/\/github\.com\//.test(release.html_url ?? '') ? release.html_url : `https://github.com/${REPO}/releases/latest`,
      };
    }
  } catch {
    // Offline, rate-limited or timed out: keep what we knew and try again tomorrow.
  }
  // Re-read just before writing so a concurrent session-start keeps its "announced" mark.
  const cache = readCache();
  if (latest) cache.latest = latest;
  cache.checkedAt = Date.now();
  writeCache(cache);
  return cache;
}

function updateHint() {
  let real = SELF;
  try {
    real = realpathSync(SELF);
  } catch {
    // Keep the unresolved path.
  }
  const installerRepo = join(homedir(), '.understand-anything', 'repo') + sep;
  if (real.includes(`${sep}.claude${sep}plugins${sep}`)) {
    return 'To update, run /plugin and choose Installed → understand-anything → Update now. Turn on auto-update for the understand-anything marketplace to stay current.';
  }
  if (real.startsWith(installerRepo)) {
    return process.platform === 'win32'
      ? 'To update, run: & "$HOME/.understand-anything/repo/install.ps1" -Update'
      : 'To update, run: ~/.understand-anything/repo/install.sh --update';
  }
  if (existsSync(join(PLUGIN_ROOT, '..', '.git'))) {
    return `To update, run git pull in ${dirname(PLUGIN_ROOT)}.`;
  }
  return `Update instructions: https://github.com/${REPO}#-quick-start`;
}

function notice(cache, current) {
  const latest = cache.latest;
  if (!current || !latest || !newer(latest.version, current)) return null;
  const headline = latest.title ? `: ${latest.title}` : '';
  return `Understand Anything ${latest.version} is available (installed: ${current})${headline}. ${updateHint()} Release notes: ${latest.url}`;
}

function refreshInBackground() {
  try {
    const child = spawn(process.execPath, [SELF, '--refresh'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } catch {
    // Not fatal; the next run tries again.
  }
}

async function main() {
  if (disabled()) return;
  const mode = process.argv[2] ?? '';
  if (mode === '--refresh') {
    await refresh(BACKGROUND_TIMEOUT_MS);
    return;
  }

  const current = installedVersion();
  if (mode === '--session-start') {
    const cache = readCache();
    if (!fresh(cache)) refreshInBackground();
    const text = notice(cache, current);
    if (text && cache.announced !== cache.latest.version) {
      writeCache({ ...cache, announced: cache.latest.version });
      process.stdout.write(JSON.stringify({ systemMessage: text }));
    }
    return;
  }

  const cached = readCache();
  const cache = fresh(cached) ? cached : await refresh(INLINE_TIMEOUT_MS);
  const text = notice(cache, current);
  if (text) process.stdout.write(`${text}\n`);
}

main().catch(() => {}).finally(() => process.exit(0));
