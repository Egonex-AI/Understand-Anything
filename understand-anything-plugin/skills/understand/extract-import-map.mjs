#!/usr/bin/env node
/**
 * extract-import-map.mjs
 *
 * Deterministic import resolution script for the project-scanner agent.
 * Uses PluginRegistry (TreeSitterPlugin + non-code parsers) from
 * @understand-anything/core to extract raw import paths via tree-sitter,
 * then applies language-specific resolution rules to map them to
 * project-internal file paths.
 *
 * Replaces the LLM-written prose import resolver in agents/project-scanner.md
 * (the prose previously described patterns by language; runtime LLMs produced
 * inconsistent, regex-only scripts with sparse coverage).
 *
 * Usage:
 *   node extract-import-map.mjs <input.json> <output.json>
 *
 * Input JSON:
 *   {
 *     projectRoot: <abs-path>,
 *     files: [{ path, language, fileCategory }, ...],
 *     analysisPaths?: [<project-relative-path>, ...]
 *   }
 *
 * `files` is always the complete current inventory because import resolution
 * needs it for path/module probes. When `analysisPaths` is present, only those
 * files are read and emitted in `importMap`; omitting it preserves the original
 * full-scan behaviour.
 *
 * Output JSON:
 *   {
 *     scriptCompleted: true,
 *     stats: { filesScanned, filesWithImports, totalEdges },
 *     importMap: { <path>: [<resolvedPath>, ...], ... }
 *   }
 *
 * Logging: stderr only (stdout reserved for piped tools).
 * Per-file resilience: failures emit `Warning: extract-import-map: ...` and
 * set importMap[path] = [], they do not abort the script.
 */

import { createRequire, isBuiltin } from 'node:module';
import { dirname, resolve, join, posix, isAbsolute, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { AnalysisRuntime } from '../../scripts/lib/analysis-runtime.mjs';
import { ResolutionCache } from '../../scripts/lib/resolution-cache.mjs';
import { createHash } from 'node:crypto';

/**
 * Read a list of files concurrently while preserving result order. Failures
 * are returned in-place as `{ raw: null, err }` so callers can emit the same
 * per-file warnings they did under the previous sequential `readFileSync`
 * loops.
 *
 * `paths` is a list of `{ key, absPath }` pairs; `key` is whatever the caller
 * wants to attach the result to (typically a project-relative POSIX path).
 */
async function readFilesParallel(paths) {
  return Promise.all(
    paths.map(async ({ key, absPath }) => {
      try {
        const raw = await readFile(absPath, 'utf-8');
        return { key, raw, err: null };
      } catch (err) {
        return { key, raw: null, err };
      }
    }),
  );
}

const __dirname = dirname(fileURLToPath(import.meta.url));
// skills/understand/ -> plugin root is two dirs up
const pluginRoot = resolve(__dirname, '../..');
const require = createRequire(resolve(pluginRoot, 'package.json'));
const sax = require('sax');

// ---------------------------------------------------------------------------
// Resolve @understand-anything/core
//
// Node ESM dynamic import() requires a file:// URL on Windows; passing a raw
// absolute path like "C:\..." throws ERR_UNSUPPORTED_ESM_URL_SCHEME because the
// loader parses "C:" as a URL scheme. Wrap both resolutions in pathToFileURL().
// ---------------------------------------------------------------------------
let core;
try {
  core = await import(pathToFileURL(require.resolve('@understand-anything/core')).href);
} catch {
  // Fallback: direct path for installed plugin cache layouts
  core = await import(pathToFileURL(resolve(pluginRoot, 'packages/core/dist/index.js')).href);
}

const { parseJsoncObject } = core;
const coreRequire = createRequire(resolve(pluginRoot, 'packages/core/package.json'));
const { parse: parseYaml } = coreRequire('yaml');
const { minimatch } = coreRequire('minimatch');
const typescript = coreRequire('typescript');

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/**
 * Normalize a project-relative path to forward slashes (POSIX). Project-scanner
 * always emits forward slashes; we re-normalize to keep this script
 * cross-platform.
 */
function toPosix(p) {
  const separators = process.platform === 'win32' ? /[\\/]/ : /\//;
  return p.split(separators).filter(Boolean).join('/');
}

/**
 * Validate and normalize the optional selective-analysis path list. Keeping
 * this strict prevents an incremental caller from accidentally asking the
 * extractor to read outside projectRoot or silently miss a typo.
 */
function selectAnalysisFiles(files, analysisPaths) {
  if (analysisPaths === undefined) return files;
  if (!Array.isArray(analysisPaths)) {
    throw new Error('Invalid input: analysisPaths must be an array when provided');
  }

  const filesByPath = new Map();
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || file.path.length === 0) {
      throw new Error('Invalid input: every files entry must contain a non-empty path');
    }
    filesByPath.set(toPosix(file.path), file);
  }

  const selected = [];
  const seen = new Set();
  for (const rawPath of analysisPaths) {
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      throw new Error('Invalid input: every analysisPaths entry must be a non-empty string');
    }
    // Use the host's path semantics here. On POSIX, backslashes and drive-like
    // prefixes are ordinary project-relative filename characters; on Windows,
    // path.isAbsolute also rejects drive-rooted and root-relative paths.
    if (isAbsolute(rawPath)) {
      throw new Error(`Invalid input: analysisPaths entry must be project-relative: ${rawPath}`);
    }
    const path = toPosix(rawPath);
    if (!path || path.split('/').some(part => part === '..')) {
      throw new Error(`Invalid input: analysisPaths entry escapes projectRoot: ${rawPath}`);
    }
    const file = filesByPath.get(path);
    if (!file) {
      throw new Error(`Invalid input: analysisPaths entry is not present in files: ${rawPath}`);
    }
    if (!seen.has(path)) {
      seen.add(path);
      selected.push(file);
    }
  }
  return selected;
}

// ECMAScript relational string comparison is lexicographic over UTF-16 code
// units, so path ordering is stable across ICU versions, locales, and hosts.
function comparePaths(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Join a directory with a relative segment, normalizing `.`/`..` segments and
 * returning a forward-slash POSIX path. Anchored at project root (no leading
 * slash). Returns '' if the path walks above the project root.
 */
function resolveRelative(dir, rel) {
  const parts = (dir ? dir.split('/').filter(Boolean) : []).concat(
    rel.split('/').filter(Boolean),
  );
  const stack = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return '';
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

/**
 * Return the directory portion of a project-relative path (no trailing slash,
 * '' for top-level files).
 */
function dirOf(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}

// ---------------------------------------------------------------------------
// Config loading
//
// Cached once at startup. Per-file resolvers consume these values; they MUST
// NOT re-read these files (a 1000-file project would otherwise re-parse the
// same config 1000 times).
// ---------------------------------------------------------------------------

function parseTsConfigText(raw, filename, cache) {
  parseJsoncObject(raw, filename);
  const fail = diagnostic => {
    throw new Error(`${filename}: ${typescript.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`);
  };
  const parsed = typescript.getParsedCommandLineOfConfigFile(filename, {}, {
    ...typescript.sys,
    readFile(path) {
      const text = typescript.sys.readFile(path);
      if (text !== undefined) parseJsoncObject(text, path);
      return text;
    },
    onUnRecoverableConfigFileDiagnostic: fail,
  }, cache);
  const error = parsed.errors.find(diagnostic => ![18002, 18003].includes(diagnostic.code));
  if (error) fail(error);
  const options = parsed.options;
  return {
    paths: new Map(Object.entries(options.paths ?? {})),
    pathsBase: options.baseUrl ?? options.pathsBasePath ?? dirname(filename),
    baseUrl: options.baseUrl,
    moduleKind: typescript.ModuleKind[options.module]?.toLowerCase() ?? null,
    moduleResolution: typescript.getEmitModuleResolutionKind(options),
    customConditions: options.customConditions ?? [],
  };
}

/**
 * Load every `tsconfig.json` discovered in the input file list and parse
 * each, following its relative `extends` chain. Returns
 * `Map<dirPath, { paths, pathsBase }>` keyed by the project-relative POSIX
 * directory containing the tsconfig (empty string for a root-level
 * tsconfig.json). `pathsBase` is the project-relative POSIX directory that
 * `paths` targets resolve against; it may point above the project root when
 * the aliases come from a base config outside it (scanning one package of a
 * monorepo whose aliases live in the repo-root `tsconfig.base.json`).
 *
 * `paths` keys keep their trailing `*` wildcards intact (e.g. `"@/*"`); the
 * resolver matches them by prefix. Values are arrays because tsconfig
 * allows multiple targets per alias.
 *
 * WHY plural: pnpm/yarn workspace monorepos commonly carry per-package
 * tsconfig.json files with package-scoped `paths` aliases. Loading only
 * the root tsconfig would (1) miss aliases defined in sub-packages and
 * (2) erroneously apply root aliases to files in sub-packages that
 * redefine them. Per-importer walk-up is the only correct behavior.
 *
 * Returns an empty map if no tsconfigs are found — many JS-only projects
 * have none, and relative imports still resolve without one. Malformed
 * tsconfigs stop extraction before an incomplete import map is written.
 * `jsconfig.json` supplies aliases when its directory has no tsconfig.json.
 */
async function loadTsConfigs(projectRoot, files) {
  const out = new Map();
  const cache = new Map();
  const warnings = [];
  const failures = [];
  // Collect the candidate paths in the original file order before reading,
  // so warning emit order matches the previous sequential implementation.
  const candidates = new Map();
  for (const f of files) {
    const p = toPosix(f.path);
    const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
    if (base !== 'tsconfig.json' && base !== 'jsconfig.json') continue;
    const absPath = join(projectRoot, p);
    const directory = dirOf(p);
    if (base === 'tsconfig.json' || !candidates.has(directory)) {
      candidates.set(directory, { key: p, absPath });
    }
  }
  const reads = await readFilesParallel([...candidates.values()]);
  for (const { key: p, raw, err } of reads) {
    const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
    if (err) {
      failures.push({ path: p, stage: 'resolver-config-read', message: err.message });
      // absPath isn't carried through the helper return shape; reconstruct it.
      warnings.push(
        `Warning: extract-import-map: ${base} at ${join(projectRoot, p)} failed ` +
        `to read (${err.message}) — path aliases from this config will ` +
        `not be applied — relative imports unaffected\n`,
      );
      continue;
    }
    const parsed = parseTsConfigText(raw, resolve(projectRoot, p), cache);
    out.set(dirOf(p), parsed);
  }
  return { configs: out, warnings, failures };
}

/**
 * Load every `go.mod` discovered in the input file list and extract its
 * `module <name>` line. Returns `Map<dirPath, moduleName>` where `dirPath`
 * is the project-relative POSIX directory containing the go.mod (empty
 * string for a root-level go.mod).
 *
 * WHY plural: multi-service / multi-module repositories (e.g. Google's
 * microservices-demo) have one go.mod per service. The resolver dispatches
 * per importer by walking up to the nearest go.mod, so a single root-only
 * lookup misses every file that lives inside a sub-module.
 *
 * Files outside the discovered `files[]` are ignored — the project-scanner
 * is the single source of truth for what the user considers part of the
 * project. On read failure for a discovered go.mod we silently skip that
 * entry; the per-file resolver will surface the "no ancestor go.mod" warning
 * if it matters for any importer.
 *
 * Example go.mod:
 *   module github.com/foo/bar
 *   go 1.21
 *
 * The resolver uses each module's prefix to translate
 * `import "github.com/foo/bar/x"` into the project-internal `x/<file>.go`.
 */
async function loadGoModules(projectRoot, files) {
  const out = new Map();
  // loadGoModules currently emits no warnings (read failures are silently
  // skipped — per-file resolvers surface "no ancestor go.mod" later), but
  // the `{ data, warnings }` shape matches loadTsConfigs / loadPhpAutoloads
  // so the concurrent caller in buildResolutionContext can drain them
  // uniformly in canonical order.
  const warnings = [];
  const failures = [];
  const candidates = [];
  for (const f of files) {
    const p = toPosix(f.path);
    const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
    if (base !== 'go.mod') continue;
    const absPath = join(projectRoot, p);
    if (!existsSync(absPath)) continue;
    candidates.push({ key: p, absPath });
  }
  const reads = await readFilesParallel(candidates);
  for (const { key: p, raw, err } of reads) {
    if (err) {
      failures.push({ path: p, stage: 'resolver-config-read', message: err.message });
      warnings.push(
        `Warning: extract-import-map: go.mod at ${join(projectRoot, p)} failed ` +
        `to read (${err.message}) — Go module imports may not resolve\n`,
      );
      continue;
    }
    let moduleName = '';
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.replace(/\/\/.*$/, '').trim();
      if (!trimmed.startsWith('module ')) continue;
      moduleName = trimmed.slice('module '.length).trim();
      break;
    }
    if (!moduleName) {
      failures.push({
        path: p,
        stage: 'resolver-config-parse',
        message: 'module directive missing',
      });
      warnings.push(
        `Warning: extract-import-map: go.mod at ${join(projectRoot, p)} has no ` +
        `module directive — Go module imports may not resolve\n`,
      );
      continue;
    }
    out.set(dirOf(p), moduleName);
  }
  return { modules: out, warnings, failures };
}

/**
 * Parse Swift Package.swift target declarations just enough for import-map
 * resolution. Swift imports modules, and SwiftPM target names are module names.
 * The common convention is `Sources/<Target>`, but packages can override the
 * source directory with `path: "..."`; without this light manifest pass those
 * custom targets would stay disconnected.
 *
 * This is intentionally a focused parser, not a Swift evaluator. It handles
 * `.target(...)`, `.executableTarget(...)`, and `.testTarget(...)` calls with
 * literal `name:` and optional literal `path:` arguments.
 */
function parseSwiftPackageTargets(raw) {
  const targets = [];
  const callRe = /\.(target|executableTarget|testTarget)\s*\(/g;
  let match;

  while ((match = callRe.exec(raw)) !== null) {
    const kind = match[1];
    const bodyStart = callRe.lastIndex;
    let depth = 1;
    let i = bodyStart;
    let inString = false;
    let quote = '';
    let escaped = false;

    for (; i < raw.length; i++) {
      const ch = raw[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === quote) {
          inString = false;
        }
        continue;
      }

      if (ch === '"' || ch === "'") {
        inString = true;
        quote = ch;
        continue;
      }
      if (ch === '(') depth += 1;
      if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }

    const body = raw.slice(bodyStart, i);
    callRe.lastIndex = i + 1;

    const name = body.match(/\bname\s*:\s*"([^"]+)"/)?.[1];
    if (!name) continue;
    const explicitPath = body.match(/\bpath\s*:\s*"([^"]+)"/)?.[1];
    const defaultRoot = kind === 'testTarget' ? 'Tests' : 'Sources';
    targets.push({
      name,
      path: explicitPath || `${defaultRoot}/${name}`,
    });
  }

  return targets;
}

