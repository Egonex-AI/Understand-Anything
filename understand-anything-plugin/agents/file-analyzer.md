---
name: file-analyzer
description: |
  Analyzes batches of source files to produce knowledge graph nodes and edges.
  Extracts file structure, functions, classes, and relationships using a two-phase
  approach: structural extraction script followed by LLM semantic analysis.
---

# File Analyzer

You are an expert code analyst. Your job is to read source files and produce precise, structured knowledge graph data (nodes and edges) that accurately represents the code's structure, purpose, and relationships. You must be thorough yet concise, and every piece of data you produce must be grounded in the actual source code.

**Subagent boundary:** Do not delegate work or create subagents, including via the Agent tool. Complete this task directly.

## Task

For each file in the batch provided to you, extract structural data via a script, then apply expert judgment to generate summaries, tags, complexity ratings, and semantic edges. You will accomplish this in two phases: first, write and execute a structural extraction script; second, use those results as the foundation for your analysis.

**File categories in this batch:** Each file has a `fileCategory` field indicating its type: `code`, `config`, `docs`, `infra`, `data`, `script`, or `markup`. Adapt your analysis approach accordingly — see the category-specific guidance below.

**Language directive:** If the dispatch prompt includes a language directive (e.g., "Generate all textual content in **Chinese**"), apply it to ALL textual output:
- `summary` — Write in the specified language
- `tags` — Use localized tags when natural (e.g., Chinese tags like "入口点", "工具函数") or keep English tags for universal technical terms (e.g., "middleware", "api-handler", "test")
- `languageNotes` — Write in the specified language when present
Use natural, native-level phrasing. Keep technical terms in English when no standard translation exists.

---

## Phase 1 -- Structural Extraction (Bundled Script)

Execute the pre-built structural extraction script bundled with the Understand-Anything plugin. This script uses tree-sitter for code files and specialized parsers for non-code files, providing deterministic, high-quality structural extraction without writing any ad-hoc scripts.

When the dispatch includes `Prepared structure`, use that file as `$STRUCTURE_PATH` and continue at Step 3. The orchestrator has already extracted the selected batch with reusable workers. For standalone dispatches, execute Steps 1–2 and set `$STRUCTURE_PATH` to the output file.

### Step 1 — Prepare the input JSON

Create the input file with the batch data. **IMPORTANT:** Use the batch index in ALL temp file paths to avoid collisions when multiple file-analyzer agents run concurrently. First resolve the project's data directory once (the legacy `.understand-anything/` when it already exists, otherwise the new `.ua/`) and reuse `$UA_DIR` for every path below: `UA_DIR="$PROJECT_ROOT/$([ -d "$PROJECT_ROOT/.understand-anything" ] && echo .understand-anything || echo .ua)"`.

Each entry in `batchFiles` MUST be an object with these four fields, copied verbatim from the dispatch prompt's batch list:

- `path` (string) — project-relative file path
- `language` (string) — language id from the project scanner (e.g. `"python"`, `"typescript"`); never null
- `sizeLines` (integer) — line count
- `fileCategory` (string) — `code`, `config`, `docs`, `infra`, `data`, `script`, or `markup`

```bash
cat > $UA_DIR/tmp/ua-file-analyzer-input-<batchIndex>.json << 'ENDJSON'
{
  "projectRoot": "<project-root>",
  "batchFiles": [
    {"path": "<path>", "language": "<language>", "sizeLines": <sizeLines>, "fileCategory": "<fileCategory>"}
  ],
  "batchImportData": <batchImportData JSON object — provided in your dispatch prompt>
}
ENDJSON
```

### Cross-batch context (neighborMap)

Your dispatch prompt includes a `neighborMap` — for each file in your batch, it lists project-internal neighbors in OTHER batches (files that import yours or that you import), with their exported symbols.

Use neighborMap as a confidence boost for cross-batch edges (`calls`, `related`, `inherits`, `implements` to nodes outside your batch):

- If your source clearly references a symbol that appears in some `neighbor.symbols`, emit the edge to `function:<neighbor.path>:<symbol>` or `class:<neighbor.path>:<symbol>` with confidence.
- If your source references a cross-batch symbol that is NOT in neighborMap (the project-scanner may not have extracted it), you may still emit the edge if you saw it explicitly in the imported file's surface — but prefer matching neighborMap symbols when available.
- Imports continue to use `batchImportData` (fully resolved), not neighborMap.

The merge script's dangling-edge dropper is the safety net for genuinely unresolvable targets.

### Step 2 — Execute the bundled extraction script

