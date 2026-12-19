#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";

const { values, positionals } = parseArgs({
  options: {
    project: { type: "string" }, limit: { type: "string" },
    "max-tokens": { type: "string" }, query: { type: "string" },
    mode: { type: "string", default: "search" },
    graph: { type: "string", default: "structural" },
    staged: { type: "boolean" }, base: { type: "string" },
    file: { type: "string", multiple: true }, "files-json": { type: "string" },
    "write-overlay": { type: "boolean" },
    session: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: true,
});
if (values.help) {
  console.log(`Usage: query-graph.mjs [--project <dir>] [--graph structural|domain]
  [--mode search|explain|diff|onboard] [--limit <1-50>] [--max-tokens <500-20000>]
  [--query <text>] [--] [query or explain target]
Diff: [--staged | --base <ref> | --file <path>... | --files-json <path>]
      [--write-overlay] (structural graph only)
Diff and onboard accept an optional query for additional ranked context.
Session: --session reads JSON requests from stdin, one per line, and writes
{id, text} responses. Fields: id, mode, graph, query, limit, maxTokens, files,
staged, base, writeOverlay. Graphs and indexes are reused until changed.`);
  process.exit(0);
}
function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}
function count(value, fallback, minimum, maximum, name) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) fail(`${name} must be an integer from ${minimum} to ${maximum}.`);
  return number;
}
const query = [values.query, ...positionals].filter(Boolean).join(" ").trim();
if (!["search", "explain", "diff", "onboard"].includes(values.mode)) fail("--mode must be search, explain, diff, or onboard.");
if (!values.session && ["search", "explain"].includes(values.mode) && !query) fail("Provide a query via --query or positional arguments. Use --help for usage.");
const diffOptions = values.staged || values.base !== undefined || values.file !== undefined || values["files-json"] !== undefined || values["write-overlay"];
if (values.mode !== "diff" && diffOptions) fail("Diff options require --mode diff.");
if ([values.staged, values.base !== undefined, values.file !== undefined, values["files-json"] !== undefined].filter(Boolean).length > 1) {
  fail("Choose one diff scope: --staged, --base, --file, or --files-json.");
}
if (values["write-overlay"] && values.graph !== "structural") fail("--write-overlay requires --graph structural.");
if (values.base === "") fail("--base must be a non-empty Git ref.");
if (values.session && (query || diffOptions || values.limit !== undefined || values["max-tokens"] !== undefined)) fail("Session query options belong in each JSON request.");
const maxSeedNodes = count(values.limit, 15, 1, 50, "--limit");
const maxTokens = count(values["max-tokens"], 3500, 500, 20000, "--max-tokens");
const projectRoot = resolve(values.project ?? process.cwd());
if (!existsSync(new URL("../dist/index.js", import.meta.url)) ||
    !existsSync(new URL("../packages/core/dist/index.js", import.meta.url))) {
  fail("Plugin build is missing. From the plugin root, run pnpm --filter @understand-anything/core build and pnpm --filter @understand-anything/skill build.");
}
const { QuerySession } = await import("../dist/index.js");
const session = new QuerySession(projectRoot);
if (values.session) {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    if (!request || typeof request !== "object" || Array.isArray(request)) fail("Session requests must be JSON objects.");
    const text = await session.query({ mode: values.mode, graph: values.graph, ...request });
    console.log(JSON.stringify({ id: request.id, text }));
  }
} else {
  console.log(await session.query({
    mode: values.mode, graph: values.graph, query, limit: maxSeedNodes, maxTokens,
    staged: values.staged, base: values.base, writeOverlay: values["write-overlay"],
    files: values["files-json"] !== undefined
      ? JSON.parse(readFileSync(resolve(values["files-json"]), "utf8")) : values.file,
  }));
}
