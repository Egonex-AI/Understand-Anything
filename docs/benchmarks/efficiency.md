# Parsing and graph-query efficiency

The analysis pipeline shares structural extraction across import discovery,
batch construction, and file analysis. Query sessions retain indexes for a
published graph. These optimizations have separate measurement scopes.

## Measured results

Three sequential runs on 2026-12-16 used Node 24.21.0 on an Apple M4, macOS
arm64. The input was this repository's working tree based on
`c5268627d325b496b381e3ee2488a3e6a0416008`: 389 supported source files,
3,192,583 bytes, 1,514 nodes, 2,504 edges, and 57 directory layers.
The runs did not overlap with the test suite.

| Workload | Reference duration | Optimized duration | Measured ratio |
| --- | --- | --- | --- |
| Parse 389 files, empty cache versus unchanged populated cache | 1,434–1,548 ms | 44.1–49.7 ms | 30.6–32.9× |
| Exact Explain target, reusable index, per-query median | 14.77–16.78 ms | 0.00390–0.00415 ms | 3,742–4,047× |
| One-file Diff context, reusable index, per-query median | 0.232–0.254 ms | 0.00386–0.00455 ms | 55.9–65.5× |
| Search context, both BM25 indexes already built | 14.74–18.50 ms | 14.68–22.14 ms | 0.84–1.06× |
| Eight CLI Explain requests, separate processes versus one session | 1,413–1,742 ms | 302–341 ms | 4.67–5.11× |

Every comparison checks output equality. Each parsing pass reads current
source bytes; the populated-cache pass recorded 389 hits and zero parses.
Parsing ratios compare cache states of the new runtime. Explain, Diff, and
Search compare the old query functions compiled from the base commit with the
new query functions. CLI ratios compare the new CLI's two process lifecycles.

The graph is derived from actual declarations, containment, and uniquely
resolved same-file calls. Its summaries describe source locations and its
complexity labels use line counts. The 11,797 unresolved call records are
excluded. The dataset therefore exercises structural retrieval; it does not
evaluate model-generated summaries or whole-program call resolution.

Each function workload uses eight evenly spaced source-file targets and three
timing samples, reporting the median duration per target. Index construction
is measured separately at 1.85–2.94 ms. The Explain and Diff function timings
exclude graph loading, index construction, Git freshness checks, formatting,
and model work. The CLI measurement includes process startup, graph loading,
indexes, formatting, and freshness handling in an isolated non-Git project,
with source snippets omitted in both paths. Full-project Git freshness costs
require a separate measurement in the target repository.

The greater-than-100× result applies to repeated exact Explain function calls
with an existing index. Full analysis latency, model token consumption,
semantic quality, and Dashboard interaction latency have not been measured
by this benchmark. Search shows no consistent improvement in these runs.

Raw measurements:
[run 1](samples/efficiency-2026-12-16-1.json),
[run 2](samples/efficiency-2026-12-16-2.json),
[run 3](samples/efficiency-2026-12-16-3.json).

Validation included the full root test suite (1,153 passed, 4 skipped), the
core suite (1,078 passed), Python analysis tests (168 passed), and Python
knowledge tests (8 passed, 1 skipped). A subsequent focused run passed all 14
cache/materialization/MCP tests, including semantic partial completion.
Dashboard and standalone Viewer builds and ESLint completed successfully.

## Runtime behavior

- `GraphIndex` builds node, file, name, degree, adjacency, and layer membership
  indexes for one graph snapshot. Edge and node order remain deterministic.
  The search index is created on first use. Callers that reuse a snapshot must
  replace its index when changing the graph; queries without an explicit
  index build one from their current graph.
- CLI `QuerySession` and MCP share an eight-entry graph cache. Entries are
  separated by canonical project path and graph selection. Publication state
  is checked on every request; file identity, size, modification time, and
  change time determine snapshot replacement. Source freshness is checked on
  every query, and source snippets are not cached.
- `AnalysisRuntime` caches successful parser results under
  `$UA_DIR/cache/analysis`. Keys include source content, relative path,
  category, parser implementation, installed grammar bytes, and V8 version.
  Import discovery, export extraction, and structural extraction consume the
  same result. Parser initialization is reused within each process or worker.
  Failures and unsupported results are not cached.
- Import resolution records successful and unsuccessful file/configuration
  probes. Adding a higher-priority import candidate, removing an imported
  file, or changing an applicable configuration invalidates affected entries.
  File inventory and configuration discovery still run to establish current
  dependencies. `UA_ANALYSIS_CACHE_ROOT` redirects both persistent caches;
  the large-repository benchmark places them in its artifact directory.
- `prepare-structure.mjs` extracts selected batches with a bounded reusable
  worker pool and publishes an input-size-ordered dispatch schedule. Workers
  default to at most four. Structural evidence includes source fingerprints
  and analysis-run identity. File analyzers write compact semantic
  annotations; `materialize-batch.mjs` validates source identity, restores
  structural fields and containment, and emits complete bounded output
  parts. It also reports explicit per-file failures while preserving successful
  files. Existing completion, coverage, and incremental-symbol gates remain
  in the workflow.
- Dashboard container expansion uses a directed container-edge index.
  ELK results use an eight-entry cache keyed by the full layout input and
  strictness. Large keys are not retained. Layout inputs and returned cached
  results are cloned so caller and ELK mutations do not affect another layout.

## Reproduction

Build the core and skill packages and compile the baseline query source from
the recorded revision. Keep all benchmark artifacts in the ignored `.private/`
directory. From the repository root, with dependencies installed:

```bash
pnpm --filter @understand-anything/core build
pnpm --filter @understand-anything/skill build
mkdir -p .private/performance/tmp
mkdir -p .private/performance/source-baseline
git archive c5268627d325b496b381e3ee2488a3e6a0416008 \
  understand-anything-plugin/src understand-anything-plugin/tsconfig.json \
  | tar -x -C .private/performance/source-baseline
ln -s "$PWD/understand-anything-plugin/node_modules" \
  .private/performance/source-baseline/understand-anything-plugin/node_modules
pnpm exec tsc --project .private/performance/source-baseline/understand-anything-plugin/tsconfig.json
TMPDIR="$PWD/.private/performance/tmp" node scripts/benchmark-efficiency.mjs \
  --source "$PWD" \
  --baseline "$PWD/.private/performance/source-baseline/understand-anything-plugin/dist/index.js" \
  --output "$PWD/.private/performance/run-1.json"
```

Use a new output path for each run. The benchmark rejects a nonempty artifact
directory so the first parsing pass always starts without cached entries.
The JSON report records environment, source revision and dirty status, graph
size, cache statistics, query targets, timing samples, output equality, and
whether a model was invoked. Run repeated measurements without concurrent
builds or tests.

For a running query client, start
`node understand-anything-plugin/scripts/query-graph.mjs --project <root> --session`
and send one request per stdin line, such as
`{"id":"auth","mode":"explain","query":"src/auth.ts"}`.
The response contains the same `id` and formatted `text`. Closing stdin ends
the session. Invalid requests fail the process.