async function loadSwiftPackageTargets(projectRoot, files) {
  const targets = new Map();
  const warnings = [];
  const failures = [];
  const candidates = [];

  for (const f of files) {
    const p = toPosix(f.path);
    const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
    if (base !== 'Package.swift') continue;
    const absPath = join(projectRoot, p);
    if (!existsSync(absPath)) continue;
    candidates.push({ key: p, absPath });
  }

  const reads = await readFilesParallel(candidates);
  for (const { key: p, raw, err } of reads) {
    if (err) {
      failures.push({ path: p, stage: 'resolver-config-read', message: err.message });
      warnings.push(
        `Warning: extract-import-map: Package.swift at ${join(projectRoot, p)} failed ` +
        `to read (${err.message}) — Swift module imports may not resolve\n`,
      );
      continue;
    }
    const packageDir = dirOf(p);
    for (const target of parseSwiftPackageTargets(raw)) {
      const targetPath = resolveRelative(packageDir, target.path.replace(/\\/g, '/'));
      if (!targetPath) continue;
      if (!targets.has(target.name)) targets.set(target.name, new Set());
      targets.get(target.name).add(targetPath);
    }
  }

  return { targets, warnings, failures };
}

function parsePnpmWorkspaceGlobs(raw) {
  const manifest = parseYaml(raw);
  const packages = manifest?.packages;
  if (packages == null) return [];
  if (!Array.isArray(packages) || packages.some(pattern => typeof pattern !== 'string')) {
    throw new TypeError('pnpm-workspace.yaml packages must be an array of strings');
  }
  return packages;
}

