import { closeSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isUtf8 } from "node:buffer";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { GraphNode } from "@understand-anything/core/types";

export interface SourceSnippet {
  filePath: string;
  lineRange: [number, number];
  code: string;
  truncated?: boolean;
}

const CODE_TYPES = new Set(["file", "function", "class", "module"]);
const UNAVAILABLE_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]);

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Source I/O is deliberately confined to the Node skill package. */
export function collectSourceSnippets(
  nodes: GraphNode[], projectRoot: string, excludeFiles: ReadonlySet<string> = new Set(),
): { snippets: Record<string, SourceSnippet>; notes: Record<string, string> } {
  const root = realpathSync(projectRoot);
  const excluded = new Set([...excludeFiles].map((file) => resolve(root, file.replace(/\\/g, "/"))));
  const snippets: Record<string, SourceSnippet> = Object.create(null);
  const notes: Record<string, string> = Object.create(null);
  const candidates = nodes.filter((node) => CODE_TYPES.has(node.type) && node.filePath && node.lineRange).slice(0, 5);
  for (const node of candidates) {
    const filePath = node.filePath!;
    const [start, end] = node.lineRange!;
    const target = resolve(root, filePath.replace(/\\/g, "/"));
    if (excluded.has(target)) {
      notes[node.id] = "Source omitted: file excluded by freshness check.";
      continue;
    }
    if (!inside(root, target)) {
      notes[node.id] = "Source omitted: path is outside the project.";
      continue;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      notes[node.id] = "Source omitted: invalid line range.";
      continue;
    }
    try {
      const canonical = realpathSync(target);
      if (!inside(root, canonical)) {
        notes[node.id] = "Source omitted: path is outside the project.";
        continue;
      }
      if (excluded.has(canonical)) {
        notes[node.id] = "Source omitted: file excluded by freshness check.";
        continue;
      }
      const fd = openSync(canonical, "r");
      let bytes: Buffer;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
          notes[node.id] = "Source omitted: not a regular text file within the 2 MiB limit.";
          continue;
        }
        bytes = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      if (bytes.includes(0) || !isUtf8(bytes)) {
        notes[node.id] = "Source omitted: binary or non-UTF-8 file.";
        continue;
      }
      const text = bytes.toString("utf8");
      const lines = text.split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      if (end > lines.length) {
        notes[node.id] = "Source omitted: line range no longer exists.";
        continue;
      }
      const last = Math.min(end, start + 44);
      snippets[node.id] = { filePath, lineRange: [start, last], code: lines.slice(start - 1, last).join("\n"), truncated: last < end };
    } catch (error) {
      // Missing or unreadable source is an expected omission, never a search failure.
      if (!UNAVAILABLE_CODES.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      notes[node.id] = "Source omitted: file is missing or unreadable.";
    }
  }
  return { snippets, notes };
}
