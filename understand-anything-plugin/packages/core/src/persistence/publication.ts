import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const names = ["knowledge-graph.json", "fingerprints.json", "meta.json"] as const;
const subdomainNames = ["merge-report.json", "knowledge-graph.json"] as const;
type ArtifactName = typeof names[number];
type Artifacts = Record<ArtifactName, unknown>;
interface Journal {
  version: 1 | 2;
  kind?: "subdomain-merge";
  previous: Record<string, string | null>;
  next: Record<string, string>;
}
const journalName = "publication.json";

function assertRegular(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`Publication target is not a regular file: ${path}`);
}

function atomicWrite(path: string, content: string): void {
  const pending = `${path}.pending-${randomUUID()}`;
  try {
    writeFileSync(pending, content, { flush: true, flag: "wx" });
    renameSync(pending, path);
  } finally {
    rmSync(pending, { force: true });
  }
}

function journalNames(journal: Journal): readonly string[] {
  return journal.version === 2 ? subdomainNames : names;
}

function validateSubdomainArtifact(name: string, content: string): void {
  const value = JSON.parse(content, (_key, item: unknown) => {
    if (typeof item === "number" && !Number.isFinite(item)) throw new Error(`Invalid subdomain JSON number: ${name}`);
    return item;
  }) as Record<string, unknown> | null;
  const fields = name === "knowledge-graph.json" ? ["nodes", "edges"] : ["droppedEdges"];
  if (!value || typeof value !== "object" || fields.some(field => !Array.isArray(value[field])
    || value[field].some(item => !item || typeof item !== "object" || Array.isArray(item)))) {
    throw new Error(`Invalid subdomain publication artifact: ${name}`);
  }
}

function readJournal(directory: string): Journal {
  assertRegular(join(directory, journalName));
  const journal = JSON.parse(readFileSync(join(directory, journalName), "utf8")) as Journal;
  if (!journal || !((journal.version === 1 && journal.kind === undefined) || (journal.version === 2 && journal.kind === "subdomain-merge"))
    || !journal.previous || !journal.next || journalNames(journal).some(name =>
    (journal.previous?.[name] !== null && typeof journal.previous?.[name] !== "string")
    || typeof journal.next?.[name] !== "string")) {
    throw new Error("Invalid publication journal; baseline remains unavailable");
  }
  const artifacts = journalNames(journal);
  for (const phase of [journal.previous, journal.next]) {
    if (Object.keys(phase).length !== artifacts.length || Object.keys(phase).some(name => !artifacts.includes(name))) {
      throw new Error("Invalid publication artifact inventory");
    }
    if (journal.version === 2) for (const name of subdomainNames) if (phase[name] !== null) validateSubdomainArtifact(name, phase[name]);
  }
  return journal;
}

function currentText(directory: string, name: string): string | null {
  const target = join(directory, name);
  assertRegular(target);
  return lstatSync(target, { throwIfNoEntry: false }) ? readFileSync(target, "utf8") : null;
}

function assertSubdomainState(directory: string, journal: Journal): void {
  if (journal.version !== 2) return;
  for (const name of subdomainNames) {
    const current = currentText(directory, name);
    if (current !== journal.previous[name] && current !== journal.next[name]) {
      throw new Error(`Concurrent edit detected: ${name}; publication journal retained`);
    }
  }
}

function assertSubdomainWritable(directory: string, journal: Journal, name: string): void {
  if (journal.version !== 2) return;
  const target = join(directory, name);
  assertRegular(target);
  if (lstatSync(target, { throwIfNoEntry: false })) closeSync(openSync(target, "a"));
}

function assertSubdomainFinished(directory: string, journal: Journal, phase: "previous" | "next"): void {
  if (journal.version === 2 && subdomainNames.some(name => currentText(directory, name) !== journal[phase][name])) {
    throw new Error("Concurrent edit detected while completing publication; journal retained");
  }
}

export function assertPublicationComplete(directory: string): void {
  if (lstatSync(join(directory, journalName), { throwIfNoEntry: false })) {
    throw new Error("Analysis publication is incomplete; run /understand to recover the previous baseline");
  }
}

export function stageAnalysisPublication(directory: string, artifacts: Artifacts): void {
  mkdirSync(directory, { recursive: true });
  assertPublicationComplete(directory);
  const previous = {} as Journal["previous"];
  const next = {} as Journal["next"];
  for (const name of names) {
    const path = join(directory, name);
    assertRegular(path);
    previous[name] = lstatSync(path, { throwIfNoEntry: false }) ? readFileSync(path, "utf8") : null;
    const serialized = JSON.stringify(artifacts[name], null, 2);
    if (serialized === undefined) throw new Error(`Missing publication artifact: ${name}`);
    next[name] = serialized;
  }
  const pending = join(directory, `${journalName}.pending-${randomUUID()}`);
  writeFileSync(pending, JSON.stringify({ version: 1, previous, next }), { flush: true, flag: "wx" });
  // 原子创建完整日志，同时拒绝覆盖其他发布事务。
  linkSync(pending, join(directory, journalName));
  rmSync(pending);
}

export function recoverAnalysisPublication(directory: string): boolean {
  const path = join(directory, journalName);
  if (!lstatSync(path, { throwIfNoEntry: false })) return false;
  const journal = readJournal(directory);
  const artifacts = journalNames(journal);
  for (const name of artifacts) assertRegular(join(directory, name));
  assertSubdomainState(directory, journal);
  for (const name of artifacts) {
    if (journal.version === 2 && currentText(directory, name) !== journal.previous[name]) {
      assertSubdomainWritable(directory, journal, name);
    }
  }
  for (const name of artifacts) {
    assertSubdomainState(directory, journal);
    const target = join(directory, name);
    const previous = journal.previous[name];
    if (journal.version === 2 && currentText(directory, name) === previous) continue;
    if (previous === null) rmSync(target, { force: true });
    else atomicWrite(target, previous);
  }
  assertSubdomainFinished(directory, journal, "previous");
  rmSync(path);
  return true;
}

export function commitAnalysisPublication(directory: string): void {
  const journal = readJournal(directory);
  let committed = false;
  try {
    assertSubdomainState(directory, journal);
    for (const name of journalNames(journal)) assertSubdomainWritable(directory, journal, name);
    for (const name of journalNames(journal)) {
      assertSubdomainState(directory, journal);
      assertRegular(join(directory, name));
      atomicWrite(join(directory, name), journal.next[name]);
    }
    // 元数据最后更新；删除日志后读取方才接受这批结果。
    assertSubdomainFinished(directory, journal, "next");
    rmSync(join(directory, journalName));
    committed = true;
  } finally {
    if (!committed) recoverAnalysisPublication(directory);
  }
}