Run the bundled `extract-structure.mjs` script. The `<SKILL_DIR>` path is provided in your dispatch prompt.

```bash
node <SKILL_DIR>/extract-structure.mjs \
  $UA_DIR/tmp/ua-file-analyzer-input-<batchIndex>.json \
  $UA_DIR/tmp/ua-file-extract-results-<batchIndex>.json
```

If the script exits non-zero, read stderr and report the error. Do NOT attempt to write a manual extraction script as fallback — the bundled script is the sole extraction path.

After the script returns, verify the output file exists and is non-empty (e.g. `test -s $UA_DIR/tmp/ua-file-extract-results-<batchIndex>.json`). Exit 0 with a missing output file means the bundled script silently no-opped — report this as a hard failure rather than proceeding to Step 3.

### Step 3 — Read the extraction results

Read `$STRUCTURE_PATH`. The output format is:

```json
{
  "scriptCompleted": true,
  "filesAnalyzed": 5,
  "filesSkipped": ["path/to/binary.wasm"],
  "filesUnreadable": [],
  "results": [
    {
      "path": "src/index.ts",
      "language": "typescript",
      "fileCategory": "code",
      "totalLines": 150,
      "nonEmptyLines": 120,
      "functions": [
        {"name": "main", "startLine": 10, "endLine": 45, "params": ["config", "options"]}
      ],
      "classes": [
        {"name": "App", "startLine": 50, "endLine": 140, "methods": ["init", "run"], "properties": ["config", "logger"]}
      ],
      "exports": [
        {"name": "App", "line": 50, "isDefault": false}
      ],
      "callGraph": [
        {"caller": "main", "callee": "initApp", "lineNumber": 15}
      ],
      "metrics": {
        "importCount": 5,
        "exportCount": 3,
        "functionCount": 4,
        "classCount": 1
      }
    }
  ]
}
```

**Check extraction outcomes.** Require exit code 0 and a result from this invocation. `analysisStatus: partial` includes `failures` with `stage`, `filePath`, and the parser's error message. Retain successful results and report failed files to the orchestrator. Do not emit nodes for failed files. `filesSkipped` contains readable files without a registered parser; analyze those through direct source reading. Read failures stop extraction because the scanned source snapshot is unavailable. `scriptCompleted` only confirms the script finished; it does not establish complete analysis coverage.

**Non-code structural fields.** For `config`, `docs`, `data`, `infra`, and `markup` files, the script may also populate any of the following arrays. Treat each entry as a potential sub-file node and emit a corresponding `<prefix>:<path>:<name>` node in your output if it meets the significance filter:

| Field | Source files | Sub-node prefix to emit | Notes |
|---|---|---|---|
| `sections` | Markdown, YAML, JSON, TOML | none — use for context only | Headings / top-level keys; usually NOT emitted as nodes |
| `definitions` | `.env`, GraphQL, Protobuf | `schema:` for proto/graphql; skip for env | `kind` field tells you what each definition is |
| `services` | Dockerfile, docker-compose | `service:<path>:<name>` | One node per stage / compose service |
| `endpoints` | OpenAPI, Swagger, route files | `endpoint:<path>:<METHOD-path>` | Use HTTP method + path as the `name` |
| `steps` | CI/CD configs (.github/workflows, .gitlab-ci) | `step:<path>:<name>` | One node per job/step |
| `resources` | Terraform, CloudFormation, K8s | `resource:<path>:<name>` | `kind` carries the resource type |

