# Auto-Update Knowledge Graph (Internal — Hook-Triggered)

Incrementally update the knowledge graph after a commit. Do not ask the user for confirmation.

**Analysis rule:** every content change in the analysis inventory requires file-analyzer, including implementation and comment edits with unchanged signatures. Deletion-only, ignored-only, and generated-artifact-only updates need no file-analyzer. Whole-graph architecture/tour agents run when the prepared plan requests them.

## Phase 0 — Pre-flight and deterministic preparation

1. Set `PROJECT_ROOT` to the current working directory. Resolve the data directory once:

   ```bash
   UA_DIR="$PROJECT_ROOT/$([ -d "$PROJECT_ROOT/.understand-anything" ] && echo .understand-anything || echo .ua)"
   ```

2. Resolve `$PLUGIN_ROOT` from `$CLAUDE_PLUGIN_ROOT`, then `$DEVIN_PLUGIN_ROOT`, then the parent of the `hooks/` directory containing this prompt file (the path the hook told you to read — this covers Devin plugin installs, whose agent shell has no plugin-root variable), then `$HOME/.understand-anything-plugin`, validating that it contains `skills/understand/prepare-incremental.mjs`. If it cannot be found, report the error and **STOP** without changing metadata. Ensure core is built.
3. Run `node "$PLUGIN_ROOT/skills/understand/recover-publication.mjs" "$PROJECT_ROOT"` before reading any baseline. A non-zero exit stops this invocation. Require `$UA_DIR/knowledge-graph.json` and `$UA_DIR/meta.json`. If either is missing, report that `/understand` must create a baseline and **STOP**.
4. Read `analysisPolicy` from `$UA_DIR/fingerprints.json`. If the file or field is missing, or its value is not `raw-bytes-v2`, invoke `/understand --full` to rebuild the baseline and stop this incremental path. Otherwise read `gitCommitHash` from meta as `$LAST_COMMIT_HASH`; get `$HEAD_COMMIT` with `git rev-parse HEAD`. Read `analysis.status` from the graph. If the commits match and the status is not `partial`, report that the graph is current and **STOP**. A partial graph always continues to preparation so pending files and phases can be retried.
5. Ensure core is built, then run the bundled helper with parameterized arguments:

   ```bash
   node "$PLUGIN_ROOT/skills/understand/prepare-incremental.mjs" \
     "$PROJECT_ROOT" \
     "$LAST_COMMIT_HASH"
   ```

   The helper is authoritative for `git diff --name-status -z`, renames, spaces, POSIX normalization, the current scan/ignore rules, structural fingerprints, generated artifacts, and selective import-map refresh. Do not recreate or post-filter its decisions.
6. Read `$UA_DIR/intermediate/incremental-plan.json`.

   | Action | Required behavior |
   |---|---|
   | `SKIP` | Run the finalizer below. It advances scan/fingerprint/meta only when analyzed content is unchanged, and intentionally advances nothing for generated-only commits. Report zero tokens spent and **STOP**. |
   | `PARTIAL_UPDATE` | Continue with targeted analysis. |
   | `ARCHITECTURE_UPDATE` | Continue with targeted analysis, then rerun architecture and tour. |
   | `FULL_UPDATE` | Immediately invoke `/understand --full`; do not patch the incremental baseline. |

7. **Resolve the stored output language.** Read `$UA_DIR/config.json`; if it has an `outputLanguage` field, construct `$LANGUAGE_DIRECTIVE` from it using the exact template in `/understand`'s language configuration step (the "Language directive template"). This hook has no user interaction, so the stored preference is the only source — never re-detect. If `config.json` is missing or has no `outputLanguage`, leave `$LANGUAGE_DIRECTIVE` unset and omit it from the lesson dispatch in Phase 3 (the writer treats the directive as optional).

   SKIP finalizer:

   ```bash
   node "$PLUGIN_ROOT/skills/understand/finalize-incremental.mjs" "$PROJECT_ROOT"
   ```

## Phase 1 — Targeted file analysis

Label every dispatch, including symbol retries, as incremental. Omit the `Full analysis completion` line from the shared prompt template and do not call `complete-batch.mjs` for these batches.

Read `filesToAnalyze` and `preparedFailures` from the plan. Dispatch only `filesToAnalyze`; `filesToReanalyze` is the full coverage inventory and also includes prepared parser failures. Those failures are recorded in `incremental-failures.json` and `scan-result.json.importFailures`, and excluded from `changed-files.json`. Keep their original records, emit no nodes or edges for those files, and include the failures in the result summary. A subsequent preparation retries their parser before scheduling file analysis.

