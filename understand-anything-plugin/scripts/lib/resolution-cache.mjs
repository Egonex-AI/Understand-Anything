import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { resolveUaDir } from '../../packages/core/dist/index.js';

function digest(value) {
  return createHash('sha256').update(serialize(value)).digest('hex');
}

function dependencyValue(context, { name, operation, key }) {
  const value = context[name];
  if (!(value instanceof Map || value instanceof Set)) throw new Error(`Invalid resolution dependency: ${name}`);
  if (operation === 'size') return value.size;
  if (operation === 'all') return value;
  if (operation === 'has') return value.has(key);
  if (operation === 'get' && value instanceof Map) return value.get(key);
  throw new Error(`Invalid resolution dependency operation: ${operation}`);
}

/** Records both successful and unsuccessful probes, including nearest-config lookups. */
export class ResolutionCache {
  constructor(projectRoot, version) {
    this.directory = join(process.env.UA_ANALYSIS_CACHE_ROOT ?? join(resolveUaDir(projectRoot), 'cache'), 'resolution');
    this.version = version;
    this.stats = { hits: 0, misses: 0 };
  }

  async resolve(file, content, context, parserVersion, compute) {
    const path = join(this.directory, `${digest(file.path)}.json`);
    const input = digest([this.version, parserVersion, file.path, file.language, file.fileCategory, content]);
    if (existsSync(path)) {
      const cached = JSON.parse(readFileSync(path, 'utf8'));
      if (cached.input === input) {
        if (!Array.isArray(cached.dependencies) || !Array.isArray(cached.result) || cached.result.some((item) => typeof item !== 'string')) {
          throw new Error(`Invalid resolution cache entry for ${file.path}`);
        }
        if (cached.dependencies.every((dependency) => digest(dependencyValue(context, dependency)) === dependency.digest)) {
          this.stats.hits++;
          return cached.result;
        }
      }
    }
    this.stats.misses++;
    const dependencies = new Map();
    const record = (name, operation, key) => {
      const dependency = { name, operation, key };
      dependencies.set(JSON.stringify(dependency), { ...dependency, digest: digest(dependencyValue(context, dependency)) });
    };
    const traced = { ...context };
    for (const [name, value] of Object.entries(context)) {
      if (name.startsWith('_') || !(value instanceof Map || value instanceof Set)) continue;
      traced[name] = new Proxy(value, {
        get(target, property) {
          if (property === 'size') {
            record(name, 'size');
            return target.size;
          }
          if (property === 'get' || property === 'has') return (key) => {
            record(name, property, key);
            return target[property](key);
          };
          if (['set', 'add', 'delete', 'clear'].includes(property)) throw new Error(`Resolution context is read-only: ${name}`);
          record(name, 'all');
          const member = Reflect.get(target, property, target);
          return typeof member === 'function' ? member.bind(target) : member;
        },
      });
    }
    const result = await compute(traced);
    if (context.failures.length === 0 && !context._warnedNoGoModule.has(file.path) && !context._warnedNoRustCrateRoot.has(file.path)) {
      mkdirSync(this.directory, { recursive: true });
      const temporary = `${path}.${randomUUID()}.pending`;
      writeFileSync(temporary, JSON.stringify({ input, dependencies: [...dependencies.values()], result }), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, path);
    }
    return result;
  }
}
