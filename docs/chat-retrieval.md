# Chat retrieval

Dashboard search, MCP `understand_search`, and the chat skill use the browser-safe
`SearchEngine` in `@understand-anything/core/search`. It indexes graph metadata in
memory using MiniSearch BM25+, code identifier tokens, native word segmentation,
and CJK bigrams. Search results retain the dashboard contract: scores range from
zero (best) to one (worst). Exact symbols and filenames receive the highest rank.

`buildChatContext(graph, query, options)` accepts a seed count as its third
argument, or a `ChatContextOptions` object. Defaults are 15 seeds, 15 supporting
nodes, and 3,500 estimated context tokens. Supporting nodes are scored by semantic
edge weight and seed relevance, divided by the square root of their total degree.
Only neighbors of the original seeds are considered. Ties use node IDs.

When `projectRoot` is supplied, the top five eligible seed code nodes can include
source snippets. Paths must resolve inside the canonical project root. Snippets
use inclusive graph line ranges, capped at 45 lines. `excludeFiles` identifies
changed files whose graph line ranges must not be used. Missing, unreadable,
binary, oversized, and invalid-range sources receive an omission note.

`formatContextForPrompt` renders seed details, compact supporting nodes, layers,
and relationships within `maxTokens`. The deterministic estimate uses four ASCII
characters or 1.5 CJK characters per token; actual model tokenizers can differ.
Whole source fences are included only when they fit. The budget applies to this
formatted context; chat instructions, user questions, and freshness warnings are
separate text.

## Optional retrieval providers

`buildChatContextWithProvider` and `buildChatPromptWithProvider` accept an explicit
`ChatRetrievalProvider`. Its `retrieve({ query, limit, project })` method returns
existing UA node IDs in descending relevance order, synchronously or through a
Promise. UA removes unknown and duplicate IDs, applies the seed limit, then runs
the same expansion, source slicing, and formatting pipeline. Provider relevance
is derived from rank as `1 / (rank + 1)`.

The provider owns external indexing, freshness, cancellation, and ID translation.
Errors propagate to the caller. Empty queries and zero seed limits do not call
the provider. No external provider is enabled by default.

The interface follows the adapter contract proposed in
[PR #844](https://github.com/KnowifyLab/Understand-Anything/pull/844) for
[issue #298](https://github.com/KnowifyLab/Understand-Anything/issues/298).