The dispatch list includes source files whose semantic edges targeted a pending file. Reanalyze those callers and regenerate current edges to recovered targets. Preserve the pending symbol checklist supplied by `incremental-symbol-baseline.json`, including its per-file source revision; it is validation evidence, not graph output to copy.

- If the list is empty, dispatch no agent and create no new batch file. Continue directly to merge; `batch-existing.json` already contains the pruned graph. This covers deletion-only updates at zero token cost.
- Otherwise compute only changed batches:

  ```bash
  node "$PLUGIN_ROOT/skills/understand/compute-batches.mjs" "$PROJECT_ROOT" \
    --changed-files="$UA_DIR/intermediate/changed-files.json"
  ```

  Dispatch file-analyzer for those batches only, using `agents/file-analyzer.md` and the batch prompt contract from the `/understand` skill. Include `previousSymbols` for each batch's files from `incremental-symbol-baseline.json`: old symbol IDs, names, types, paths, line ranges, and class containment. Existing symbols that still exist must survive significance filtering. Preserve each original batch index in its output filename. Retry a failed dispatch once. For each unresolved file, run `node "$PLUGIN_ROOT/skills/understand/record-incremental-failure.mjs" "$PROJECT_ROOT" file-analysis "<actual failure reason>" "<filePath>"`, using `structure` or `call-graph` for extraction failures. Remove failed files' nodes and incident edges from current batch outputs and retain successful results. Do not start another retry loop in this invocation.

## Phase 2 — Merge

Run the deterministic merge in both empty and non-empty analyzer cases:

```bash
python "$PLUGIN_ROOT/skills/understand/merge-batch-graphs.py" "$PROJECT_ROOT"
```

It combines `batch-existing.json` with fresh batches and recovers imports from the refreshed `scan-result.json`, including `config:`, `schema:`, `service:`, and other valid whole-file nodes. Require both a successful exit and `$UA_DIR/intermediate/assembled-graph.json`; failed candidates remain on disk for diagnosis.

Merge runs `validate-incremental-symbols.mjs`, comparing the preserved old symbols with the candidate and base/current source. Read `incremental-symbol-report.json` for per-file counts, missing IDs/names, and still-present/deleted/unknown classifications. A same-size node set can still have missing symbols. Confirmed deletions are allowed; still-present or unknown omissions block publication.

Merge also preserves normalized dangling edge candidates from fresh batches in `incremental-edge-candidates.json` before discarding unresolved endpoints. Every successful validation reconciles both endpoint IDs, including first-pass updates without a retry and repairs where omitted symbols return. This evidence excludes `batch-existing.json` and is cleared by fresh preparation.

Previous edges from files that are not reanalyzed into reanalyzed files, other than `imports`, are kept as `inboundEdges` in `incremental-symbol-baseline.json`. Every successful validation maps their targets through accepted symbol replacements, adds them only where the candidate lacks the same edge, and drops those whose target no longer exists.

Current endpoint descriptors take precedence over baseline aliases when IDs are reused. Repair defers incoming edges outside the retained batch until their original HEAD identities are matched, preventing a reused ID from attaching an old current-analysis reference to a different symbol.

If the report has `unresolvedFiles`, prepare one targeted symbol retry:

```bash
node "$PLUGIN_ROOT/skills/understand/prepare-symbol-retry.mjs" "$PROJECT_ROOT"
```

Dispatch only `batches[]` from `incremental-symbol-retry.json`, with the usual file-analyzer prompt and its supplied `files`, `batchIndex`, `batchImportData`, `neighborMap`, `previousSymbols`, and `missingSymbols`. Reanalyze those files completely. The helper preserves other merged results in `batch-0.json`, removes affected nodes and outgoing edges, and clears old numeric shards before repair. Current inbound edges from other files remain candidates until merge reconciles their replacement targets and drops dangling references. Rerun merge after this one repair. Never paste old nodes or semantic edges back into the candidate. The attempt is recorded for the base/head commits, even across repeated prepare calls.

If repair preparation fails, stop with diagnostics. If the repair dispatch or second symbol check still cannot account for a file, record its failure with `record-incremental-failure.mjs`, including the unresolved IDs and reason, remove that file's nodes and incident edges from current batches, and merge the remaining successful results. The failed file stays pending and receives no analyzed fingerprint. Other merge failures without eligible unresolved files stop immediately.

