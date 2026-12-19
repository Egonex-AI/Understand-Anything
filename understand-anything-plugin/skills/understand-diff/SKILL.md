---
name: understand-diff
description: Use when you need to analyze git diffs or pull requests to understand what changed, affected components, and risks
---

# /understand-diff

Analyze changes using exact file mapping and the complete one-hop graph impact.

1. **Resolve the project and plugin roots.** Replace `<SKILL_DIR>` with the
   platform-reported directory for this skill. Resolve the real skill directory
   before moving up to the plugin root.

   ```bash
   PROJECT_ROOT=$(pwd -P)
   PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-${DEVIN_PLUGIN_ROOT:-}}"
   if [ -f "$PLUGIN_ROOT/understand-anything-plugin/scripts/query-graph.mjs" ]; then
     PLUGIN_ROOT="$PLUGIN_ROOT/understand-anything-plugin"
   fi
   if [ ! -f "$PLUGIN_ROOT/scripts/query-graph.mjs" ]; then
     PLUGIN_ROOT=$(cd -P "<SKILL_DIR>" && cd ../.. && pwd -P)
   fi
   ```

2. **Read `$PLUGIN_ROOT/skills/graph-retrieval.md`.** Follow its build checks and
   evidence rules. The helper runs `getGraphFreshnessBatch` against committed
   and working-tree changes; include every freshness warning and completeness
   warning when reporting impact.

3. **Run the shared diff helper with the requested scope.** The default includes
   staged, unstaged, and untracked project files. It excludes generated analysis
   artifacts and uses project-relative paths, including inside monorepos.

   ```bash
   node "$PLUGIN_ROOT/scripts/query-graph.mjs" --project "$PROJECT_ROOT" --mode diff --write-overlay
   ```

   Choose the scope from the user's request:
   - Staged changes: add `--staged`.
   - Feature branch: add `--base "<base-ref>"`; this uses `<base-ref>...HEAD`.
   - PR or supplied file list: obtain its actual changed paths and pass repeated
     `--file "<project-relative-path>"` options, or store a JSON string array in
     a project-local ignored scratch directory and pass `--files-json "<path>"`.
     Include both old and new paths for renames. Convert repository-relative
     paths to the analyzed project's root and exclude sibling projects.
   - Business impact: run an additional query with `--graph domain`, the same
     file scope, and without `--write-overlay`.

   Use one file scope per invocation. Any Git, graph, or argument failure stops
   the command; report the error before continuing the analysis.

4. **Investigate the changes.** Read the actual diff. Use `--mode search --
   "<question>"` for related behavior, symbols, business rules, or design tokens.
   The diff mode also accepts `--query "<question>"` to append ranked evidence
   to its full impact report. Retrieval limits apply to that additional context.
   Keep the complete changed/affected node sets from the diff report when
   assessing impact. Report unmapped files explicitly.

5. **Explain changed components, affected components, layers, and risks.** Cite
   the changed code and the relationships supporting each potential impact.
   The helper writes `diff-overlay.json` only when `--write-overlay` is present;
   its node IDs come directly from the same impact calculation. Tell the user
   that `/understand-dashboard` can display the overlay.
