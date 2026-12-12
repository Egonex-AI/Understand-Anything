# Optional chat retrieval provider (proposal for #298)

Understand Anything retains its default local fuzzy graph search. An optional
adapter can supply ranked graph node IDs to the programmatic chat-context API
without introducing a dependency on another indexing project.

```ts
import {
  buildChatPromptWithProvider,
  type ChatRetrievalProvider,
} from "@understand-anything/skill";

const provider: ChatRetrievalProvider = {
  async retrieve({ query, limit, project }) {
    // Look up an existing external index for this project and commit.
    // Translate its results into IDs from the current UA knowledge graph.
    return myIndex.searchNodeIds(project.gitCommitHash, query, limit);
  },
};

const prompt = await buildChatPromptWithProvider(graph, question, provider);
```

The example's `myIndex` is an application-supplied adapter, not a dependency
or bundled implementation. Providers return IDs in relevance order. UA ignores
unknown IDs and duplicates, applies the seed limit (default 15), and uses its
own graph for one-hop expansion, metadata, edges and prompt formatting. The
seed limit does not cap the number of expanded neighbors. Adapters own index
freshness, project scoping and external-to-UA ID mapping.

Calls are explicit and opt-in; the existing synchronous APIs and CLI behavior
remain unchanged. Provider errors propagate so the caller may report them or
explicitly retry using the default local search. No external service is contacted
by UA itself. An adapter may handle cancellation and timeouts on its own.

This is a proposed minimal retrieval contract, not a CodeGraph implementation
or a claim of faster indexing. A CodeGraph-specific adapter can live separately
and be evaluated against the default retrieval path before any CLI integration.