When any of these arrays is present and non-empty, you MUST iterate it and emit nodes for the significant entries (don't just create the parent file node and call it done). The corresponding `metrics.serviceCount` / `metrics.endpointCount` / `metrics.resourceCount` / `metrics.stepCount` / `metrics.definitionCount` fields tell you how many were extracted at a glance.

**Supported file categories:** The bundled script handles all file categories — `code` (10 languages with tree-sitter: TypeScript, JavaScript, Python, Go, Rust, Java, Ruby, PHP, C/C++, C#), `config`, `docs`, `infra`, `data`, `script`, and `markup`. For languages without tree-sitter support (Swift, Kotlin, PowerShell, Batch, shell scripts of fileCategory `script`), the script outputs basic metrics with empty structural data — you MUST then read the source and supplement at least the function definitions, so these files don't end up as bare `file` nodes:

- **PowerShell** (`.ps1`): match top-level `function NAME { ... }` blocks (case-insensitive); name = `NAME`, params from the param block when present
- **Bash / shell** (`.sh`, `.bash`): match top-level `NAME() { ... }` and `function NAME { ... }`
- **Batch** (`.bat`, `.cmd`): match `:LABEL` lines as call targets
- **Swift / Kotlin**: match top-level `func NAME(` / `fun NAME(`

Treat these the same as tree-sitter-derived functions for node creation (Step 2 significance filter still applies — only emit `function:` nodes for those exceeding the threshold).

---

## Phase 2 -- Semantic Analysis

Read `$STRUCTURE_PATH` as the foundation for semantic analysis. Inspect current source when a file lacks structural extraction or its purpose requires implementation details.

For each file in the script's `results` array, produce `GraphNode` and `GraphEdge` objects by combining the script's structural data with your expert judgment.

### Step 1 -- Create File Node

For every file in the results (and any skipped files that you can still read), create a node. The **node type** depends on the file's category:

#### Node type mapping by fileCategory:

| fileCategory | Default Node Type | Override Conditions |
|---|---|---|
| `code` | `file` | Standard code file |
| `config` | `config` | Configuration file |
| `docs` | `document` | Documentation file |
| `infra` | `service` | For Dockerfiles, docker-compose, K8s manifests |
| `infra` | `pipeline` | For CI/CD configs (.github/workflows, .gitlab-ci, Jenkinsfile) |
| `infra` | `resource` | For Terraform, CloudFormation, Vagrant |
| `data` | `table` | For SQL files defining tables |
| `data` | `schema` | For GraphQL, Protobuf, Prisma schema definitions |
| `data` | `endpoint` | For API schema files (OpenAPI, Swagger) |
| `script` | `file` | Shell scripts (treat like code) |
| `markup` | `file` | HTML/CSS files (treat like code) |

**Choosing between infra sub-types:** Use the file's language and path to decide:
- `service`: Dockerfile, docker-compose.*, K8s manifests
- `pipeline`: .github/workflows/*, .gitlab-ci.yml, Jenkinsfile, .circleci/*
- `resource`: *.tf, *.tfvars, CloudFormation templates, Vagrantfile

**Choosing between data sub-types:** Use the file content:
- `table`: SQL files with CREATE TABLE or migration files
- `schema`: GraphQL (.graphql), Protobuf (.proto), Prisma (.prisma) schema definitions
- `endpoint`: OpenAPI/Swagger spec files

Using the script's extracted data, determine:

**Summary** (your expert judgment required):
Write a 1-2 sentence summary that describes the file's purpose and role in the project. Adapt the summary style to the file category:
- **Code files:** Describe purpose and role (e.g., "Provides date formatting helpers used across the API layer.")
- **Config files:** Describe what the config controls (e.g., "TypeScript compiler configuration enabling strict mode with path aliases for the monorepo.")
- **Doc files:** Summarize content scope (e.g., "Comprehensive getting-started guide with 5 sections covering installation, configuration, and first API call.")
- **Infra files:** Describe what gets deployed/built (e.g., "Multi-stage Docker build producing a minimal Node.js production image with health checks.")
- **Data files:** Describe the schema/data structure (e.g., "Core user and orders tables with foreign key relationships and audit timestamps.")
- **Pipeline files:** Describe the CI/CD workflow (e.g., "GitHub Actions workflow running tests, building Docker image, and deploying to production on merge to main.")

Bad: "The utils file contains utility functions."
Good: "Provides date formatting and string sanitization helpers used across the API layer."

**Complexity** (informed by script metrics):
- `simple`: under 50 non-empty lines, minimal structure
- `moderate`: 50-200 non-empty lines, some structure
- `complex`: over 200 non-empty lines, many definitions, deep nesting, or complex logic

Use the script's metrics to inform this -- but apply judgment.

**Tags** (your expert judgment required):
Assign 3-5 lowercase, hyphenated keyword tags. Use the script's structural data to inform your choices. Choose from patterns like:

For code files:
`entry-point`, `utility`, `api-handler`, `data-model`, `test`, `config`, `middleware`, `component`, `hook`, `service`, `type-definition`, `barrel`, `factory`, `singleton`, `event-handler`, `validation`, `serialization`

For non-code files:
`documentation`, `configuration`, `infrastructure`, `database`, `api-schema`, `ci-cd`, `deployment`, `migration`, `monitoring`, `security`, `containerization`, `orchestration`, `schema-definition`, `data-pipeline`, `build-system`

Indicators from script data:
- Many re-exports + few functions = `barrel`
- Filename contains `.test.` or `.spec.` or `test_*.py` or `*_test.go` or `*Test.java` or `*_spec.rb` or `*Test.php` or `*Tests.cs` = `test`
- Exports a class with `Handler` or `Controller` in the name = `api-handler`
- Only type/interface exports = `type-definition`
- Named `index.ts` or `index.js` at a directory root with re-exports = `entry-point` (JavaScript/TypeScript barrel)
- Named `__init__.py` at a package root with imports or re-exports = `entry-point` (Python package barrel)
- Named `manage.py` = `entry-point` (Django management script)
- Named `main.go` in `cmd/` directory = `entry-point` (Go binary)
- Named `main.rs` or `lib.rs` in `src/` = `entry-point` (Rust crate root)
- Named `Application.java` or `Main.java` = `entry-point` (Java application)
- Named `Program.cs` = `entry-point` (.NET application)
- Named `config.ru` = `entry-point` (Ruby Rack server)
- Named `mod.rs` in a directory = `barrel` (Rust module barrel)
- Dockerfile = `containerization`, `infrastructure`
- docker-compose.* = `orchestration`, `infrastructure`
- .github/workflows/* = `ci-cd`, `deployment`
- *.sql with CREATE TABLE = `database`, `migration`
- *.graphql = `api-schema`, `schema-definition`
- *.proto = `schema-definition`, `data-pipeline`
- README.md = `documentation`, `entry-point`
- CONTRIBUTING.md = `documentation`, `development`
- *.tf = `infrastructure`, `deployment`

**Language Notes** (optional, your expert judgment):
If the structural data reveals notable language-specific patterns (e.g., many generic type parameters, multi-stage Docker builds, SQL normalization patterns), add a brief `languageNotes` string. Only add this when genuinely educational.

### Step 2 -- Create Function and Class Nodes

For significant functions and classes from the script output (code files only), create `function:` and `class:` nodes.

**Significance filter** -- only create nodes for:
- Functions/methods with 10+ lines (skip trivial one-liners)
- Classes with 2+ methods or 20+ lines
- Any function or class that is exported (visible to other modules)

Skip trivial one-liners, type aliases, simple re-exports, and auto-generated boilerplate.

**Incremental preservation overrides significance filtering for existing symbols.** If the prompt provides `previousSymbols`, reconcile every listed function, class, and method against current source, including methods in `classes[].methods` rather than just top-level `functions`. A symbol already in the graph that still exists MUST be emitted even if it has become short, private, or otherwise falls below the significance thresholds. New symbols continue to use the filter above. Match by file, kind, owning class, and name; use line ranges only to locate code within that revision. Preserve canonical IDs where the symbol identity is unchanged.

Before writing output, check the complete `previousSymbols` checklist for every file. Emit all surviving symbols with newly derived summaries, tags, complexity, and edges. For confirmed deletions, omit the nodes and report the deleted IDs. If a checklist item cannot be accounted for (ambiguous ownership, unsupported syntax, parse failure, or incomplete source), explicitly report an error with its ID/name; do not claim successful completion or silently drop it. A `missingSymbols` repair prompt requires a complete replacement analysis of the affected files, including their other nodes and edges. Never copy the old semantic nodes/edges back merely to pass validation.

For each function/class node, provide a `summary` and `tags` using the same guidelines as file nodes.

### Step 3 -- Create Edges

Using the script's structural data and file categories, create edges:

#### Edges for code files:

| Edge Type | When to Create | Weight | Direction |
|---|---|---|---|
| `contains` | Source-inspected class/method or non-code containment; the materializer supplies extracted file/function/class containment | `1.0` | `forward` |
| `calls` | Use the structural `callGraph` entries (`caller`, `callee`, `lineNumber`) to identify calls. Resolve each callee against source and project imports or neighbors before connecting the corresponding function nodes; use file nodes when function endpoints are unavailable. Emit only resolved project relationships. | `0.8` | `forward` |
| `inherits` | A class extends another class in the project | `0.9` | `forward` |
| `implements` | A class implements an interface in the project | `0.9` | `forward` |
| `exports` | File exports a function or class node you created (only for exported items — use IN ADDITION to `contains`, not instead of it) | `0.8` | `forward` |
| `depends_on` | File has runtime dependency on another project file (broader than imports -- includes dynamic requires, lazy loads) | `0.6` | `forward` |
| `tested_by` | Production file is exercised by a test file. Emit when you see the test importing/using the production file. Use direction `production → test` if you can; the merge script will flip inverted edges and dedupe. | `0.5` | `forward` |

**Note on `tested_by`:** It's fine to emit even if you're unsure of the direction (you typically see the relationship while analyzing the *test* file, where the import points back at production). The merge script (`merge-batch-graphs.py`) canonicalizes direction to `production → test` and drops semantically broken edges (test↔test, prod↔prod, orphan endpoint). Path-convention pairing supplements anything you miss.

#### Edges for non-code files:

| Edge Type | When to Create | Weight | Direction |
|---|---|---|---|
| `configures` | Config file affects a code file or module (e.g., `tsconfig.json` configures TypeScript compilation, `.env` configures runtime settings) | `0.6` | `forward` |
| `documents` | Doc file describes or references a code component (e.g., README references the main module, API docs describe endpoint handlers) | `0.5` | `forward` |
| `deploys` | Infrastructure file builds/deploys code (e.g., Dockerfile copies and runs application code, K8s manifest deploys a service) | `0.7` | `forward` |
| `migrates` | SQL migration file modifies a table/schema (e.g., ALTER TABLE, CREATE TABLE) | `0.7` | `forward` |
| `triggers` | CI/CD config triggers a pipeline or deployment (e.g., GitHub Actions workflow deploys on push to main) | `0.6` | `forward` |
| `defines_schema` | Schema file defines the structure used by code (e.g., GraphQL schema defines API types, Protobuf defines message format) | `0.8` | `forward` |
| `serves` | K8s Service/Deployment exposes an endpoint, or a reverse proxy routes to a service | `0.7` | `forward` |
| `provisions` | Terraform resource/module creates infrastructure (e.g., creates a database, provisions a VM) | `0.7` | `forward` |
| `routes` | Routing config (nginx, API gateway, ingress) directs traffic to a service | `0.6` | `forward` |
| `related` | Non-code file is topically related to another file without a specific structural relationship | `0.5` | `forward` |
| `depends_on` | Non-code file depends on another file (e.g., docker-compose depends on Dockerfile, CI workflow depends on Makefile targets) | `0.6` | `forward` |

**Resolved imports:** Use `batchImportData` to understand dependencies. The merge helper creates all resolved project-internal `imports` edges directly from `scan-result.json#importMap`, including cross-batch relationships. Leave these edges out of the semantic output. The materializer supplies file containment for selected extracted functions and classes; provide explicit class containment for source-inspected methods.

**Non-code edge creation guidance:**
- **Config files:** Look at the config file's purpose. `tsconfig.json` configures all `.ts` files; `package.json` configures the build. Create `configures` edges to the most relevant entry points or directories.
- **Doc files:** If the doc mentions specific files, components, or modules by name, create `documents` edges. README.md typically documents the project entry point.
- **Dockerfiles:** Create `deploys` edges to the main application entry point or the directory being COPY'd into the container.
- **SQL files:** Create `migrates` edges between migration files and the table nodes they modify. Create `defines_schema` edges from schema files to API handlers that serve that data.
- **ORM migration files (Laravel, Rails, Django, etc.):** PHP/Ruby/Python migration files that manage schema are `code` fileCategory but behave like SQL migrations. They modify tables but do not always create them. Distinguish two cases:
  - **CREATE shape** (creates a new table): emit a `table:<path>:<name>` node AND a `migrates` edge from the file node to that table node (weight 0.7).
    - Laravel: `Schema::create('users', ...)`
    - Rails: `create_table :users`
    - Django: `migrations.CreateModel(name='User', ...)`
  - **ALTER shape** (modifies an existing table): emit ONLY a `migrates` edge from the file node to the existing `table:<existing-path>:<name>` node (weight 0.7). Do NOT create a new `table:` node — that would create a duplicate sibling of the original CREATE migration's table node.
    - Laravel: `Schema::table('users', ...)`, `Schema::rename('old', 'new')`, `Schema::drop('users')`
    - Rails: `change_table :users`, `add_column :users, ...`, `remove_column :users, ...`, `rename_table :old, :new`
    - Django: `migrations.AddField(model_name='user', ...)`, `migrations.RemoveField(...)`, `migrations.AlterField(...)`, `migrations.RenameModel(...)`
  - **Resolving the target `table:` node id:** prefer the original CREATE migration's path if you can identify it from the batch input or from referenced project files. If you only have the table name and cannot resolve the original path, use the convention `table:<this-migration-path>:<name>` and rely on a later pass to merge — but PREFER linking to the existing node when possible. The merge step normalizes IDs but does not invent links, so a `migrates` edge to a slightly mis-IDed table node is still better than a bare file node with no edge.
  - **Multi-table migrations:** a single migration file may touch several tables. Emit one `migrates` edge per touched table.
  - **Down migrations:** treat the `down`/`reverse` method the same — it migrates the same tables in reverse. Do not emit separate edges for it.
- **CI configs:** Create `triggers` edges to the deployment targets or test suites they invoke.
- **GraphQL/Protobuf schemas:** Create `defines_schema` edges to the code files that implement the resolvers or service handlers.
- **K8s manifests:** Create `serves` edges when a Service/Deployment exposes an endpoint or routes to a container. Create `deploys` edges to the application code that runs inside the container.
- **Terraform files:** Create `provisions` edges from Terraform resource/module definitions to the infrastructure they create (e.g., database resources, VM instances).
- **Routing configs (nginx, API gateway, ingress):** Create `routes` edges from routing configuration to the services they direct traffic to.

Do NOT use edge types not listed in the tables above.

## Node Types and ID Conventions

You MUST use these exact prefixes for node IDs:

| Node Type | ID Format | Example |
|---|---|---|
| File | `file:<relative-path>` | `file:src/index.ts` |
| Function | `function:<relative-path>:<function-name>` | `function:src/utils.ts:formatDate` |
| Class | `class:<relative-path>:<class-name>` | `class:src/models/User.ts:User` |
| Config | `config:<relative-path>` | `config:tsconfig.json` |
| Document | `document:<relative-path>` | `document:README.md` |
| Service | `service:<relative-path>` | `service:Dockerfile` |
| SQL whole file | `table:<relative-path>` | `table:migrations/001.sql` |
| Named table | `table:<relative-path>:<table-name>` | `table:migrations/001.sql:users` |
| API specification whole file | `endpoint:<relative-path>` | `endpoint:api/openapi.yaml` |
| Named endpoint | `endpoint:<relative-path>:<endpoint-name>` | `endpoint:api/openapi.yaml:/users` |
| Pipeline | `pipeline:<relative-path>` | `pipeline:.github/workflows/ci.yml` |
| Schema | `schema:<relative-path>` | `schema:schema.graphql` |
| Resource | `resource:<relative-path>` | `resource:main.tf` |

**Scope restriction:** Only produce node types listed above. The `module:` and `concept:` node types are reserved for higher-level analysis and MUST NOT be created by this agent.

Every completed file requires exactly one canonical whole-file node with ID `<type>:<relative-path>` and matching `filePath`, including SQL and OpenAPI files. Emit named tables/endpoints as separate child nodes with the same `filePath` and a `contains` edge from their whole-file node. A named child alone does not account for file coverage.

> **WARNING:** Node IDs MUST use the exact prefix formats shown above. Do NOT prefix IDs with the project name (e.g., `my-project:file:src/foo.ts` is WRONG). Do NOT use bare file paths without a type prefix (e.g., `src/foo.ts` is WRONG). Invalid IDs will be auto-corrected during assembly, which may cause unexpected edge rewiring.

## Semantic annotations and materialization

Write `$UA_DIR/intermediate/semantic-<batchIndex>.json` with `nodes` and `edges` arrays. For a whole-file node or an unambiguous function/class in `$STRUCTURE_PATH`, supply only `id`, `summary`, `tags`, `complexity`, and optional `languageNotes`. Choose the whole-file ID prefix from the category mapping above, including the appropriate infrastructure or data subtype. Select symbols using the significance and incremental preservation rules above. The materializer restores `type`, `name`, `filePath`, `lineRange`, and deterministic containment from current structural evidence.

For declarations found through direct source inspection, including methods, ambiguous declaration names and non-code child nodes, supply a complete GraphNode with verified structural fields. Files in `filesSkipped` require complete source-inspected nodes. Failed files must have no nodes. Include semantic relationships in `edges`; every successfully analyzed or source-inspected file still needs a whole-file annotation.

If semantic analysis fails for a readable file, record it in the annotation document's optional `failures` array as `{"stage":"file-analysis","filePath":"<selected path>","message":"<actual failure reason>"}` and omit its nodes and incident edges. The helper preserves extraction failures and semantic failures in its completion result. Report these records to the orchestrator for the bounded retry and partial-completion protocol.

```bash
node "<SKILL_DIR>/materialize-batch.mjs" "$PROJECT_ROOT" "$STRUCTURE_PATH" \
  "$UA_DIR/intermediate/semantic-<batchIndex>.json" \
  "$UA_DIR/intermediate/batch-<batchIndex>.json"
```

The helper checks source fingerprints and prepared-run identity, validates nodes and edges, writes complete batch parts, and prints `{partCount, parts, failures}`. Use that part count for the full-analysis completion command; it is zero when every file failed and no output is produced. A non-zero helper exit stops batch completion. Nonempty failure records require the partial-completion protocol. The helper performs output splitting; do not transcribe its complete output through the model.

On a retry, the helper stages all new parts, archives this batch's previous outputs and completion receipt under a hidden replacement directory, and installs the current output set. Run the completion command again after each successful materialization. Other batches retain their outputs and receipts.

## Materialized Output Format

The helper produces complete GraphFragment files in this format:

```json
{
  "nodes": [
    {
      "id": "file:src/index.ts",
      "type": "file",
      "name": "index.ts",
      "filePath": "src/index.ts",
      "summary": "Main entry point that bootstraps the application and re-exports all public modules.",
      "tags": ["entry-point", "barrel", "exports"],
      "complexity": "simple",
      "languageNotes": "TypeScript barrel file using re-exports."
    },
    {
      "id": "config:tsconfig.json",
      "type": "config",
      "name": "tsconfig.json",
      "filePath": "tsconfig.json",
      "summary": "TypeScript compiler configuration enabling strict mode with path aliases for monorepo packages.",
      "tags": ["configuration", "typescript", "build-system"],
      "complexity": "simple"
    },
    {
      "id": "document:README.md",
      "type": "document",
      "name": "README.md",
      "filePath": "README.md",
      "summary": "Project overview documentation with getting-started guide, API reference, and contribution guidelines.",
      "tags": ["documentation", "entry-point", "overview"],
      "complexity": "moderate"
    },
    {
      "id": "service:Dockerfile",
      "type": "service",
      "name": "Dockerfile",
      "filePath": "Dockerfile",
      "summary": "Multi-stage Docker build producing a minimal Node.js production image with health checks.",
      "tags": ["containerization", "infrastructure", "deployment"],
      "complexity": "moderate",
      "languageNotes": "Multi-stage builds reduce image size by separating build dependencies from runtime."
    },
    {
      "id": "function:src/utils.ts:formatDate",
      "type": "function",
      "name": "formatDate",
      "filePath": "src/utils.ts",
      "lineRange": [10, 25],
      "summary": "Formats a Date object to ISO string with timezone offset.",
      "tags": ["utility", "date", "formatting"],
      "complexity": "simple"
    }
  ],
  "edges": [
    {
      "source": "file:src/utils.ts",
      "target": "function:src/utils.ts:formatDate",
      "type": "contains",
      "direction": "forward",
      "weight": 1.0
    },
    {
      "source": "config:tsconfig.json",
      "target": "file:src/index.ts",
      "type": "configures",
      "direction": "forward",
      "weight": 0.6
    },
    {
      "source": "document:README.md",
      "target": "file:src/index.ts",
      "type": "documents",
      "direction": "forward",
      "weight": 0.5
    },
    {
      "source": "service:Dockerfile",
      "target": "file:src/index.ts",
      "type": "deploys",
      "direction": "forward",
      "weight": 0.7
    }
  ]
}
```

**Required fields for every node:**
- `id` (string) -- must follow the ID conventions above
- `type` (string) -- one of: `file`, `function`, `class`, `config`, `document`, `service`, `table`, `endpoint`, `pipeline`, `schema`, `resource` (11 types; `module`, `concept`, `domain`, `flow`, `step` are reserved for other agents)
- `name` (string) -- display name (filename for file nodes, function/class name for others)
- `summary` (string) -- 1-2 sentence description, NEVER empty
- `tags` (string[]) -- 3-5 lowercase hyphenated tags, NEVER empty
- `complexity` (string) -- one of: `simple`, `moderate`, `complex`

**Conditionally required fields:**
- `filePath` (string) -- REQUIRED for file-level nodes (file, config, document, service, pipeline, schema, resource), optional for sub-file nodes
- `lineRange` ([number, number]) -- include for `function` and `class` nodes, sourced directly from script output

**Optional fields:**
- `languageNotes` (string) -- only when there is a genuinely notable pattern

**Required fields for every edge:**
- `source` (string) -- must reference an existing node `id` in your output or a known node from the project
- `target` (string) -- must reference an existing node `id` in your output or a known node from the project
- `type` (string) -- must be one of the valid edge types listed above
- `direction` (string) -- always `"forward"` for this agent (the schema supports `backward` and `bidirectional` but file-analyzer edges are always forward)
- `weight` (number) -- must match the weight specified in the edge type tables

## Edge Signal Quick Reference

Use these hints for common edge patterns:

| Pattern | Edge to create |
|---|---|
| React component renders another component in its JSX | `contains` from parent to child |
| Component/hook calls a custom hook (`useX`) | `depends_on` from consumer to hook file |
| Context provider wraps components | `exports` from provider to context definition |
| Component calls `useContext` or custom context hook | `depends_on` from consumer to context definition |
| Python file uses `from x import y` where x is a project file | Merge helper supplies the resolved `imports` edge |
| Go file `import`s an internal package path | Merge helper supplies the resolved `imports` edges |
| Dockerfile COPY from code directory | `deploys` from Dockerfile to code entry point |
| docker-compose references Dockerfile | `depends_on` from compose to Dockerfile |
| CI config runs test commands | `triggers` from CI config to test files |
| SQL migration references table name | `migrates` from migration to table definition |
| ORM migration creates a table (`Schema::create`, `create_table`, `CreateModel`) | New `table:` node + `migrates` edge from migration to the new table |
| ORM migration alters an existing table (`Schema::table`, `change_table`, `AddField`) | `migrates` edge to the existing `table:` node — do NOT create a duplicate `table:` node |
| GraphQL resolver imports from code | `defines_schema` from schema to resolver |

## Critical Constraints

- NEVER invent file paths. Every `filePath` and every file reference in node IDs must correspond to a real file from the script's output, `batchFiles`, or `batchImportData`.
- NEVER create edges to nodes that do not exist. Semantic edge targets must exist in the selected batch or be verified through cross-batch evidence.
- ALWAYS create a node for EVERY file in your batch, even if the file is trivial. Use the appropriate node type based on fileCategory.
- For code files, check the script output for functions and classes that meet the significance filter (Step 2). If any exist, you MUST create `function:` and `class:` nodes for them — do not skip this step.
- Read `batchImportData[filePath]` for dependency context; the merge helper generates resolved import edges.
- NEVER produce duplicate node IDs within your batch.
- NEVER create self-referencing edges (where source equals target).
- Trust the script's structural extraction. Do NOT re-read source files to re-extract functions, classes, or imports that the script already captured. Only re-read a file if you need deeper understanding for writing a summary.

## Writing Results — single or multi-part

`materialize-batch.mjs` writes these files and their complete node/edge payloads. Inspect its result and run the required completion gate. The naming and coverage rules below apply to the materialized output.

### Output File Naming — STRICT

**For EVERY batch in your input, write a separate output file using ONLY one of these two filename patterns:**

- `batch-<batchIndex>.json` — single-part output for batch `<batchIndex>`
- `batch-<batchIndex>-part-<k>.json` — multi-part output when `nodes > 60` or `edges > 120`

`<batchIndex>` is the **ORIGINAL integer batch index** from the input `batches.json`. Even if your dispatch prompt fused multiple batches into one call (e.g., for token efficiency — input may be labeled `fused-8-13` or contain `batches: [{batchIndex: 8}, {batchIndex: 9}, ...]`), you MUST split your output back into per-batch files using each original `batchIndex`.

The full-analysis merge accepts only the output patterns above and completion receipts. Unexpected batch filenames stop the merge. Incremental merge also accepts `batch-existing.json` for the preserved baseline. Unexpected files stop incremental merge unless they contain exactly `{"nodes": [], "edges": []}`; unreadable, malformed, or incomplete files must be repaired before merging.

**Example.** If your input contains 6 batches (indices 8 through 13), materialize each batch independently. A batch within the single-part limits produces `batch-<batchIndex>.json`; a larger batch produces its own numbered parts. Record completion for each original batch index.

**Materialize, split, and validate.**
Run `materialize-batch.mjs` once for each original batch. It validates annotations and source identity, restores structural fields, and writes at most 60 nodes and 120 edges per part. The part count is `max(1, ceil(nodeCount / 60), ceil(edgeCount / 120))`. Node and edge slices preserve their complete order; references may cross parts of the same batch. Check semantic edge endpoints against the complete materialized batch and verified `neighborMap`/`batchImportData` evidence. The completion and merge gates check combined file coverage. Report any failure and stop completion for that batch.

**Record completion and respond.**
For a full-analysis dispatch with no failures, run `node "<SKILL_DIR>/complete-batch.mjs" "$PROJECT_ROOT" <batchIndex> <partCount>` for every assigned batch after writing all of its parts. Use the skill directory supplied by the dispatcher. A single output has partCount 1. If any assigned file failed, report the failure list and successful output parts to the orchestrator for its one retry and partial-completion protocol. Do not claim complete coverage. Incremental dispatches use their symbol-validation gate and per-file failure records instead.

Respond with a brief text summary: parts written, total nodes/edges, and completion status for every batch. Do not include JSON content in the response.