Languages without a deterministic structural parser (including `.sh`, `.ps1`, and `.bat`) cannot have missing symbols automatically confirmed as deleted. Callables without explicit class containment also require source verification when their IDs/names are unchanged, regardless of whether class nodes were emitted. These cases remain `unknown`; after the bounded retry, record the affected file as failed and omit it from the partial graph. Do not use supplemental LLM inspection or regex guesses to waive the gate.

Do not dispatch assemble-reviewer for automatic updates. Run graph-reviewer only when `rerunReview === true`, after the incremental save, using the review path in SKILL.md.

## Phase 3 — Conditional architecture and tour

- For `PARTIAL_UPDATE`, dispatch neither agent. The finalizer preserves existing layer assignments and tour prose, removes dangling references/empty layers, and assigns new nodes deterministically by directory depth, graph connectivity, then prior layer order.
- For `ARCHITECTURE_UPDATE`, dispatch architecture-analyzer only when `rerunArchitecture === true`, using the merged nodes/edges and previous layers for naming stability; write `$UA_DIR/intermediate/layers.json`. Dispatch tour-builder only when `rerunTour === true`; write `$UA_DIR/intermediate/tour.json`. After a successful tour, run `node "$PLUGIN_ROOT/skills/understand/normalize-tour.mjs" "$PROJECT_ROOT"` and use `tour.normalized.json` for lessons. Clear this run's lesson scratch files without touching served lessons. Dispatch `code-lesson-writer` using SKILL.md §Code Lessons: bounded detailed batches, `$LANGUAGE_DIRECTIVE`, and normalized output in `$UA_DIR/intermediate/code-lessons.normalized.json`. Retry a failed lesson batch once; if it still fails, leave no staged document, record the warning, and continue. Publication removes the stale served lessons after the graph is saved.

Honor `rerunArchitecture` and `rerunTour` separately, including recovery runs that request only one phase. Retry each dispatched agent once. If it still fails, record the phase with `record-incremental-failure.mjs <projectRoot> <architecture|tour> "<actual failure reason>"` and continue with empty layers/tour for that failed phase. Skip lessons when the tour failed. Never reuse output from a previous attempt.

## Phase 4 — Atomic save and baseline patch

Run:

```bash
node "$PLUGIN_ROOT/skills/understand/finalize-incremental.mjs" "$PROJECT_ROOT"
```

The finalizer performs deterministic graph/layer/tour validation and independently reruns the shared symbol check on the exact graph before writing. It saves `analysis.status`, completed/expected file lists and failure details with the graph. It patches successful fingerprints, removes deleted and failed-file fingerprints, and updates `meta.json` with the completed count. A graph-save failure must never advance the fingerprint or commit baseline. If symbol loss is first detected here, follow the same bounded retry and explicit failure-recording procedure, rerun merge and applicable phases, then finalize. Wrong roots, source changes, invalid graph data and mismatched failure records stop publication. Report partial status explicitly and finish the invocation; the next invocation retries pending work.

After the finalizer exits successfully, publish lessons with the same rules as **Lesson publication** in SKILL.md's incremental save gate — only lessons staged by the current invocation: atomically move `$UA_DIR/intermediate/code-lessons.normalized.json` over `$UA_DIR/code-lessons.json` when this run staged it; when lessons were attempted but skipped or failed, delete a served `$UA_DIR/code-lessons.json` instead; when the finalizer failed, touch nothing so the previous graph and lessons stay consistent. `PARTIAL_UPDATE` never attempts lessons, but incremental updates can still delete or newly ignore files from the graph while their source-derived lessons survive — so for every action except `SKIP` (and `PARTIAL_UPDATE` in particular), after the finalizer succeeds and the publication rules above have been applied, run:

```bash
node "$PLUGIN_ROOT/skills/understand/prune-code-lessons.mjs" "$PROJECT_ROOT"
```

The helper removes only entries whose file path has no node in the saved graph and leaves every surviving lesson's content untouched (the file is rewritten as normalized 2-space JSON). If the prune itself fails, report the warning and continue — the saved graph is already final and the idempotent helper can prune the orphans again on the next run; never roll the graph back for it.

Report:

- action taken;
- files structurally analyzed;
- deleted/ignored/content/generated counts from the plan;
- whether architecture/tour ran;
- output path.

## Error handling

- Never fall back to a hand-written regex fingerprint script or an extension-only changed-file filter.
- Never pass a deleted or ignored path to file-analyzer.
- Never update `meta.json` after a failed graph/agent phase.
- Never update `meta.json` for a generated-artifact-only commit.
- Surface every warning or failure; a subsequent run can safely retry because the helper reconstructs the previous inventory from scan results, graph node `filePath` values, and fingerprints.
