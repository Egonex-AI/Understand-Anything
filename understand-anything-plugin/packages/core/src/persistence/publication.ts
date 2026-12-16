import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const names = ["knowledge-graph.json", "fingerprints.json", "meta.json"] as const;
type ArtifactName = typeof names[number];
type Artifacts = Record<ArtifactName, unknown>;
interface Journal {
  version: 1;
  previous: Record<ArtifactName, string | null>;
  next: Record<ArtifactName, string>;
}
const journalName = "publication.json";

function assertRegular(path: string): void {
  if (existsSync(path) && !lstatSync(path).isFile()) throw new Error(`Publication target is not a regular file: ${path}`);
}

function atomicWrite(path: string, content: string): void {
  const pending = `${path}.pending-${randomUUID()}`;
  writeFileSync(pending, content, { flush: true, flag: "wx" });
  renameSync(pending, path);
}

function readJournal(directory: string): Journal {
  const journal = JSON.parse(readFileSync(join(directory, journalName), "utf8")) as Journal;
  if (journal.version !== 1 || names.some(name =>
    (journal.previous?.[name] !== null && typeof journal.previous?.[name] !== "string")
    || typeof journal.next?.[name] !== "string")) {
    throw new Error("Invalid publication journal; baseline remains unavailable");
  }
  return journal;
}

export function assertPublicationComplete(directory: string): void {
  if (existsSync(join(directory, journalName))) {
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
    previous[name] = existsSync(path) ? readFileSync(path, "utf8") : null;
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
  if (!existsSync(path)) return false;
  const journal = readJournal(directory);
  for (const name of names) assertRegular(join(directory, name));
  for (const name of names) {
    const target = join(directory, name);
    const previous = journal.previous[name];
    if (previous === null) rmSync(target, { force: true });
    else atomicWrite(target, previous);
  }
  rmSync(path);
  return true;
}

export function commitAnalysisPublication(directory: string): void {
  const journal = readJournal(directory);
  let committed = false;
  try {
    for (const name of names) {
      assertRegular(join(directory, name));
      atomicWrite(join(directory, name), journal.next[name]);
    }
    // 元数据最后更新；删除日志后读取方才接受这批结果。
    rmSync(join(directory, journalName));
    committed = true;
  } finally {
    if (!committed) recoverAnalysisPublication(directory);
  }
}