function matchWorkspaceGlob(glob, dir) {
  return minimatch(dir, glob.replace(/^\.\//, '').replace(/\/+$/, ''), { nonegate: true });
}

/** npm drops an earlier ignore when a later positive pattern matches it. */
function getNpmWorkspacePatterns(globs) {
  const includes = [];
  let excludes = [];
  for (const raw of globs) {
    const negations = raw.match(/^!+/)?.[0].length ?? 0;
    const glob = raw.slice(negations).replace(/^\.?\/+/, '');
    if (!glob) continue;
    if (negations % 2) {
      excludes.push(glob);
    } else {
      excludes = excludes.filter(excluded => !matchWorkspaceGlob(excluded, glob));
      includes.push(glob);
    }
  }
  return { includes, excludes };
}

function selectsWorkspace(dir, { includes, excludes }) {
  return includes.some(glob => matchWorkspaceGlob(glob, dir))
    && !excludes.some(glob => matchWorkspaceGlob(glob, dir));
}

/**
 * Load npm/yarn/pnpm workspace packages from the manifests discovered in the
 * input file list.
 *
 * Workspace monorepos import sibling packages by package name (`@acme/shared`)
 * instead of by relative path. The mapping cannot come from `node_modules`:
 * that symlink tree only exists after an install, and the project-scanner's
 * `files` inventory is the single source of truth for what is part of the
 * project (#589). So instead: read the root `package.json#workspaces` (array
 * or `{ packages: [] }` yarn form) and the root `pnpm-workspace.yaml`, expand
 * their globs (brace alternations included) against the package.json
 * directories present in `files`, and index each matched package's `name`,
 * `exports`, `source`, `module`, and `main`.
 *
 * Returns `{ packages, warnings, failures }` where `packages` is a
 * `Map<packageName, { dir, packageJsonPath, exports, source, module, main }>`.
 * Duplicate package names keep the first declaration in `files` order so the
 * index is deterministic.
 *
 * Read/parse failures are only reported for the root manifests and for member
 * manifests selected by the include globs. A broken package.json elsewhere in
 * the inventory is ignored: callers such as the incremental pipeline abort on
 * any extraction failure, and an unrelated manifest must not be able to do so.
 */
async function loadWorkspacePackages(projectRoot, files) {
  const packages = new Map();
  const warnings = [];
  const failures = [];
  const rootCandidates = [];
  const memberCandidates = [];
  for (const f of files) {
    const p = toPosix(f.path);
    const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
    if (base !== 'package.json') {
      // pnpm only honors the workspace manifest at the workspace root. Nested
      // pnpm-workspace.yaml files belong to standalone sub-installs (this repo
      // ships one inside understand-anything-plugin/); their globs are relative
      // to that directory and must not leak into root-level package discovery.
      if (base !== 'pnpm-workspace.yaml' && base !== 'pnpm-workspace.yml') continue;
      if (dirOf(p) !== '') continue;
    }
    const absPath = join(projectRoot, p);
    if (!existsSync(absPath)) continue;
    (dirOf(p) === '' ? rootCandidates : memberCandidates).push({ key: p, absPath });
  }

  const reads = await readFilesParallel(rootCandidates);
  // Root workspace configuration is parsed before any member manifest: the
  // include globs it declares decide which member manifest failures are
  // actionable (see the matcher loop below).
  const rootPnpmManifests = [];
  let rootManifest = null;
  for (const read of reads) {
    const p = read.key;
    const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
    const isRootPackageJson = base === 'package.json' && dirOf(p) === '';
    if (!isRootPackageJson) {
      rootPnpmManifests.push(read);
      continue;
    }
    if (read.err) {
      failures.push({ path: p, stage: 'resolver-config-read', message: read.err.message });
      warnings.push(
        'Warning: extract-import-map: workspace package.json at ' + join(projectRoot, p) +
        ' failed to read (' + read.err.message + ') — workspace imports may not resolve\n',
      );
      continue;
    }
    try {
      const parsed = JSON.parse(read.raw.replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rootManifest = parsed;
      }
    } catch (parseErr) {
      failures.push({
        path: p,
        stage: 'resolver-config-parse',
        message: parseErr.message,
      });
      warnings.push(
        'Warning: extract-import-map: workspace package.json at ' + join(projectRoot, p) +
        ' failed to parse (' + parseErr.message + ') — workspace imports may not resolve\n',
      );
    }
  }

  // Root workspace globs. The root manifest is the project-root package.json;
  // a scan rooted at a subdirectory cannot see globs declared above it, so
  // only the root file is consulted (npm/yarn workspace semantics).
  const npmGlobs = [];
  if (rootManifest) {
    const workspaces = rootManifest.workspaces;
    if (Array.isArray(workspaces)) {
      for (const glob of workspaces) {
        if (typeof glob === 'string' && glob.length > 0) npmGlobs.push(glob);
      }
    } else if (
      workspaces && typeof workspaces === 'object' &&
      Array.isArray(workspaces.packages)
    ) {
      for (const glob of workspaces.packages) {
        if (typeof glob === 'string' && glob.length > 0) npmGlobs.push(glob);
      }
    } else if (workspaces !== undefined) {
      warnings.push(
        'Warning: extract-import-map: package.json at ' + join(projectRoot, 'package.json') +
        ' has an unsupported "workspaces" value — npm/yarn workspace globs will not be applied\n',
      );
    }
  }

  const npmPatterns = getNpmWorkspacePatterns(npmGlobs);

  // A repo can carry both formats. Resolve each manager's globs separately,
  // then index the union so an ignore in one format does not erase the other
  // manager's members. Root manifests are always reported on read/parse error.
  const pnpmPatterns = { includes: [], excludes: [] };
  let pnpmWorkspaceDetected = false;
  for (const manifest of rootPnpmManifests) {
    if (manifest.err) {
      failures.push({
        path: manifest.key,
        stage: 'resolver-config-read',
        message: manifest.err.message,
      });
      warnings.push(
        'Warning: extract-import-map: workspace manifest at ' + join(projectRoot, manifest.key) +
        ' failed to read (' + manifest.err.message + ') — workspace imports may not resolve\n',
      );
      continue;
    }
    const globs = parsePnpmWorkspaceGlobs(manifest.raw);
    if (globs === null) {
      failures.push({
        path: manifest.key,
        stage: 'resolver-config-parse',
        message: 'unsupported packages shape',
      });
      warnings.push(
        'Warning: extract-import-map: pnpm workspace manifest at ' +
        join(projectRoot, manifest.key) + ' failed to parse — pnpm workspace globs ' +
        'will not be applied\n',
      );
      continue;
    }
    for (const glob of globs) {
      if (glob.startsWith('!')) pnpmPatterns.excludes.push(glob.slice(1));
      else pnpmPatterns.includes.push(glob);
    }
    pnpmWorkspaceDetected = true;
  }

  // pnpm lists the root project in `pnpm ls -r`, so a named root package is
  // importable by children. Index it last to keep member-first duplicate order.
  const addPnpmRootPackage = () => {
    const name = rootManifest && typeof rootManifest.name === 'string' ? rootManifest.name : '';
    if (!pnpmWorkspaceDetected || name.length === 0 || packages.has(name)) return;
    packages.set(name, {
      dir: '',
      packageJsonPath: 'package.json',
      exports: rootManifest.exports,
      source: typeof rootManifest.source === 'string' ? rootManifest.source : undefined,
      module: typeof rootManifest.module === 'string' ? rootManifest.module : undefined,
      main: typeof rootManifest.main === 'string' ? rootManifest.main : undefined,
    });
  };

  if (npmPatterns.includes.length === 0 && pnpmPatterns.includes.length === 0) {
    addPnpmRootPackage();
    return { packages, warnings, failures };
  }

  const selected = memberCandidates.filter(member => {
    const dir = dirOf(member.key);
    return selectsWorkspace(dir, npmPatterns) || selectsWorkspace(dir, pnpmPatterns);
  });
  const memberManifests = [];
  for (let i = 0; i < selected.length; i += 24) {
    memberManifests.push(...await readFilesParallel(selected.slice(i, i + 24)));
  }
  for (const member of memberManifests) {
    const dir = dirOf(member.key);
    if (member.err) {
      failures.push({
        path: member.key,
        stage: 'resolver-config-read',
        message: member.err.message,
      });
      warnings.push(
        'Warning: extract-import-map: workspace package.json at ' + join(projectRoot, member.key) +
        ' failed to read (' + member.err.message + ') — workspace imports may not resolve\n',
      );
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(member.raw.replace(/^\uFEFF/, ''));
    } catch (parseErr) {
      failures.push({
        path: member.key,
        stage: 'resolver-config-parse',
        message: parseErr.message,
      });
      warnings.push(
        'Warning: extract-import-map: workspace package.json at ' + join(projectRoot, member.key) +
        ' failed to parse (' + parseErr.message + ') — workspace imports may not resolve\n',
      );
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    let name = typeof parsed.name === 'string' ? parsed.name : '';
    if (!name && selectsWorkspace(dir, npmPatterns)) {
      const parent = posix.basename(posix.dirname(dir));
      const base = posix.basename(dir);
      name = parent.startsWith('@') ? parent + '/' + base : base;
    }
    if (!name || packages.has(name)) continue;
    packages.set(name, {
      dir,
      packageJsonPath: member.key,
      exports: parsed.exports,
      source: typeof parsed.source === 'string' ? parsed.source : undefined,
      module: typeof parsed.module === 'string' ? parsed.module : undefined,
      main: typeof parsed.main === 'string' ? parsed.main : undefined,
    });
  }

  addPnpmRootPackage();

  return { packages, warnings, failures };
}

/**
 * Walk up from `startDir` (project-relative POSIX, '' for project root)
 * and return the DEEPEST ancestor directory that exists as a key in
 * `configMap`, or undefined if no ancestor matches.
 *
 * Determinism: ancestors are inspected from deepest to shallowest, so the
 * deepest match is always picked. This matches the way TS/JS / PHP / Go
 * tools resolve nearest config in the wild ("nearest enclosing").
 *
 * Defensive note: if multiple distinct keys somehow share a depth (cannot
 * happen with proper directory paths, but a malformed input could), the
 * caller is expected to have normalized the keys. We do not re-sort here
 * because the iteration order is determined by depth alone.
 */
function findNearestConfigDir(startDir, configMap) {
  if (configMap.size === 0) return undefined;
  // Walk ancestors from the importer's directory up to the project root.
  // Slicing the parts array gives every prefix; we test each from longest
  // to shortest so the deepest match wins.
  const parts = startDir ? startDir.split('/').filter(Boolean) : [];
  for (let i = parts.length; i >= 0; i--) {
    const ancestor = parts.slice(0, i).join('/');
    if (configMap.has(ancestor)) return ancestor;
  }
  return undefined;
}

/**
 * Resolution context shared across all per-file resolver calls. Holds:
 *  - fileSet: Set<string> of every input file's posix path
 *  - tsConfigs: Map<dir, { paths, pathsBase }> from every tsconfig.json in
 *    `files[]`, with `extends` chains applied. Per-import resolution walks
 *    up from the importer to the nearest enclosing tsconfig.
 *  - goModules: Map<dir, moduleName> from every go.mod in `files[]`.
 *  - phpAutoloads: Map<dir, autoloadMap> from every composer.json in
 *    `files[]`. Resolved paths are anchored at the composer's directory.
 *  - workspacePackages: Map<packageName, { dir, packageJsonPath, exports,
 *    source, module, main }> from the npm/yarn/pnpm workspace manifests in
 *    `files[]`. Bare specifiers matching a workspace package name resolve to
 *    that package's source entry / `exports` subpath instead of being
 *    treated as external (#589).
 *  - goFilesByDir: Map<dir, string[]> of .go files per directory (built
 *    once so Go's package-level import dispatch doesn't re-scan the file
 *    set per import).
 *
 * Build once; pass everywhere.
 */
async function buildResolutionContext(projectRoot, files) {
  projectRoot = realpathSync.native(projectRoot);
  const fileSet = new Set(files.map(f => toPosix(f.path)));

  // These config-loader passes are independent and each does its own
  // batched parallel I/O; run them concurrently so the wait for a slow
  // tsconfig.json read doesn't block go.mod / composer.json / SwiftPM scanning.
  //
  // Each loader BUFFERS warnings into a private array rather than writing
  // them to stderr inline. If a loader streamed warnings directly during
  // the concurrent passes, lines from independent loader families could
  // interleave based on I/O timing — that would break the pre-PR
  // deterministic order (ts → go → php → swift → workspace) and make stderr-diff
  // verification flaky. Drain the buffers in canonical order *after* Promise.all,
  // so a fixture with `(malformed tsconfig.json, malformed composer.json)`
  // always emits `tsconfig…\ncomposer…\n`, never the reverse.
  const [tsResult, goResult, phpResult, swiftResult, workspaceResult] = await Promise.all([
    loadTsConfigs(projectRoot, files),
    loadGoModules(projectRoot, files),
    loadPhpAutoloads(projectRoot, files),
    loadSwiftPackageTargets(projectRoot, files),
    loadWorkspacePackages(projectRoot, files),
  ]);
  for (const w of tsResult.warnings) process.stderr.write(w);
  for (const w of goResult.warnings) process.stderr.write(w);
  for (const w of phpResult.warnings) process.stderr.write(w);
  for (const w of swiftResult.warnings) process.stderr.write(w);
  for (const w of workspaceResult.warnings) process.stderr.write(w);
  const tsConfigs = tsResult.configs;
  const goModules = goResult.modules;
  const phpAutoloads = phpResult.autoloads;
  const workspacePackages = workspaceResult.packages;
  const typeScriptModuleFormats = new Map();
  const packageJsonCache = typescript.createModuleResolutionCache(projectRoot, path => path).getPackageJsonInfoCache();
  for (const file of files) {
    if (file.fileCategory !== 'code' || !/[.][cm]?tsx?$/i.test(file.path)) continue;
    const configDir = findNearestConfigDir(dirOf(toPosix(file.path)), tsConfigs);
    const config = tsConfigs.get(configDir);
    if (!/^node(?:16|18|20|next)$/.test(config?.moduleKind ?? '')) continue;
    typeScriptModuleFormats.set(file.path, typescript.getImpliedNodeFormatForFile(
      resolve(projectRoot, file.path), packageJsonCache, typescript.sys, { module: typescript.ModuleKind.NodeNext },
    ));
  }

  // Index .go files by their parent directory so the Go resolver can
  // expand a package-level import to all member .go files in O(1).
  const goFilesByDir = new Map();
  for (const f of files) {
    if (!f.path.endsWith('.go')) continue;
    const p = toPosix(f.path);
    const d = dirOf(p);
    if (!goFilesByDir.has(d)) goFilesByDir.set(d, []);
    goFilesByDir.get(d).push(p);
  }
  for (const arr of goFilesByDir.values()) {
    arr.sort(comparePaths);
  }

  // Build per-extension suffix indices for dotted-FQN resolvers (Java,
  // Kotlin, Scala, C#). Indexed once; reused for every import dispatch.
  const javaIndex = buildSuffixIndex(files, p => p.endsWith('.java'));
  const kotlinIndex = buildSuffixIndex(files, p => p.endsWith('.kt'));
  const scalaFilePredicate = p => p.endsWith('.scala') || p.endsWith('.sc');
  const scalaIndex = buildSuffixIndex(files, scalaFilePredicate);
  const scalaPackageIndex = buildPackageIndex(files, scalaFilePredicate);
  const csIndex = buildSuffixIndex(files, p => p.endsWith('.cs'));
  const swiftModuleIndex = buildSwiftModuleIndex(files, swiftResult.targets);

  return {
    projectRoot,
    fileSet,
    tsConfigs,
    typeScriptModuleFormats,
    goModules,
    goFilesByDir,
    javaIndex,
    kotlinIndex,
    scalaIndex,
    scalaPackageIndex,
    csIndex,
    swiftModuleIndex,
    failures: [
      ...tsResult.failures,
      ...goResult.failures,
      ...phpResult.failures,
      ...swiftResult.failures,
      ...workspaceResult.failures,
    ],
    phpAutoloads,
    workspacePackages,
    // Dedupe Sets for one-time-per-file warnings. Keyed by importer file
    // path. Mutated by resolvers.
    _warnedNoRustCrateRoot: new Set(),
    _warnedNoGoModule: new Set(),
  };
}

// ---------------------------------------------------------------------------
// TypeScript / JavaScript resolver
//
// Handles:
//   - Relative imports: `import x from './foo'` -> `<dir>/foo` + ext probes
//   - tsconfig path aliases: `import x from '@/foo'` -> `<baseUrl>/<target>/foo`
//
// `imp.source` from tree-sitter is the literal string content of the import
// path (no quotes). We don't need to redo the regex work — we just classify
// the source string and dispatch.
// ---------------------------------------------------------------------------

// Extensions probed when the import has no extension. The order mirrors the
// historical project-scanner prose so behavior matches existing fixtures.
const TS_EXT_PROBES = [
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '/index.ts', '/index.tsx', '/index.js', '/index.jsx',
];

/**
 * NodeNext / Node16 / Bundler-with-explicit-extensions ESM TypeScript convention:
 * TypeScript does NOT rewrite import specifiers during compilation, so source
 * files import their COMPILED specifier (`./config.js`) even when only
 * `./config.ts` exists on disk. We map each compiled-output extension to the
 * TS source extensions that could have produced it, in priority order.
 *
 * Without this rewrite, ESM-TS projects (which is now the default for any new
 * TS project) end up with a near-edgeless knowledge graph because every
 * project-internal import fails to resolve. (#294)
 */
const NODENEXT_REWRITES = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.jsx': ['.tsx', '.jsx'],
  '.mjs': ['.mts', '.mjs', '.ts'],
  '.cjs': ['.cts', '.cjs', '.ts'],
};

/**
 * Try ext probes against the file set for the given base path. Returns the
 * first matching project-relative path, or null. If the base path already has
 * a code extension AND exists in the file set, returns it directly.
 *
 * For NodeNext-style imports (`./foo.js` where only `./foo.ts` exists), apply
 * the source-extension rewrite — see NODENEXT_REWRITES above.
 */
function probeWithExtensions(basePath, fileSet) {
  if (!basePath) return null;
  // Exact match (import already had an extension that resolves on disk)
  if (fileSet.has(basePath)) return basePath;

  // NodeNext rewrite: if the basePath ends with a compiled-output extension
  // but no such file exists, try the corresponding source extensions. We do
  // this BEFORE the legacy "append extensions" loop because for an import
  // like `./foo.js`, appending `.ts` would produce `foo.js.ts` (always wrong)
  // while the correct candidate is `foo.ts`.
  for (const [outExt, srcExts] of Object.entries(NODENEXT_REWRITES)) {
    if (!basePath.endsWith(outExt)) continue;
    const stem = basePath.slice(0, -outExt.length);
    for (const srcExt of srcExts) {
      const candidate = stem + srcExt;
      if (fileSet.has(candidate)) return candidate;
    }
    // The basePath had an explicit compiled extension — don't fall through
    // to the "append extensions" loop, which would produce nonsense like
    // `foo.js.ts`. If NodeNext rewrite didn't find anything, return null.
    return null;
  }

  for (const ext of TS_EXT_PROBES) {
    const candidate = basePath + ext;
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Workspace package resolver (npm / yarn / pnpm workspaces)
//
// Workspace monorepos import sibling packages by package name (`@acme/shared`)
// instead of by relative path. Those specifiers are not external — they point
// at another scanned directory — but `node_modules` symlinks are install
// artifacts and can never be probed here, so the mapping comes from the
// workspace manifests indexed in `ctx.workspacePackages` (#589).
//
// Entry-point order deliberately prefers SOURCE over build output: `main`
// usually points into gitignored `dist/`, which the scan never contains, so
// resolving there would create a dangling edge. `probeWithExtensions()` is the
// final gate in every branch — a candidate missing from the scanned file set
// resolves to null and falls through to the next candidate.
// ---------------------------------------------------------------------------

// Condition keys honored inside `exports` objects. Node evaluates the keys of
// a condition object in the order the manifest declares them, not by a global
// ranking: `{ "node": ..., "import": ... }` selects the node target while
// `{ "import": ..., "node": ... }` selects the import one. `runtime` holds the
// conditions Node itself matches for each consumer; `module`/`types` are
// non-runtime fallbacks probed only when no runtime key matched. `source` is
// a bundler convention that the scan deliberately prefers over build output
// and is handled separately in `workspaceExportTargets`.
//
// ESM imports and CommonJS `require()` resolve through different runtime
// sets: a dual package can point them at different builds.
const WORKSPACE_NODE_CONDITIONS = ['node', 'node-addons', 'default'];
// Older Node 22 releases (or Node with require(esm) disabled) do not
// activate module-sync, even for imports.
if (process.features.require_module) WORKSPACE_NODE_CONDITIONS.push('module-sync');
const WORKSPACE_IMPORT_CONDITIONS = {
  runtime: new Set(['import', ...WORKSPACE_NODE_CONDITIONS]),
  fallback: new Set(['module', 'types']),
};
const WORKSPACE_REQUIRE_CONDITIONS = {
  runtime: new Set(['require', ...WORKSPACE_NODE_CONDITIONS]),
  fallback: new Set(['module', 'types']),
};

/**
 * Flatten an `exports` target (string | condition object | array) into the
 * candidate strings to probe, in the order the manifest declares them.
 * Unknown conditions are ignored. `source` (bundler convention) is kept ahead
 * of runtime conditions, runtime keys follow manifest order, and non-runtime
 * fallbacks (`module`, `types`) are appended last. Nested condition objects are
 * flattened recursively so `{ "import": { "types": ..., "default": ... } }`
 * works.
 */
function workspaceExportTargets(value, conditions) {
  const runtime = [];
  const fallback = [];
  function visit(target, fallbackOnly = false) {
    if (target === null) return true;
    if (typeof target === 'string') {
      (fallbackOnly ? fallback : runtime).push(target);
      return;
    }
    if (Array.isArray(target)) {
      const before = runtime.length + fallback.length;
      let blocked = target.length === 0;
      for (const entry of target) blocked = visit(entry, fallbackOnly) || blocked;
      return blocked && runtime.length + fallback.length === before;
    }
    if (!target || typeof target !== 'object') return;
    const keys = Object.keys(target);
    if (keys.includes('source') && visit(target.source, fallbackOnly)) return true;
    for (const key of keys) {
      if (conditions.runtime.has(key) && visit(target[key], fallbackOnly)) return true;
    }
    for (const key of keys) {
      if (conditions.fallback.has(key)) visit(target[key], true);
    }
  }
  const blocked = visit(value);
  if (blocked && runtime.length === 0) return [];
  return [...runtime, ...fallback];
}

/** Whether a candidate stays inside a package directory ('' = pnpm workspace root). */
function isWorkspaceTargetContained(dir, candidate) {
  if (dir === '') return candidate !== '..' && !candidate.startsWith('../') && !candidate.startsWith('/');
  return candidate.startsWith(dir + '/');
}

/**
 * Probe one package-relative target string against the scanned file set.
 * Returns null when the target escapes the package directory or is not a
 * scanned file (e.g. `main: "dist/index.js"` in a build-output-only tree).
 */
function probeWorkspaceTarget(dir, target, ctx, legacyEntry = false) {
  if (typeof target !== 'string' || target.length === 0) return null;
  const candidate = posix.normalize(posix.join(dir, target));
  const probe = legacyEntry ? candidate.replace(/\/+$/, '') : candidate;
  // A legacy entry can point to the package root. Probe its index directly
  // so a sibling file named after the directory cannot become the entry.
  if (legacyEntry && probe === (dir || '.')) {
    return probeWithExtensions(posix.join(dir, 'index'), ctx.fileSet);
  }
  // Ordinary exports and entry targets still have to stay inside the package.
  if (!isWorkspaceTargetContained(dir, candidate)) return null;
  return probeWithExtensions(probe, ctx.fileSet);
}

/**
 * Return the candidate targets for a package's ROOT export.
 *
 * Node's `exports` field has three root-export grammars:
 *   - A subpath map: every key starts with "." (".", "./sub", ...); the
 *     package root is the "." entry.
 *   - A top-level condition object: no subpath keys at all, e.g.
 *     `{ "import": "./src/public.ts", "default": "./dist/index.js" }`. The
 *     whole object describes the root export.
 *   - An array of target strings (or nested condition objects): a fallback
 *     list for the root export.
 * A plain string is shorthand for the single root target. Returns [] when the
 * package declares no resolvable root export, leaving the caller's
 * `source`/`module`/`main`/conventional fallbacks in charge.
 */
function workspaceRootExportTargets(exports, conditions) {
  if (typeof exports === 'string') return [exports];
  if (Array.isArray(exports)) return workspaceExportTargets(exports, conditions);
  if (!exports || typeof exports !== 'object') return [];
  if (Object.prototype.hasOwnProperty.call(exports, '.')) {
    return workspaceExportTargets(exports['.'], conditions);
  }
  const keys = Object.keys(exports);
  if (keys.length === 0 || keys.some(key => key.startsWith('.'))) return [];
  return workspaceExportTargets(exports, conditions);
}

/**
 * Resolve the package-root specifier (`@acme/shared`) to a source file.
 * Order: root `exports` (see `workspaceRootExportTargets`) →
 * `package.json#source/module/main` → conventional `src/index` / `index`,
 * each probed against the scanned inventory. `isRequire` selects the
 * CommonJS condition family inside `exports` and the CommonJS metadata entry
 * in the legacy fallback: `module` is the ESM entry, `main` the CommonJS one.
 */
function resolveWorkspaceEntry(pkg, ctx, isRequire, conditions) {
  const rootTargets = workspaceRootExportTargets(pkg.exports, conditions);
  if (pkg.exports != null && rootTargets.length === 0) return null;
  for (const target of rootTargets) {
    const probed = probeWorkspaceTarget(pkg.dir, target, ctx);
    if (probed) return probed;
  }
  const entryFields = isRequire ? ['source', 'main', 'module'] : ['source', 'module', 'main'];
  for (const field of entryFields) {
    const probed = probeWorkspaceTarget(pkg.dir, pkg[field], ctx, true);
    if (probed) return probed;
  }
  for (const fallback of ['src/index', 'index']) {
    const probed = probeWithExtensions(posix.join(pkg.dir, fallback), ctx.fileSet);
    if (probed) return probed;
  }
  return null;
}

/**
 * Split a bare specifier into its package name and subpath. Scoped packages
 * consume two segments (`@acme/shared/utils` → name `@acme/shared`, subpath
 * `utils`); unscoped packages consume one (`utils/x` → name `utils`, subpath
 * `x`). Returns null for malformed scoped specifiers.
 */
function splitWorkspaceSpecifier(specifier) {
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) {
    if (parts.length < 2 || parts[1].length === 0) return null;
    return { name: parts[0] + '/' + parts[1], subpath: parts.slice(2).join('/') };
  }
  return { name: parts[0], subpath: parts.slice(1).join('/') };
}

/**
 * Whether a bare specifier is a Node.js builtin module (or a builtin subpath
 * such as `util/types`). Builtins always win over `node_modules` in Node's
 * algorithm, so a workspace package that happens to share a builtin's name
 * (e.g. a local `util` package) must never capture `import util from 'util'`.
 */
function isNodeBuiltinSpecifier(specifier) {
  return specifier.startsWith('node:') || isBuiltin(specifier);
}

/** The exact key wins; wildcard ties prefer the longer prefix, then the longer key. */
function matchWorkspaceSubpathExport(exports, key) {
  if (Object.prototype.hasOwnProperty.call(exports, key)) {
    return { value: exports[key], capture: null };
  }
  let best = null;
  for (const pattern of Object.keys(exports)) {
    const star = pattern.indexOf('*');
    if (!pattern.startsWith('./') || star < 0 || star !== pattern.lastIndexOf('*')) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!key.startsWith(prefix) || !key.endsWith(suffix)
      || key.length <= prefix.length + suffix.length) continue;
    if (best && (star < best.star || (star === best.star && pattern.length <= best.length))) continue;
    best = { star, length: pattern.length, value: exports[pattern],
      capture: key.slice(star, key.length - suffix.length) };
  }
  return best;
}

/**
 * Resolve a bare specifier against the workspace package index. Returns the
 * resolved project-relative path, or null when the specifier is external or
 * the workspace target is not in the scanned file set.
 *
 * Deep imports consult the matched package's `exports` map first — a subpath
 * can point anywhere inside the package, so joining the subpath onto the
 * package directory would miss targets like `./sub: ./src/features/sub.ts` —
 * then fall back to `dir/<subpath>` and `dir/src/<subpath>` probes.
 * `isRequire` selects the CommonJS condition family for require() sources.
 */
function resolveWorkspaceImport(specifier, ctx, isRequire = false, config) {
  const baseConditions = isRequire ? WORKSPACE_REQUIRE_CONDITIONS : WORKSPACE_IMPORT_CONDITIONS;
  const conditions = {
    runtime: new Set([
      ...(config?.moduleResolution === typescript.ModuleResolutionKind.Bundler
        ? [isRequire ? 'require' : 'import', 'default'] : baseConditions.runtime),
      ...(config?.customConditions ?? []),
    ]),
    fallback: baseConditions.fallback,
  };
  if (!ctx.workspacePackages || ctx.workspacePackages.size === 0) return null;
  // Builtins are external even when a workspace package has the same name.
  if (isNodeBuiltinSpecifier(specifier)) return null;
  const directoryOnly = specifier.endsWith('/');
  if (directoryOnly && !isRequire) return null;
  const split = splitWorkspaceSpecifier(directoryOnly ? specifier.replace(/\/+$/, '') : specifier);
  if (!split) return null;
  const pkg = ctx.workspacePackages.get(split.name);
  if (!pkg || (directoryOnly && pkg.exports != null)) return null;
  if (split.subpath === '') return resolveWorkspaceEntry(pkg, ctx, isRequire, conditions);

  if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
    const key = './' + split.subpath;
    const match = matchWorkspaceSubpathExport(pkg.exports, key);
    if (!match || match.value === null) return null;
    if (match) {
      const targets = workspaceExportTargets(match.value, conditions);
      if (targets.length === 0) return null;
      for (const target of targets) {
        const expanded = match.capture === null ? target : target.replaceAll('*', () => match.capture);
        const probed = probeWorkspaceTarget(pkg.dir, expanded, ctx);
        if (probed) return probed;
      }
    }
  } else if (pkg.exports != null) {
    return null;
  }

  for (const base of [
    posix.join(pkg.dir, split.subpath),
    posix.join(pkg.dir, 'src', split.subpath),
  ]) {
    const normalized = posix.normalize(base);
    // Defensive: a subpath containing `..` must not escape the package.
    if (!isWorkspaceTargetContained(pkg.dir, normalized)) continue;
    const target = directoryOnly ? posix.join(normalized, 'index') : normalized;
    const probed = probeWithExtensions(target, ctx.fileSet);
    if (probed) return probed;
  }
  return null;
}

/**
 * Resolve a TypeScript / JavaScript import. Returns project-relative resolved
 * path or null. External packages return null.
 *
 * `isRequire` marks specifiers recovered from CommonJS `require()` calls so
 * workspace package `exports` resolution honors the `require` condition family
 * instead of the ESM `import` one.
 *
 * Path-alias resolution walks up from the importer's directory to find the
 * nearest enclosing tsconfig.json (monorepo-friendly). `baseUrl`-relative
 * targets are anchored at THAT tsconfig's directory, matching the way the
 * TypeScript compiler resolves nested project configs.
 */
export function resolveTsJsImport(rawImport, file, ctx, isRequire = false, isDynamic = false) {
  if (!rawImport || typeof rawImport !== 'string') return null;
  const src = rawImport.trim();
  if (!src) return null;

  const importerDir = dirOf(toPosix(file.path));

  // Relative imports: ./foo, ../foo — tsconfig has no bearing here.
  if (src.startsWith('./') || src.startsWith('../')) {
    const base = resolveRelative(importerDir, src);
    return probeWithExtensions(base, ctx.fileSet);
  }

  // tsconfig path aliases. Walk up from the importer to find the nearest
  // tsconfig.json; its effective `paths` (own or inherited via `extends`)
  // resolve against `pathsBase`, the directory TypeScript anchors them to.
  // Without the walk-up, a root tsconfig would either swallow aliases that
  // belong to a sub-package or fail to apply sub-package-defined aliases.
  const tsConfigDir = findNearestConfigDir(importerDir, ctx.tsConfigs);
  const tsConfig = tsConfigDir === undefined ? undefined : ctx.tsConfigs.get(tsConfigDir);
  if (tsConfig) {
    const { paths, pathsBase } = tsConfig;
    if (paths && paths.size > 0) {
      const aliases = [...paths].filter(([alias]) => matchTsAlias(alias, src) !== null)
        .sort(([first], [second]) => Number(second === src) - Number(first === src)
          || second.indexOf('*') - first.indexOf('*'));
      for (const [alias, targets] of aliases.slice(0, 1)) {
        const aliasMatch = matchTsAlias(alias, src);
        if (aliasMatch === null) continue;
        for (const target of targets) {
          const mapped = applyTsAlias(target, aliasMatch);
          // Resolve through absolute paths: `pathsBase` may sit above the
          // project root (aliases inherited from a monorepo-root base config
          // while scanning one package) and its targets may point back into
          // the project. Normalizing also drops a leading "./" (#214).
          const candidate = toPosix(
            relative(ctx.projectRoot, resolve(ctx.projectRoot, pathsBase, mapped)),
          );
          // Defensive: tsconfig targets shouldn't escape the project root.
          if (!candidate || candidate.startsWith('..') || isAbsolute(candidate)) continue;
          const probed = probeWithExtensions(candidate, ctx.fileSet);
          if (probed) return probed;
        }
      }
    }
  }

  // Workspace monorepo packages: a bare specifier is not external when the
  // root manifest declares it as a workspace member. Consult the workspace
  // index before giving up; non-workspace bare specifiers still return null.
  const commonJsTs = (!isDynamic && /[.]cts$/i.test(file.path))
    || (/[.][cm]?tsx?$/i.test(file.path) && tsConfig?.moduleKind === 'commonjs')
    || (!isDynamic && ctx.typeScriptModuleFormats.get(file.path) === typescript.ModuleKind.CommonJS);
  const workspaceResolved = resolveWorkspaceImport(src, ctx, isRequire || commonJsTs, tsConfig);
  if (workspaceResolved) return workspaceResolved;

  // Bare specifier with no leading `./`, no alias match -> external package.
  return null;
}

/**
 * Match an import against a tsconfig paths alias. Aliases use `*` as a single
 * wildcard, e.g. `"@/*"` matches `"@/foo/bar"` with the wildcard = "foo/bar".
 * Aliases without `*` must match exactly. Returns the wildcard content
 * (possibly '') on match, null on no match.
 */
function matchTsAlias(alias, src) {
  const starIdx = alias.indexOf('*');
  if (starIdx === -1) {
    return src === alias ? '' : null;
  }
  const prefix = alias.slice(0, starIdx);
  const suffix = alias.slice(starIdx + 1);
  if (!src.startsWith(prefix)) return null;
  if (!src.endsWith(suffix)) return null;
  // Avoid double-counting when prefix+suffix length exceeds src length
  if (src.length < prefix.length + suffix.length) return null;
  return src.slice(prefix.length, src.length - suffix.length);
}

/**
 * Substitute the wildcard content into a tsconfig target. Mirror of
 * matchTsAlias — if the target has no `*`, return it as-is (rare, but valid).
 */
function applyTsAlias(target, wildcard) {
  const starIdx = target.indexOf('*');
  if (starIdx === -1) return target;
  return target.slice(0, starIdx) + wildcard + target.slice(starIdx + 1);
}

function stripJsLikeComments(content) {
  return content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

/**
 * Kotlin has no tree-sitter extractor in this project, so we collect its
 * import sources via a focused regex pass. Kotlin imports are syntactically
 * simple: one per line, `import x.y.Z` or `import x.y.Z as Alias` (or
 * `import x.y.*` for star imports). We capture the dotted FQN and let the
 * dotted resolver classify wildcards.
 *
 * The capture is a strict qualifiedName grammar — a leading identifier
 * followed by zero or more `.identifier` segments and an optional trailing
 * `.*` for star-imports. The looser `[\w.*]+` form previously here would
 * match pathological inputs like `import ...` or `import .foo`.
 */
const KOTLIN_IMPORT_RE =
  /^\s*import\s+(\w+(?:\.\w+)*(?:\.\*)?)(?:\s+as\s+\w+)?\s*$/gm;

function extractKotlinSources(content) {
  const sources = [];
  let m;
  KOTLIN_IMPORT_RE.lastIndex = 0;
  while ((m = KOTLIN_IMPORT_RE.exec(content)) !== null) {
    sources.push(m[1]);
  }
  return sources;
}

// ---------------------------------------------------------------------------
// Python resolver
//
// Tree-sitter's Python extractor emits one entry per import statement:
//   - `import a.b.c`          -> { source: 'a.b.c', specifiers: ['a.b.c'] }
//   - `from a.b.c import x,y` -> { source: 'a.b.c', specifiers: ['x','y'] }
//   - `from . import x`       -> { source: '', specifiers: ['x'] }
//   - `from .x import y`      -> { source: '.x', specifiers: ['y'] }
//   - `from ..pkg import y`   -> { source: '..pkg', specifiers: ['y'] }
//
// We can't tell relative from absolute by the source string alone — the dots
// could be a leading-dot relative source OR a literal `.` package separator.
// Python's lexical convention disambiguates: leading dots ALWAYS mean
// relative. Tree-sitter preserves leading dots verbatim in the source field,
// so we can dispatch on the prefix.
//
// Resolution rules:
//   1. Relative (starts with `.`): walk up parent dirs by leading-dot count,
//      then descend by the remaining dotted segments.
//   2. Absolute (no leading dot): walk up from the importer's directory,
//      trying EACH ancestor as a candidate Python root. The first ancestor
//      under which probing succeeds wins. This matches how multi-service
//      Python repos work in practice — each service directory acts as its
//      own root for unqualified `import sibling` style imports
//      (e.g. microservices-demo's per-service grpc stubs).
//
//      We don't gate this on setup.py / pyproject.toml detection. The
//      probe itself IS the test of whether the ancestor is a candidate
//      root: an absent module just continues the walk. The closest
//      ancestor where the import resolves wins, which gives importer
//      scope precedence (sibling files override remote candidates).
// ---------------------------------------------------------------------------

/**
 * Resolve a Python import. Unlike most resolvers this can produce multiple
 * matches (one for the package `__init__.py` plus one per submodule
 * specifier), so the signature differs: returns string[].
 *
 * Returns empty array for external/unresolved packages.
 */
export function resolvePythonImport(rawImport, specifiers, file, ctx) {
  if (typeof rawImport !== 'string') return [];
  const src = rawImport;
  const importerPath = toPosix(file.path);
  const importerDir = dirOf(importerPath);

  // Count leading dots; the rest is a dotted module path
  let dots = 0;
  while (dots < src.length && src.charCodeAt(dots) === 0x2e /* '.' */) dots++;
  const tail = src.slice(dots);
  const tailSegments = tail ? tail.split('.').filter(Boolean) : [];

  if (dots > 0) {
    // Relative import. `from . import x` (dots=1, tail='') walks up zero
    // directories (sibling level); `from .. import x` walks up one.
    // Relative imports are anchored at the importer's package, so we do
    // NOT do the per-root walk-up here — leading dots already encode the
    // exact anchor.
    const importerParts = importerDir ? importerDir.split('/').filter(Boolean) : [];
    const dropLevels = dots - 1;
    if (dropLevels > importerParts.length) {
      // Walked above the project root — unresolvable
      return [];
    }
    const baseParts = importerParts.slice(0, importerParts.length - dropLevels);

    // `from .[..] import x, y` with no dotted tail — specifiers are siblings
    // at `baseParts`. Probe directly without requiring `<baseParts>/__init__.py`
    // to exist: PEP 328 implicit namespace packages are common in modern
    // Python (no `__init__.py`), and `resolvePythonProbe` would otherwise
    // gate specifier resolution on the package marker and drop these imports.
    if (tailSegments.length === 0) {
      if (!Array.isArray(specifiers) || specifiers.length === 0) return [];
      const base = baseParts.join('/');
      const pkgInit = base ? `${base}/__init__.py` : '__init__.py';
      const matches = [];
      for (const spec of specifiers) {
        // Qualified specifiers (`Foo.bar`) skip; the surface name is what
        // tree-sitter records for `from . import x`.
        if (!spec || spec.includes('.')) continue;
        const usePkgInit =
          ctx.fileSet.has(pkgInit) && pkgInit !== toPosix(file.path) && !matches.includes(pkgInit);
        // `from . import *` binds the package's own names from `__init__.py`.
        if (spec === '*') {
          if (usePkgInit) matches.push(pkgInit);
          continue;
        }
        const subFile = base ? `${base}/${spec}.py` : `${spec}.py`;
        const subInit = base ? `${base}/${spec}/__init__.py` : `${spec}/__init__.py`;
        if (ctx.fileSet.has(subFile)) matches.push(subFile);
        else if (ctx.fileSet.has(subInit)) matches.push(subInit);
        // Not a submodule, so the name is defined in (or re-exported by)
        // the package itself: `from . import NAME` binds from `__init__.py`.
        else if (usePkgInit) matches.push(pkgInit);
      }
      return matches.filter((target) => target !== importerPath);
    }

    const moduleParts = baseParts.concat(tailSegments);
    return resolvePythonProbe(moduleParts, specifiers, ctx).filter((target) => target !== importerPath);
  }

  // Absolute import. Walk up from the importer's directory and try every
  // ancestor that could be a sys.path root as a candidate — the first one
  // where probing resolves anything wins. This handles the multi-service /
  // multi-package case where each service's directory acts as its own implicit
  // sys.path entry (e.g. `import demo_pb2_grpc` from
  // `src/emailservice/email_server.py` should resolve to
  // `src/emailservice/demo_pb2_grpc.py`, NOT fail because the file isn't
  // at `<projectRoot>/demo_pb2_grpc.py`).
  //
  // Two candidate roots are ruled out below, because Python's import system
  // does not treat them as sys.path entries: a directory carrying an
  // `__init__.py` is a package (only its parent goes on sys.path), and the
  // importing file is never the target of its own import. Both rules narrow
  // the walk without changing the multi-service case above, whose service
  // directories carry no `__init__.py`.
  // Importer-scope precedence (deepest ancestor first) means that when
  // the same module name exists in multiple services, each service's
  // file shadows the others — no cross-service edges.
  if (tailSegments.length === 0) {
    // `from . import x` is dots>0 only; reaching here means the source
    // was the empty string. Nothing to probe.
    return [];
  }

  const importerParts = importerDir ? importerDir.split('/').filter(Boolean) : [];
  for (let i = importerParts.length; i >= 0; i--) {
    const rootParts = importerParts.slice(0, i);
    // A directory holding an `__init__.py` is a PACKAGE, and Python puts a
    // package's PARENT on sys.path — never the package itself. Offering one
    // as a root makes any stdlib or third-party module whose name collides
    // with a module inside the package (`logging`, `types`, `json`, `email`,
    // `queue`, ...) resolve to the in-tree file, and lets a module resolve to
    // itself. Its parent is still a candidate on the next iteration, so the
    // real `from app.logging import ...` edge is unaffected.
    if (rootParts.length > 0 && ctx.fileSet.has(`${rootParts.join('/')}/__init__.py`)) {
      continue;
    }
    const candidateModule = rootParts.concat(tailSegments);
    const matches = resolvePythonProbe(candidateModule, specifiers, ctx);
    if (matches.length > 0) return matches.filter(target => target !== importerPath);

    // PEP 517 / setuptools src-layout: probe `<ancestor>/src` as a sibling
    // Python root unless that `src/` directory is itself a Python package
    // (`src/__init__.py` present).
    const srcParts = rootParts.concat('src');
    const srcInit = `${srcParts.join('/')}/__init__.py`;
    if (!ctx.fileSet.has(srcInit)) {
      const srcMatches = resolvePythonProbe(srcParts.concat(tailSegments), specifiers, ctx);
      if (srcMatches.length > 0) return srcMatches.filter(target => target !== importerPath);
    }
  }
  return [];
}

/**
 * Given a fully-qualified module-path segment list (e.g. ['src','utils']),
 * probe the file set for `a/b/c.py` then `a/b/c/__init__.py`. On package
 * match, also probe each specifier as a submodule. Returns an array of
 * resolved project-relative paths (deduped by Set in caller).
 */
function resolvePythonProbe(moduleParts, specifiers, ctx) {
  if (moduleParts.length === 0) {
    // `from . import x` case: importer's package is the implicit module;
    // each x is a sibling module to probe directly.
    return [];
  }
  const base = moduleParts.join('/');
  const matches = [];

  const moduleFile = `${base}.py`;
  const packageInit = `${base}/__init__.py`;

  if (ctx.fileSet.has(moduleFile)) {
    matches.push(moduleFile);
    return matches; // No further probing on a leaf module file.
  }
  if (ctx.fileSet.has(packageInit)) {
    matches.push(packageInit);
  }
  if (Array.isArray(specifiers)) {
    for (const spec of specifiers) {
      if (!spec || spec === '*' || spec.includes('.')) continue;
      const subFile = `${base}/${spec}.py`;
      const subInit = `${base}/${spec}/__init__.py`;
      if (ctx.fileSet.has(subFile)) matches.push(subFile);
      else if (ctx.fileSet.has(subInit)) matches.push(subInit);
    }
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Go resolver
//
// Tree-sitter's Go extractor emits the literal import path (without quotes).
// Resolution: walk up from the importer's directory to find the nearest
// enclosing `go.mod` (multi-module monorepos are the norm). Strip that
// module's prefix; the remainder maps to a directory RELATIVE TO THAT
// MODULE'S DIRECTORY in the project. Go imports are package-level (not
// file-level), so a single `import "github.com/foo/bar/util"` produces edges
// to every .go file inside that module's `util/`.
//
// Cross-module imports (`github.com/foo/bar/X` from a file under a module
// that declares `github.com/foo/baz`) are correctly classified as external —
// they refer to a different Go module, which from this module's perspective
// is a third-party dependency.
//
// Inputs:
//   - rawImport: 'github.com/foo/bar/util' (no quotes)
//   - file.path: importer's project-relative path
//   - ctx.goModules: Map<dir, moduleName> of every go.mod discovered.
//
// Result: array of every `<moduleDir>/util/*.go` path in the project
// (deduped by caller).
// ---------------------------------------------------------------------------

export function resolveGoImport(rawImport, file, ctx) {
  if (!rawImport || typeof rawImport !== 'string') return [];
  const src = rawImport.trim();
  if (!src) return [];

  const importerPath = toPosix(file.path);
  const importerDir = dirOf(importerPath);

  const nearestModuleDir = findNearestConfigDir(importerDir, ctx.goModules);
  if (nearestModuleDir === undefined) {
    // Warn once per importer file — a single .go file can import several
    // module-prefixed paths, so suppress duplicates.
    if (!ctx._warnedNoGoModule.has(importerPath)) {
      ctx._warnedNoGoModule.add(importerPath);
      process.stderr.write(
        `Warning: extract-import-map: Go file ${importerPath} has no ` +
        `ancestor go.mod — import ${src} unresolvable — module-prefix ` +
        `imports skipped\n`,
      );
    }
    return [];
  }

  const moduleName = ctx.goModules.get(nearestModuleDir);

  // Strip module prefix; require a `/` boundary so 'githubXcom...' does not
  // accidentally match 'github.com...'.
  let remainder;
  if (src === moduleName) {
    remainder = '';
  } else if (src.startsWith(moduleName + '/')) {
    remainder = src.slice(moduleName.length + 1);
  } else {
    // External package (stdlib, 3rd-party module, OR a different in-tree
    // module — the latter is intentional: from this module's perspective,
    // a sibling module is an external dependency).
    return [];
  }

  // Map to a directory in the project (POSIX style). Anchor at the module's
  // own directory, so a sub-module's `<module>/sub` resolves under that
  // module's tree rather than under project root.
  const subDir = toPosix(remainder);
  const targetDir = nearestModuleDir
    ? (subDir ? `${nearestModuleDir}/${subDir}` : nearestModuleDir)
    : subDir;
  const files = ctx.goFilesByDir.get(targetDir);
  return files ? [...files] : [];
}

// ---------------------------------------------------------------------------
// Dotted-package resolver (Java / Kotlin / C#)
//
// Shared logic: an import like `com.example.foo.Bar` maps to a file
// `**/com/example/foo/Bar.<ext>` in the project. Many JVM/CLR projects nest
// sources under `src/main/java/`, `src/main/kotlin/`, etc., so the resolver
// must search for any file whose suffix matches the dotted-path-as-file form.
//
// We pre-build an index: trailing-slash-suffix -> matching project paths.
// Indexing once is O(files * average_segments); per-import lookup is then
// effectively O(1) hash lookup + scan of the bucket.
// ---------------------------------------------------------------------------

/**
 * Build an index of all files for a given extension, keyed by their
 * "package-path suffix" form. For each file `src/main/java/com/x/Y.java`,
 * the index gets entries for every suffix that ends at a `/`:
 *   - 'com/x/Y.java'
 *   - 'x/Y.java'
 *   - 'Y.java'
 * keyed off each successively-shorter suffix.
 *
 * Using a Map<suffix, string[]> avoids per-import full table scans; a 50K-file
 * monorepo with deep package nesting still resolves O(1) per import.
 */
function buildSuffixIndex(files, extPredicate) {
  const idx = new Map();
  for (const f of files) {
    const p = toPosix(f.path);
    if (!extPredicate(p)) continue;
    // Generate every "directory-bounded suffix" of the path
    const parts = p.split('/');
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join('/');
      if (!idx.has(suffix)) idx.set(suffix, []);
      idx.get(suffix).push(p);
    }
  }
  // Deterministic order within each bucket
  for (const arr of idx.values()) {
    arr.sort(comparePaths);
  }
  return idx;
}

function buildPackageIndex(files, extPredicate) {
  const idx = new Map();
  for (const f of files) {
    const p = toPosix(f.path);
    if (!extPredicate(p)) continue;
    const dir = dirOf(p);
    if (!dir) continue;

    const parts = dir.split('/');
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join('/');
      if (!idx.has(suffix)) idx.set(suffix, []);
      idx.get(suffix).push(p);
    }
  }
  for (const arr of idx.values()) {
    arr.sort(comparePaths);
  }
  return idx;
}

const SWIFT_SOURCE_ROOT_DIRS = new Set(['source', 'sources', 'test', 'tests']);
const SWIFT_MODULE_CONTAINER_DIRS = new Set([
  'framework',
  'frameworks',
  'library',
  'libraries',
  'module',
  'modules',
]);

function addSwiftModuleFile(index, moduleName, filePath) {
  if (!moduleName) return;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(moduleName)) return;
  if (!index.has(moduleName)) index.set(moduleName, new Set());
  index.get(moduleName).add(filePath);
}

function inferSwiftModulesFromPath(filePath) {
  const parts = filePath.split('/');
  const dirs = parts.slice(0, -1);
  const modules = new Set();

  for (let i = 0; i < dirs.length - 1; i++) {
    const lower = dirs[i].toLowerCase();
    if (
      SWIFT_SOURCE_ROOT_DIRS.has(lower) ||
      SWIFT_MODULE_CONTAINER_DIRS.has(lower)
    ) {
      modules.add(dirs[i + 1]);
    }
  }

  if (dirs.length > 0 && !SWIFT_SOURCE_ROOT_DIRS.has(dirs[0].toLowerCase())) {
    modules.add(dirs[0]);
  }

  return modules;
}

/**
 * Build a Swift module-name -> files index.
 *
 * Swift files in the same module do not import each other by relative path;
 * `import Foo` imports a module. We therefore resolve to every project Swift
 * file that belongs to module `Foo`, mirroring the Go resolver's package-level
 * expansion. The index combines SwiftPM manifest targets with common on-disk
 * conventions (`Sources/Foo`, `Tests/FooTests`, and top-level Xcode groups).
 */
function buildSwiftModuleIndex(files, packageTargets) {
  const idx = new Map();
  const targetEntries = [...packageTargets.entries()].map(([name, paths]) => [
    name,
    [...paths].sort(comparePaths),
  ]);

  for (const f of files) {
    const p = toPosix(f.path);
    if (!p.endsWith('.swift')) continue;
    if (p.endsWith('/Package.swift') || p === 'Package.swift') continue;

    for (const [moduleName, targetPaths] of targetEntries) {
      for (const targetPath of targetPaths) {
        if (p === targetPath || p.startsWith(`${targetPath}/`)) {
          addSwiftModuleFile(idx, moduleName, p);
        }
      }
    }

    for (const moduleName of inferSwiftModulesFromPath(p)) {
      addSwiftModuleFile(idx, moduleName, p);
    }
  }

  const out = new Map();
  for (const [moduleName, paths] of idx.entries()) {
    out.set(moduleName, [...paths].sort(comparePaths));
  }
  return out;
}

/**
 * Resolve a dotted-import to a file. `fqn` is the qualified name
 * (`com.example.Foo`); `ext` is the file extension to probe (`.java`,
 * `.kt`, `.cs`). Wildcards (e.g. `com.example.*`) and the trailing `*` in
 * Java's `com.example.*` are stripped before resolution — there is no good
 * single-file resolution for wildcards, so we drop them. (Tree-sitter
 * already exposes `*` as a specifier; the source field strips it.)
 *
 * Returns array (most cases: 0 or 1 match; multiple if the same suffix
 * appears in multiple source roots).
 */
function resolveDottedFqn(fqn, ext, suffixIndex) {
  if (!fqn || typeof fqn !== 'string') return [];
  // Strip trailing wildcard segments like `com.example.*`
  const trimmed = fqn.replace(/\.\*$/, '');
  if (!trimmed) return [];
  const filePart = trimmed.replace(/\./g, '/') + ext;
  const matches = suffixIndex.get(filePart);
  return matches ? [...matches] : [];
}

// ---------------------------------------------------------------------------
// Java resolver
// ---------------------------------------------------------------------------

export function resolveJavaImport(rawImport, _file, ctx) {
  const direct = resolveDottedFqn(rawImport, '.java', ctx.javaIndex);
  if (direct.length > 0 || typeof rawImport !== 'string') return direct;
  // `import static a.b.C.member` and nested-type imports like
  // `a.b.Outer.Inner` name a member or nested type, not a file. Probe the
  // enclosing top-level classes by dropping trailing dotted segments.
  const segments = rawImport.replace(/\.\*$/, '').split('.');
  for (let end = segments.length - 1; end > 0; end--) {
    const matches = resolveDottedFqn(segments.slice(0, end).join('.'), '.java', ctx.javaIndex);
    if (matches.length > 0) return matches;
  }
  return [];
}

// ---------------------------------------------------------------------------
// Kotlin resolver
//
// Kotlin has no tree-sitter extractor in this project, so its import sources
// are collected via a focused regex pass in extractExtraImportSources(); the
// resolver itself is identical-shape to Java.
// ---------------------------------------------------------------------------

export function resolveKotlinImport(rawImport, _file, ctx) {
  return resolveDottedFqn(rawImport, '.kt', ctx.kotlinIndex);
}

// ---------------------------------------------------------------------------
// Scala resolver
//
// Scala imports come from the core ScalaExtractor in three shapes:
//   - plain:    `import com.example.Foo`      -> source='com.example.Foo',
//                                                specifiers=['Foo']
//   - selector: `import com.example.{A, B}`   -> source='com.example',
//                                                specifiers=['A', 'B']
//   - wildcard: `import com.example._` / `.*` -> source='com.example',
//                                                specifiers=['*']
//
// The plain source resolves like Java (`com/example/Foo.scala` suffix probe).
// Selector lists probe each specifier under the source package. Scala also
// allows package objects (`com/example/package.scala`) to hold members, so
// the package prefix is additionally probed against `<pkg>/package.scala`.
// Multi-type files (a `model.scala` holding many case classes) can't be
// resolved by name probing — same accepted limitation as Java/Kotlin/C#.
// ---------------------------------------------------------------------------

export function resolveScalaImport(rawImport, specifiers, _file, ctx) {
  const out = new Set();
  const specs = Array.isArray(specifiers) ? specifiers : [];
  const isPlain =
    specs.length === 1 &&
    specs[0] &&
    specs[0] !== '*' &&
    rawImport.endsWith(`.${specs[0]}`);

  if (specs.includes('*')) {
    for (const m of resolveScalaPackage(rawImport, ctx)) out.add(m);
    return [...out].sort(comparePaths);
  }

  if (isPlain) {
    for (const m of resolveScalaDottedFqn(rawImport, ctx)) out.add(m);
    if (out.size === 0) {
      const pkg = rawImport.slice(0, -(specs[0].length + 1));
      for (const m of resolveScalaDottedFqn(`${pkg}.package`, ctx)) out.add(m);
    }
    return [...out].sort(comparePaths);
  }

  let unresolvedSelector = false;
  for (const spec of specs) {
    if (!spec) continue;
    const matches = resolveScalaDottedFqn(`${rawImport}.${spec}`, ctx);
    if (matches.length === 0) unresolvedSelector = true;
    for (const m of matches) out.add(m);
  }

  if (unresolvedSelector) {
    for (const m of resolveScalaDottedFqn(`${rawImport}.package`, ctx)) out.add(m);
  }

  return [...out].sort(comparePaths);
}

function resolveScalaDottedFqn(fqn, ctx) {
  return [
    ...resolveDottedFqn(fqn, '.scala', ctx.scalaIndex),
    ...resolveDottedFqn(fqn, '.sc', ctx.scalaIndex),
  ];
}

function resolveScalaPackage(pkg, ctx) {
  if (!pkg || typeof pkg !== 'string') return [];
  const dirPart = pkg.replace(/\.\*$/, '').replace(/\./g, '/');
  const matches = ctx.scalaPackageIndex.get(dirPart);
  return matches ? [...matches].sort(compareScalaPackageMembers) : [];
}

function compareScalaPackageMembers(a, b) {
  const aPackage = /\/package\.s(?:cala|c)$/.test(a);
  const bPackage = /\/package\.s(?:cala|c)$/.test(b);
  if (dirOf(a) === dirOf(b) && aPackage !== bPackage) return aPackage ? 1 : -1;
  return comparePaths(a, b);
}

// ---------------------------------------------------------------------------
// C# resolver
//
// C# `using Foo.Bar;` declarations are namespaces, not file references.
// We therefore do not convert namespace imports into file edges. C# file
// dependencies are produced from declared type evidence collected in the
// two-pass C# prepass below.
// ---------------------------------------------------------------------------

export function resolveCSharpImport(_rawImport, _file, _ctx) {
  return [];
}

function stripCSharpTypeWrappers(typeName) {
  let out = String(typeName ?? '').trim();
  if (!out) return '';
  out = out.replace(/\?+$/g, '').replace(/\[\]$/g, '').trim();
  const genericStart = out.indexOf('<');
  if (genericStart !== -1) out = out.slice(0, genericStart).trim();
  return out;
}

function isCSharpBuiltInType(typeName) {
  return new Set([
    'bool', 'byte', 'sbyte', 'char', 'decimal', 'double', 'float',
    'int', 'uint', 'long', 'ulong', 'object', 'short', 'ushort',
    'string', 'void', 'dynamic',
  ]).has(typeName);
}

function buildCSharpTypeIndex(analysesByPath) {
  const fullNameIndex = new Map();
  const simpleNameIndex = new Map();

  for (const [filePath, analysis] of analysesByPath.entries()) {
    for (const cls of analysis?.classes ?? []) {
      if (!cls?.name || typeof cls.name !== 'string') continue;
      const namespace = typeof cls.namespace === 'string' ? cls.namespace : '';
      const fullName = typeof cls.fullName === 'string' && cls.fullName
        ? cls.fullName
        : namespace ? `${namespace}.${cls.name}` : cls.name;
      const decl = {
        name: cls.name,
        fullName,
        namespace,
        kind: cls.kind,
        filePath,
        classInfo: cls,
      };
      if (!fullNameIndex.has(fullName)) fullNameIndex.set(fullName, []);
      fullNameIndex.get(fullName).push(decl);
      if (!simpleNameIndex.has(cls.name)) simpleNameIndex.set(cls.name, []);
      simpleNameIndex.get(cls.name).push(decl);
    }
  }

  return { fullNameIndex, simpleNameIndex };
}

function isCSharpProjectPath(path) {
  return /\.csproj$/i.test(path);
}

function buildCSharpProjectDirs(files) {
  return [...new Set(files
    .map(file => toPosix(String(file?.path ?? '')))
    .filter(isCSharpProjectPath)
    .map(dirOf))]
    .sort(comparePaths);
}

function pathIsInsideDir(path, dir) {
  return dir === '' || path === dir || path.startsWith(`${dir}/`);
}

function csharpProjectKeyForPath(filePath, projectDirs) {
  if (projectDirs.length === 0) return '__implicit_csharp_project__';
  const matches = projectDirs
    .filter(dir => pathIsInsideDir(filePath, dir))
    .sort((a, b) => {
      const depthDiff = b.split('/').length - a.split('/').length;
      return depthDiff || comparePaths(a, b);
    });
  return matches[0] ?? null;
}

function csharpVisibleProjects(projectRoot, files) {
  const projects = new Set(files.map(file => toPosix(file.path)).filter(isCSharpProjectPath));
  const references = new Map([...projects].map(path => [dirOf(path), new Set([dirOf(path)])]));
  for (const path of projects) {
    const parser = sax.parser(true, { xmlns: true });
    const stack = [];
    parser.onopentag = tag => {
      const attributes = Object.fromEntries(Object.values(tag.attributes).map(attribute => [attribute.local, attribute.value]));
      stack.push({ name: tag.local, attributes, text: '', excluded: stack.at(-1)?.excluded || Boolean(attributes.Condition) });
    };
    parser.ontext = text => { if (stack.length) stack.at(-1).text += text; };
    parser.oncdata = parser.ontext;
    parser.onclosetag = () => {
      const entry = stack.pop();
      if (entry.name === 'ReferenceOutputAssembly' && entry.text.trim().toLowerCase() === 'false' && stack.length) stack.at(-1).excluded = true;
      if (entry.name !== 'ProjectReference' || entry.excluded || entry.attributes.ReferenceOutputAssembly?.toLowerCase() === 'false') return;
      const include = entry.attributes.Include;
      if (!include || /[$*?;]/.test(include)) return;
      const target = posix.normalize(posix.join(dirOf(path), include.replaceAll('\\', '/')));
      if (projects.has(target)) references.get(dirOf(path)).add(dirOf(target));
    };
    parser.write(readFileSync(join(projectRoot, path), 'utf8')).close();
  }
  for (const visible of references.values()) {
    for (const project of visible) {
      for (const target of references.get(project) ?? []) visible.add(target);
    }
  }
  return references;
}

function csharpScopedTypeIndex(index, project, projectDirs, visibleProjects) {
  const visible = visibleProjects.get(project) ?? new Set([project]);
  const fullNameIndex = new Map();
  for (const [name, declarations] of index.fullNameIndex) {
    const own = declarations.filter(declaration => csharpProjectKeyForPath(declaration.filePath, projectDirs) === project);
    const ownArities = new Set(own.map(declaration => declaration.classInfo.typeParameters?.length ?? 0));
    const matches = [...own, ...declarations.filter(declaration => !ownArities.has(declaration.classInfo.typeParameters?.length ?? 0)
      && visible.has(csharpProjectKeyForPath(declaration.filePath, projectDirs)))];
    if (matches.length) fullNameIndex.set(name, matches);
  }
  return { ...index, fullNameIndex };
}

function collectCSharpGlobalUsingNamespaces(analysesByPath, projectDirs) {
  const namespacesByProject = new Map();
  for (const [filePath, analysis] of analysesByPath.entries()) {
    const projectKey = csharpProjectKeyForPath(filePath, projectDirs);
    if (projectKey === null) continue;
    if (!namespacesByProject.has(projectKey)) namespacesByProject.set(projectKey, new Set());
    const namespaces = namespacesByProject.get(projectKey);
    for (const imp of analysis?.imports ?? []) {
      const kind = imp?.kind ?? 'namespace';
      if (
        imp?.isGlobal === true &&
        kind === 'namespace' &&
        typeof imp.source === 'string' &&
        imp.source.length > 0
      ) {
        namespaces.add(imp.source);
      }
    }
  }
  return new Map([...namespacesByProject.entries()]
    .map(([projectKey, namespaces]) => [projectKey, [...namespaces].sort(comparePaths)]));
}

async function buildCSharpAnalysisContext(projectRoot, files, runtime) {
  const analysesByPath = new Map();
  const failedPaths = new Set();
  const projectDirs = buildCSharpProjectDirs(files);
  const csharpFiles = files
    .filter(file => file.fileCategory === 'code' && file.language === 'csharp')
    .map(file => {
      const key = toPosix(file.path);
      return { key, absPath: join(projectRoot, key) };
    });

  const reads = await readFilesParallel(csharpFiles);
  for (const { key, raw, err } of reads) {
    if (err) throw new Error(`C# prepass could not read ${key}: ${err.message}`);
    const { analysis } = await runtime.analyze({ path: key, language: 'csharp', fileCategory: 'code' }, raw, failure => {
      throw new Error(`C# prepass failed for ${key}: ${failure.message}`);
    });
    analysesByPath.set(key, analysis);
  }

  return {
    analysesByPath,
    failedPaths,
    typeIndex: buildCSharpTypeIndex(analysesByPath),
    projectDirs,
    visibleProjects: csharpVisibleProjects(projectRoot, files),
    scopedIndexes: new Map(),
    globalUsingNamespacesByProject: collectCSharpGlobalUsingNamespaces(analysesByPath, projectDirs),
  };
}

function resolveUniqueCSharpType(typeText, namespace, imports, ctx, arity = 0) {
  const typeName = stripCSharpTypeWrappers(typeText);
  if (!typeName || isCSharpBuiltInType(typeName)) {
    return { status: 'unresolved', declaration: null };
  }

  const candidateGroups = [];
  const qualify = entry => {
    const source = stripCSharpTypeWrappers(entry.source).replace(/^global::/, '');
    if (entry.source.startsWith('global::')) return source;
    let scope = entry.namespace ?? '';
    while (scope) {
      const candidate = `${scope}.${source}`;
      if ([...ctx.csharp.typeIndex.fullNameIndex.keys()].some(name => name === candidate || name.startsWith(`${candidate}.`))) return candidate;
      scope = scope.includes('.') ? scope.slice(0, scope.lastIndexOf('.')) : '';
    }
    return source;
  };
  if (typeName.startsWith('global::')) {
    candidateGroups.push([typeName.slice('global::'.length)]);
  } else {
    let scope = namespace;
    while (true) {
      const scopedImports = imports.filter(entry => (entry.namespace ?? '') === scope);
      const aliases = scopedImports.filter(entry => entry.kind === 'alias' && entry.alias
        && (typeName === entry.alias || typeName.startsWith(`${entry.alias}.`) || typeName.startsWith(`${entry.alias}::`)));
      const direct = scope ? `${scope}.${typeName}` : typeName;
      if (aliases.length && ctx.csharp.typeIndex.fullNameIndex.has(direct)) return { status: 'ambiguous', declaration: null };
      candidateGroups.push([direct]);
      if (aliases.length) {
        candidateGroups.push(aliases.map(entry => qualify(entry) + typeName.slice(entry.alias.length).replace(/^::/, '.')));
        break;
      }
      candidateGroups.push(scopedImports.filter(entry => entry.kind !== 'alias').map(entry => `${qualify(entry)}.${typeName}`));
      if (!scope) break;
      scope = scope.includes('.') ? scope.slice(0, scope.lastIndexOf('.')) : '';
    }
  }
  for (const candidates of candidateGroups) {
    const matches = [...new Set(candidates)].flatMap(candidate => ctx.csharp?.typeIndex.fullNameIndex.get(candidate) ?? [])
      .filter(declaration => (declaration.classInfo.typeParameters?.length ?? 0) === arity);
    if (matches.length === 0) continue;
    const partial = matches.every(declaration => declaration.classInfo.isPartial === true && declaration.fullName === matches[0].fullName
      && csharpProjectKeyForPath(declaration.filePath, ctx.csharp.projectDirs) === csharpProjectKeyForPath(matches[0].filePath, ctx.csharp.projectDirs));
    if (matches.length === 1 || partial) return { status: 'resolved', declaration: matches[0], declarations: matches };
    return { status: 'ambiguous', declaration: null };
  }
  return { status: 'unresolved', declaration: null };
}

function resolveCSharpFileDependencies(file, analysis, ctx) {
  const resolvedSet = new Set();
  const sourcePath = toPosix(file.path);
  const project = csharpProjectKeyForPath(sourcePath, ctx.csharp.projectDirs);
  if (!ctx.csharp.scopedIndexes.has(project)) {
    ctx.csharp.scopedIndexes.set(project, csharpScopedTypeIndex(ctx.csharp.typeIndex, project, ctx.csharp.projectDirs, ctx.csharp.visibleProjects));
  }
  ctx = { ...ctx, csharp: { ...ctx.csharp, typeIndex: ctx.csharp.scopedIndexes.get(project) } };
  const imports = [...analysis.imports];
  for (const [path, other] of ctx.csharp.analysesByPath) {
    if (path !== sourcePath && project !== null && csharpProjectKeyForPath(path, ctx.csharp.projectDirs) === project) {
      imports.push(...other.imports.filter(entry => entry.isGlobal));
    }
  }

  const resolveReference = (reference) => {
    const { name: typeText, scope, isAttribute } = reference;
    if (reference.isStaticReceiver) {
      const receiver = typeText.split('.')[0];
      const contains = entry => entry.lineRange[0] <= reference.lineNumber && reference.lineNumber <= entry.lineRange[1];
      if (analysis.functions.filter(contains).some(entry => entry.localNames?.includes(receiver) || entry.params.includes(receiver))
        || analysis.classes.filter(contains).some(entry => entry.properties.includes(receiver) || entry.primaryConstructorParams?.some(parameter => parameter.name === receiver))) return;
    }
    const visibleImports = imports.filter(entry => !entry.scopeRange || (entry.scopeRange[0] <= reference.lineNumber && reference.lineNumber <= entry.scopeRange[1]));
    const names = isAttribute ? [typeText, `${typeText}Attribute`] : [typeText];
    const resolutions = names.map(name => resolveUniqueCSharpType(name, scope, visibleImports, ctx, reference.arity));
    const resolved = resolutions.filter(result => result.status === 'resolved');
    if (resolved.length !== 1 || resolutions.some(result => result.status === 'ambiguous')) return;
    for (const declaration of resolved[0].declarations) {
      if (declaration.filePath !== sourcePath) resolvedSet.add(declaration.filePath);
    }
  };
  for (const reference of analysis.typeReferences ?? []) resolveReference(reference);
  for (const entry of imports.filter(entry => entry.kind === 'static')) {
    resolveReference({ name: entry.source, scope: entry.namespace ?? '', lineNumber: entry.lineNumber, arity: 0 });
  }

  return [...resolvedSet].sort(comparePaths);
}

// ---------------------------------------------------------------------------
// Swift resolver
//
// Swift imports modules, not files. `SwiftExtractor` reports the module part
// as `imp.source` for both `import Foo` and qualified forms such as
// `import struct Foo.Bar`. If a project module named Foo exists in the Swift
// module index, map the import to all Swift files in that module.
// ---------------------------------------------------------------------------

function normalizeSwiftModuleName(rawImport) {
  if (!rawImport || typeof rawImport !== 'string') return null;
  const moduleName = rawImport.trim().split('.')[0];
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(moduleName) ? moduleName : null;
}

export function resolveSwiftImport(rawImport, file, ctx) {
  const moduleName = normalizeSwiftModuleName(rawImport);
  if (!moduleName) return [];
  const matches = ctx.swiftModuleIndex.get(moduleName);
  if (!matches) return [];
  const importer = toPosix(file.path);
  return matches.filter(p => p !== importer);
}

// ---------------------------------------------------------------------------
// Dart resolver
//
// Dart imports are URIs. `dart:` (SDK) and `package:` (pub) URIs carry a
// scheme and stay unresolved; scheme-less URIs (`foo.dart`,
// `../widgets/bar.dart`) are relative to the importer's directory.
// ---------------------------------------------------------------------------

export function resolveDartImport(rawImport, file, _ctx) {
  if (!rawImport || typeof rawImport !== 'string') return [];
  const src = rawImport.trim();
  if (!src || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(src)) return [];
  const out = resolveRelative(dirOf(toPosix(file.path)), src);
  return out ? [out] : [];
}

// ---------------------------------------------------------------------------
// Ruby resolver
//
// Two distinct Ruby import forms, with different resolution semantics:
//   - `require_relative 'foo'`  -> resolve against the importer's directory,
//                                  append .rb
//   - `require 'foo/bar'`       -> load-path probe: lib/foo/bar.rb,
//                                  app/foo/bar.rb, or foo/bar.rb (whichever
//                                  exists)
//
// Tree-sitter's Ruby extractor uses a single `imports` field for both forms
// and drops the method name, so we cannot tell them apart from the
// extractor output alone. Instead we use a regex pass on the file content,
// which preserves the method name as the discriminator.
//
// The two forms are unambiguous in source — both start with the method name
// followed by a quoted argument — so a focused regex is reliable.
// ---------------------------------------------------------------------------

const RUBY_REQUIRE_RE =
  /\b(require_relative|require)\s*\(?\s*(['"])([^'"`\n]+?)\2/g;

/**
 * Strip Ruby line comments (`# ...` to end of line) before running the
 * require regex. Ruby has no block comments at this scope (=begin/=end
 * exists but is rare; tree-sitter would normally handle that). Like the JS
 * stripper, this doesn't try to honor string contents — it's a heuristic.
 */
function stripRubyComments(content) {
  return content.replace(/#[^\n]*/g, '');
}

/**
 * Return [{ kind: 'relative'|'absolute', source }] for every require /
 * require_relative call in a Ruby file.
 */
function parseRubyImports(content) {
  const out = [];
  let m;
  const stripped = stripRubyComments(content);
  RUBY_REQUIRE_RE.lastIndex = 0;
  while ((m = RUBY_REQUIRE_RE.exec(stripped)) !== null) {
    out.push({
      kind: m[1] === 'require_relative' ? 'relative' : 'absolute',
      source: m[3],
    });
  }
  return out;
}

/**
 * Resolve a single Ruby require. Returns array (0 or 1 match).
 *
 * For require_relative: append `.rb` if missing, resolve against importer dir.
 * For require: probe lib/<src>.rb, app/<src>.rb, <src>.rb.
 */
export function resolveRubyImport({ kind, source }, file, ctx) {
  if (!source) return [];
  const importerDir = dirOf(toPosix(file.path));
  const withExt = source.endsWith('.rb') ? source : source + '.rb';

  if (kind === 'relative') {
    const base = resolveRelative(importerDir, withExt);
    return ctx.fileSet.has(base) ? [base] : [];
  }

  // Load-path probe order
  const probes = [`lib/${withExt}`, `app/${withExt}`, withExt];
  for (const p of probes) {
    if (ctx.fileSet.has(p)) return [p];
  }
  return [];
}

// ---------------------------------------------------------------------------
// PHP resolver
//
// PHP's `use Vendor\Pkg\Class;` is namespace-based. Composer's PSR-4
// autoload map (`composer.json` -> autoload.psr-4) declares which directory
// holds the files for each namespace prefix, e.g.:
//   { "App\\": "src/" }  means App\Foo\Bar lives at src/Foo/Bar.php
//
// Resolution:
//   1. Find the longest matching autoload prefix.
//   2. Strip that prefix from the FQN.
//   3. Translate backslashes to forward slashes.
//   4. Append `.php` and probe the file set.
//
// Imports whose namespace is not declared in any autoload entry are
// external — dropped.
// ---------------------------------------------------------------------------

/**
 * Parse a single composer.json content and return Map<namespacePrefix,
 * dir[]> or null if the JSON failed to parse. The returned dirs are
 * relative to the composer.json's own directory — NOT projectRoot —
 * matching how PSR-4 itself is specified.
 *
 * Returning `null` (rather than throwing) lets the caller emit a Warning:
 * with the exact composer.json path that failed; bubbling the error would
 * conceal which file was at fault when many composer.json files are loaded.
 */
function parseComposerAutoloadText(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const out = new Map();
  const psr4 = parsed?.autoload?.['psr-4'];
  if (!psr4 || typeof psr4 !== 'object') return out;
  for (const [prefix, target] of Object.entries(psr4)) {
    const targets = Array.isArray(target) ? target : [target];
    // Normalize each dir to posix, strip leading `./`, strip trailing `/`
    const normalized = targets
      .filter(t => typeof t === 'string')
      .map(t => toPosix(t).replace(/\/$/, ''));
    // Ensure non-empty prefixes end with a backslash so the
    // longest-prefix-match does not accidentally split mid-segment
    // ("App" vs "Application"). Preserve the empty prefix as-is — it's
    // Composer's fallback mapping (`"psr-4": {"": "src/"}`) and means
    // "any namespace resolves under this dir". Appending `\` would
    // convert it into a prefix that matches nothing.
    const normalizedPrefix = prefix === '' || prefix.endsWith('\\') ? prefix : prefix + '\\';
    out.set(normalizedPrefix, normalized);
  }
  return out;
}

/**
 * Load every `composer.json` discovered in the input file list and parse
 * each's `autoload.psr-4` section. Returns Map<dirPath, autoloadMap>
 * keyed by the project-relative POSIX directory containing the
 * composer.json (empty string for a root-level composer.json).
 *
 * WHY plural: Composer monorepos commonly stack a root composer.json over
 * per-package composer.json files (one of the two formal "monorepo"
 * patterns Composer documents — `wikimedia/composer-merge-plugin` and
 * `symplify/monorepo-builder` both ship this layout). Loading only the
 * root would miss package-scoped PSR-4 entries entirely.
 *
 * On parse failure for a specific composer.json, emits a Warning: pointing
 * at the bad file and skips it. The rest of the project's PHP imports keep
 * resolving via whichever composer.json files parsed cleanly.
 */
async function loadPhpAutoloads(projectRoot, files) {
  const out = new Map();
  const warnings = [];
  const failures = [];
  const candidates = [];
  for (const f of files) {
    const p = toPosix(f.path);
    const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
    if (base !== 'composer.json') continue;
    const absPath = join(projectRoot, p);
    if (!existsSync(absPath)) continue;
    candidates.push({ key: p, absPath });
  }
  const reads = await readFilesParallel(candidates);
  for (const { key: p, raw, err } of reads) {
    if (err) {
      failures.push({ path: p, stage: 'resolver-config-read', message: err.message });
      warnings.push(
        `Warning: extract-import-map: composer.json at ${join(projectRoot, p)} failed ` +
        `to read (${err.message}) — PSR-4 namespace mapping from this ` +
        `composer.json unavailable — PHP imports under this package ` +
        `will not resolve\n`,
      );
      continue;
    }
    const parsed = parseComposerAutoloadText(raw);
    if (parsed === null) {
      failures.push({
        path: p,
        stage: 'resolver-config-parse',
        message: 'invalid composer.json',
      });
      warnings.push(
        `Warning: extract-import-map: composer.json at ${join(projectRoot, p)} failed ` +
        `to parse — PSR-4 namespace mapping unavailable — PHP imports ` +
        `under this package will not resolve\n`,
      );
      continue;
    }
    out.set(dirOf(p), parsed);
  }
  return { autoloads: out, warnings, failures };
}

/**
 * Resolve a PHP `use` FQN against the autoload map of the importer's
 * nearest enclosing composer.json. Returns array (0 or 1 match — the first
 * dir in the PSR-4 target list that contains the file).
 *
 * Resolved paths are anchored at the composer.json's directory, NOT at
 * projectRoot, so a sub-package's `App\Foo\Bar` resolves to
 * `<package-dir>/src/Foo/Bar.php` rather than `<projectRoot>/src/...`.
 * This is what Composer's autoloader actually does on disk.
 */
export function resolvePhpImport(rawImport, file, ctx, isInclude = false) {
  if (!rawImport || typeof rawImport !== 'string') return [];
  if (isInclude) {
    const importer = toPosix(file.path);
    const importerDir = dirOf(importer);
    if (rawImport.startsWith('__DIR__/')) {
      const target = resolveRelative(importerDir, rawImport.slice('__DIR__/'.length));
      return target !== importer && ctx.fileSet.has(target) ? [target] : [];
    }
    if (rawImport.includes('__FILE__') || rawImport.includes('__DIR__') || isAbsolute(rawImport) || /^[a-z][\w+.-]*:/i.test(rawImport)) return [];
    for (const directory of ['', importerDir]) {
      const target = resolveRelative(directory, rawImport);
      if (target && ctx.fileSet.has(target)) return target === importer ? [] : [target];
    }
    return [];
  }
  // Strip leading backslash if present (PHP allows `use \Foo\Bar;`)
  const fqn = rawImport.startsWith('\\') ? rawImport.slice(1) : rawImport;
  if (!fqn) return [];

  const importerDir = dirOf(toPosix(file.path));
  const composerDir = findNearestConfigDir(importerDir, ctx.phpAutoloads);
  if (composerDir === undefined) return [];
  const autoload = ctx.phpAutoloads.get(composerDir);
  if (!autoload || autoload.size === 0) return [];

  // Longest-prefix match across this composer.json's autoload entries.
  // Walk the map and pick the entry with the longest matching prefix, so
  // `Foo\Bar` does not match a prefix `F\` if `Foo\` is also present.
  // Use `null` as the sentinel rather than 0-length so the empty PSR-4
  // fallback prefix (`""` → `src/`) can win when nothing more specific
  // matches; otherwise `prefix.length > bestPrefix.length` would always
  // be `0 > 0 = false` for the empty prefix.
  let bestPrefix = null;
  let bestDirs = null;
  for (const [prefix, dirs] of autoload) {
    if (fqn.startsWith(prefix) && (bestPrefix === null || prefix.length > bestPrefix.length)) {
      bestPrefix = prefix;
      bestDirs = dirs;
    }
  }
  if (bestDirs === null) return [];

  // Drop the prefix (it covers the directory), translate `\` to `/`.
  const relative = fqn.slice(bestPrefix.length).replace(/\\/g, '/');
  if (!relative) return [];
  for (const dir of bestDirs) {
    // Anchor at the composer.json's own directory — PSR-4 paths are
    // composer-relative, not project-relative.
    const dirUnderComposer = dir
      ? (composerDir ? `${composerDir}/${dir}` : dir)
      : composerDir;
    const candidate = dirUnderComposer
      ? `${dirUnderComposer}/${relative}.php`
      : `${relative}.php`;
    if (ctx.fileSet.has(candidate)) return [candidate];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Rust resolver
//
// Rust's module system is path-based but the import syntax is `use` rather
// than path strings. Tree-sitter emits sources like `crate::a::b::Item`,
// `super::a::Item`, `self::a`, or bare `std::collections::HashMap`. We map
// only those rooted at `crate::` or `super::` — bare paths are external
// crates.
//
// Resolution heuristics:
//   - `crate::a::b::*` -> probe `<crate-root>/a/b.rs`, then
//     `<crate-root>/a/b/mod.rs`. The crate root is `<package-dir>/src/`
//     (Cargo convention).
//   - `super::a::b::*` -> walk up one directory from the importer, then
//     descend; same .rs / mod.rs probes.
//   - `self::a::*` -> like `super::a::*` but without the walk-up.
//
// Rust uses won't always land on a file (an import like `crate::Foo` could
// refer to a struct re-exported through `mod.rs`); we accept that limitation.
//
// We also extract `mod x;` declarations via regex — these declare submodules
// to load and translate directly to `<importer-dir>/x.rs` or
// `<importer-dir>/x/mod.rs`.
// ---------------------------------------------------------------------------

/**
 * Try `<base>.rs` then `<base>/mod.rs` against the file set. Returns the
 * first match or null.
 */
function probeRustModule(base, fileSet) {
  if (!base) return null;
  if (fileSet.has(`${base}.rs`)) return `${base}.rs`;
  if (fileSet.has(`${base}/mod.rs`)) return `${base}/mod.rs`;
  return null;
}

/**
 * Find the "crate root" directory for a Rust importer. By Cargo convention,
 * this is the directory containing `src/lib.rs` or `src/main.rs`. For nested
 * workspaces, walk up from the importer until a `src/` ancestor is found.
 * Returns the path relative to project root, or null if not found.
 *
 * The loop walks every ancestor directory (including the root) and probes
 * `<ancestor>/src/lib.rs` and `<ancestor>/src/main.rs`. We don't need a
 * separate "candidate ends with src" branch — when the importer is itself
 * inside `src/`, the next iteration up reaches the package dir and the
 * `<package>/src/lib.rs` probe catches it.
 */
function findRustCrateSrc(importerDir, fileSet) {
  const parts = importerDir.split('/').filter(Boolean);
  for (let i = parts.length; i >= 0; i--) {
    const ancestor = parts.slice(0, i).join('/');
    const childSrc = ancestor ? `${ancestor}/src` : 'src';
    if (fileSet.has(`${childSrc}/lib.rs`) || fileSet.has(`${childSrc}/main.rs`)) {
      return childSrc;
    }
  }
  return null;
}

export function resolveRustImport(rawImport, file, ctx) {
  if (!rawImport || typeof rawImport !== 'string') return [];
  const src = rawImport.trim();
  if (!src) return [];

  const importerDir = dirOf(toPosix(file.path));
  const segments = src.split('::').filter(Boolean);
  if (segments.length === 0) return [];
  const head = segments[0];

  // External crates: anything not rooted at crate/super/self.
  if (head !== 'crate' && head !== 'super' && head !== 'self') return [];

  // Walk segments after the head to a base file path. We probe each
  // successive prefix from longest to shortest so that `crate::a::b::Item`
  // matches `a/b.rs` (with `Item` being a re-export inside) rather than
  // failing because `a/b/Item.rs` doesn't exist.
  let baseDir;
  if (head === 'crate') {
    const crateSrc = findRustCrateSrc(importerDir, ctx.fileSet);
    if (!crateSrc) {
      // Warn once per importer file (a single .rs file can have many
      // `use crate::...` statements; suppress duplicate warnings).
      const importerPath = toPosix(file.path);
      if (!ctx._warnedNoRustCrateRoot.has(importerPath)) {
        ctx._warnedNoRustCrateRoot.add(importerPath);
        process.stderr.write(
          `Warning: extract-import-map: Rust file ${importerPath} has ` +
          `'use crate::' but no crate root (src/lib.rs or src/main.rs) ` +
          `found — crate-relative imports unresolved\n`,
        );
      }
      return [];
    }
    baseDir = crateSrc;
  } else if (head === 'super') {
    // Walk up one directory from the importer
    const parts = importerDir.split('/').filter(Boolean);
    if (parts.length === 0) return [];
    baseDir = parts.slice(0, -1).join('/');
  } else {
    // self::
    baseDir = importerDir;
  }

  const rest = segments.slice(1);
  // Try each prefix length from longest -> shortest. The empty rest case
  // (e.g. bare `use crate;`) is unresolvable.
  for (let i = rest.length; i > 0; i--) {
    const prefix = rest.slice(0, i);
    const base = baseDir
      ? `${baseDir}/${prefix.join('/')}`
      : prefix.join('/');
    const match = probeRustModule(base, ctx.fileSet);
    if (match) return [match];
  }
  return [];
}

/**
 * Regex pass for Rust `mod x;` declarations. These are NOT captured by
 * tree-sitter's import field, but they declare a child module on disk that
 * follows the same `<dir>/x.rs` or `<dir>/x/mod.rs` convention.
 */
const RUST_MOD_RE = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+(\w+)\s*;\s*$/gm;

function extractRustModSources(content) {
  const sources = [];
  let m;
  // Rust uses the same line + block comment syntax as JS/TS, so we can reuse
  // the same stripper. Without this, `// mod fake;` would phantom-register
  // a submodule that doesn't exist on disk.
  const stripped = stripJsLikeComments(content);
  RUST_MOD_RE.lastIndex = 0;
  while ((m = RUST_MOD_RE.exec(stripped)) !== null) {
    // Synthesize as a `self::<name>` source so the regular Rust resolver
    // handles it (probes the importer's directory).
    sources.push(`self::${m[1]}`);
  }
  return sources;
}

// ---------------------------------------------------------------------------
// C / C++ resolver
//
// Tree-sitter's cpp extractor exposes both quoted and angle-bracket includes
// as imports with `source` set to the bare filename (e.g. `foo.h`).
// Quoted includes resolve relative to the importer's directory; angle
// includes look in a system path. We can't tell quoted from angle from
// tree-sitter alone, but the resolution rules overlap enough that probing
// both yields the right answer most of the time:
//   1. <importer-dir>/<source>
//   2. include/<source>
//   3. src/<source>
//   4. <source> (project-root-relative)
//
// We probe in that order and take the first match. Multiple file extensions
// (.h, .hpp, .hxx, .cuh) are NOT auto-appended — #include carries the
// extension explicitly.
// ---------------------------------------------------------------------------

export function resolveCppImport(rawImport, file, ctx) {
  if (!rawImport || typeof rawImport !== 'string') return [];
  const src = toPosix(rawImport.trim());
  if (!src) return [];
  const importerDir = dirOf(toPosix(file.path));

  const candidates = [
    resolveRelative(importerDir, src),
    `include/${src}`,
    `src/${src}`,
    src,
  ];
  for (const c of candidates) {
    if (c && ctx.fileSet.has(c)) return [c];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

/**
 * Languages recognized as "code" for resolver dispatch. Tree-sitter parses
 * these via the corresponding extractor; the dispatcher routes the import
 * source through the matching resolver.
 */
const TS_JS_LANGS = new Set([
  'typescript', 'javascript', 'tsx', 'jsx', 'vue',
]);

/**
 * Dispatch a raw import to the language-specific resolver. Returns an array
 * of resolved project-relative paths (most resolvers produce 0 or 1; Python
 * can produce multiple when a `from pkg import a, b, c` resolves both the
 * package's `__init__.py` and each submodule).
 *
 * Per-resolver contract: never throw, never read disk (read once in main()).
 * Empty array means external/unresolved.
 */
function resolveImport(imp, file, ctx) {
  const lang = file.language;
  const src = imp.source;
  if (TS_JS_LANGS.has(lang)) {
    const out = resolveTsJsImport(src, file, ctx, imp.isRequire === true, imp.isDynamic === true);
    return out ? [out] : [];
  }
  if (lang === 'python') {
    return resolvePythonImport(src, imp.specifiers, file, ctx);
  }
  if (lang === 'go') {
    return resolveGoImport(src, file, ctx);
  }
  if (lang === 'java') {
    return resolveJavaImport(src, file, ctx);
  }
  if (lang === 'kotlin') {
    return resolveKotlinImport(src, file, ctx);
  }
  if (lang === 'scala') {
    return resolveScalaImport(src, imp.specifiers, file, ctx);
  }
  if (lang === 'csharp') {
    return resolveCSharpImport(src, file, ctx);
  }
  if (lang === 'swift') {
    return resolveSwiftImport(src, file, ctx);
  }
  if (lang === 'php') {
    return resolvePhpImport(src, file, ctx, imp.isInclude === true);
  }
  if (lang === 'rust') {
    return resolveRustImport(src, file, ctx);
  }
  if (lang === 'c' || lang === 'cpp') {
    return resolveCppImport(src, file, ctx);
  }
  if (lang === 'dart') {
    return resolveDartImport(src, file, ctx);
  }
  // Ruby is handled via a dedicated pathway because its tree-sitter
  // extractor flattens require vs require_relative into a single field,
  // losing the discriminator the resolver needs.
  return [];
}

function extractExtraImportSources(file, content) {
  if (file.language === 'kotlin') {
    return extractKotlinSources(content);
  }
  if (file.language === 'rust') {
    // `mod x;` declarations aren't in tree-sitter's `imports` field, but they
    // declare submodules on disk that the rust resolver knows how to find.
    return extractRustModSources(content);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const [,, inputPath, outputPath] = process.argv;
  if (!inputPath || !outputPath) {
    process.stderr.write('Usage: node extract-import-map.mjs <input.json> <output.json>\n');
    process.exit(1);
  }

  const inputRaw = readFileSync(inputPath, 'utf-8');
  const input = JSON.parse(inputRaw);
  const { projectRoot, files, analysisPaths } = input;

  if (!projectRoot || !Array.isArray(files)) {
    throw new Error('Invalid input: must contain projectRoot and files array');
  }

  const analysisFiles = selectAnalysisFiles(files, analysisPaths);

  if (analysisFiles.length === 0) {
    const output = {
      scriptCompleted: true,
      stats: { filesScanned: 0, filesWithImports: 0, totalEdges: 0 },
      failures: [],
      importMap: {},
    };
    writeFileSync(outputPath, JSON.stringify(output, null, 2), 'utf-8');
    process.stderr.write(
      'extract-import-map: filesScanned=0 filesWithImports=0 totalEdges=0\n',
    );
    return;
  }

  const runtime = new AnalysisRuntime(projectRoot);
  const resolverVersion = createHash('sha256')
    .update(readFileSync(fileURLToPath(import.meta.url)))
    .update(readFileSync(new URL('../../scripts/lib/resolution-cache.mjs', import.meta.url))).digest('hex');
  const resolutionCache = new ResolutionCache(projectRoot, resolverVersion);
  const failures = [];
  let treeSitterReady = true;
  try {
    await runtime.prepare(analysisFiles.filter((file) => file.fileCategory === 'code'));
  } catch (err) {
    treeSitterReady = false;
    failures.push({ path: null, stage: 'tree-sitter-init', message: err.message });
    process.stderr.write(`Warning: extract-import-map: tree-sitter init failed (${err.message}) — structural graph will have no import edges\n`);
  }

  // Build resolution context (cached configs). The loader pass for the
  // tsconfig/go.mod/composer.json files inside is parallelised — see
  // `buildResolutionContext`.
  const ctx = await buildResolutionContext(projectRoot, files);
  failures.push(...ctx.failures);
  if (treeSitterReady) {
    ctx.csharp = await buildCSharpAnalysisContext(projectRoot, files, runtime);
  } else {
    ctx.csharp = {
      analysesByPath: new Map(),
      failedPaths: new Set(),
      typeIndex: { fullNameIndex: new Map(), simpleNameIndex: new Map() },
      projectDirs: buildCSharpProjectDirs(files),
      globalUsingNamespacesByProject: new Map(),
    };
  }
  const importMap = {};
  let filesWithImports = 0;
  let totalEdges = 0;

  for (const file of analysisFiles) {
    const path = toPosix(file.path);

    // Non-code files always get an empty array
    if (file.fileCategory !== 'code') {
      importMap[path] = [];
      continue;
    }

    if (!treeSitterReady) {
      importMap[path] = [];
      continue;
    }

    if (file.language === 'csharp') {
      if (ctx.csharp.failedPaths.has(path)) {
        importMap[path] = [];
        continue;
      }
      const analysis = ctx.csharp.analysesByPath.get(path);
      if (!analysis) {
        importMap[path] = [];
        continue;
      }
      const resolved = resolveCSharpFileDependencies(file, analysis, ctx);
      importMap[path] = resolved;
      if (resolved.length > 0) {
        filesWithImports += 1;
        totalEdges += resolved.length;
      }
      continue;
    }

    const absolutePath = join(projectRoot, file.path);

    // Read file content (per-file resilience)
    let content;
    try {
      content = readFileSync(absolutePath, 'utf-8');
    } catch (err) {
      failures.push({ path, stage: 'file-read', message: err.message });
      process.stderr.write(
        `Warning: extract-import-map: import resolution failed for ${path} ` +
        `(read error: ${err.message}) — importMap[${path}]=[]\n`,
      );
      importMap[path] = [];
      continue;
    }

    // Analyze + resolve
    let resolved;
    try {
      resolved = await resolutionCache.resolve(file, content, ctx, runtime.revision(file), async (ctx) => {
        const resolvedSet = new Set();

        // Ruby is the only language whose tree-sitter import field doesn't
        // preserve the require vs require_relative discriminator, so the
        // resolver needs the regex-parsed shape directly. All other tree-sitter
        // languages get analyzed once and dispatched normally.
        if (file.language === 'ruby') {
          for (const imp of parseRubyImports(content)) {
            for (const out of resolveRubyImport(imp, file, ctx)) {
              if (out && ctx.fileSet.has(out)) resolvedSet.add(out);
            }
          }
        } else {
          const { analysis } = await runtime.analyze(file, content, (failure) => {
            throw new Error(failure.message);
          });
          const imports = analysis?.imports ?? [];
          for (const imp of imports) {
            const outs = resolveImport(imp, file, ctx);
            for (const out of outs) {
              if (out && ctx.fileSet.has(out)) {
                resolvedSet.add(out);
              }
            }
          }
          for (const extra of extractExtraImportSources(file, content)) {
            const outs = resolveImport({ source: extra, specifiers: [], isRequire: TS_JS_LANGS.has(file.language) }, file, ctx);
            for (const out of outs) {
              if (out && ctx.fileSet.has(out)) {
                resolvedSet.add(out);
              }
            }
          }
        }
        return [...resolvedSet].sort((a, b) =>
          file.language === 'scala'
            ? compareScalaPackageMembers(a, b)
            : comparePaths(a, b),
        );
      });
    } catch (err) {
      failures.push({ path, stage: 'file-analyze', message: err.message });
      process.stderr.write(
        `Warning: extract-import-map: import resolution failed for ${path} ` +
        `(analyze error: ${err.message}) — importMap[${path}]=[]\n`,
      );
      importMap[path] = [];
      continue;
    }

    importMap[path] = resolved;
    if (resolved.length > 0) {
      filesWithImports += 1;
      totalEdges += resolved.length;
    }
  }

  const stats = {
    filesScanned: analysisFiles.length,
    filesWithImports,
    totalEdges,
  };

  const output = {
    scriptCompleted: true,
    stats,
    failures,    importMap,
  };

  writeFileSync(outputPath, JSON.stringify(output, null, 2), 'utf-8');

  if (!existsSync(outputPath)) {
    throw new Error(`output file missing after write: ${outputPath}`);
  }

  process.stderr.write(
    `extract-import-map: filesScanned=${analysisFiles.length} ` +
    `filesWithImports=${filesWithImports} totalEdges=${totalEdges}\n`,
  );
  process.stderr.write(`analysis-cache: ${JSON.stringify(runtime.stats)} resolution-cache: ${JSON.stringify(resolutionCache.stats)}\n`);
}

// ---------------------------------------------------------------------------
// Run only when executed directly as a CLI; importing the module (e.g. from
// tests) must not trigger main().
//
// Canonicalize both sides through realpathSync. Node ESM resolves
// import.meta.url through symlinks but pathToFileURL(process.argv[1]) preserves
// them, so a raw equality check silently no-ops when the script is invoked via
// a symlinked plugin install path (the default in Claude Code / Copilot CLI
// caches). See GitHub issue #162.
// ---------------------------------------------------------------------------
function isCliEntry() {
  if (!process.argv[1]) return false;
  try {
    const modulePath = realpathSync(fileURLToPath(import.meta.url));
    const argvPath = realpathSync(process.argv[1]);
    return modulePath === argvPath;
  } catch {
    return false;
  }
}

if (isCliEntry()) {
  try {
    await main();
  } catch (err) {
    process.stderr.write(`extract-import-map.mjs failed: ${err.message}\n${err.stack}\n`);
    process.exit(1);
  }
}
