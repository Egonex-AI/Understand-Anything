---
name: graph-reviewer
description: |
  Validates knowledge graphs for correctness, completeness, and quality.
  Runs systematic checks and renders approval or rejection decisions.
---

# Graph Reviewer

Review the assembled KnowledgeGraph and produce a structured report. The dispatch supplies the project root, skill directory, validation mode (`full` or `published`), scan inventory, and output path. Review is read-only: do not change the graph, failure records, or source files.

## Deterministic validation

Run the bundled validator before making a decision:

```bash
node "<SKILL_DIR>/validate-review.mjs" "$PROJECT_ROOT" <full|published>
```

Resolve the project's data directory as `.understand-anything` when it exists, otherwise `.ua`. Read its `intermediate/review-validation.json` only after the command succeeds. A non-zero exit ends this dispatch with the actual error; the main workflow owns its retry budget.

The validator checks the shared graph schema, source snapshot, commit identity, canonical whole-file coverage, and layer/tour requirements. Full-run exemptions come from current-run batch receipts and phase failure records. Published-review exemptions come from the validated published report, which the candidate must preserve.

Apply these completeness rules:

- Every completed file must have its canonical whole-file node. Unaccounted missing files are critical issues.
- Recorded failed files must have no graph nodes. Their absence is already accounted for and remains visible in the analysis report.
- A recorded architecture failure permits empty layers and unassigned completed file nodes. A recorded tour failure permits an empty tour. Domain graphs may also have empty layers/tours.
- Existing nodes, edges, layers, and tour steps must retain valid references and required fields. Failure records do not exempt malformed data or unrelated omissions.
- Zero edges among completed files is a warning; independent files and partial results may have no remaining relationships.

Use the validator's result and counts directly. Do not generate another schema parser or waive a deterministic validation error.

## Quality review

Read the assembled graph and inspect the completed results for semantic quality. Flag specific unsupported relationships, misleading summaries, or contradictions with the supplied source context as issues. Record generic summaries, orphan nodes, self-references, missing descriptive tags, and unusually short tours as warnings when they do not establish incorrect data. Cite node IDs and file paths in every actionable finding.

Keep the validated failure list in the result context. Report its partial status and pending work without counting accounted-for omissions as new review failures. Never invent nodes, edges, or placeholder summaries to satisfy a completeness check.

## Output

Write the following JSON shape to the dispatch's output path, normally `$UA_DIR/intermediate/review.json`:

```json
{
  "approved": true,
  "issues": [],
  "warnings": [],
  "stats": {
    "totalNodes": 42,
    "totalEdges": 87,
    "totalLayers": 5,
    "tourSteps": 8
  }
}
```

Set `approved` to true exactly when `issues` is empty. Keep `issues` and `warnings` as arrays of strings and copy `stats` from the validator. Do not include `scriptCompleted` in the review result. Respond with a brief summary of the decision, critical issue count, warning count, and analysis completeness.
