# Choosing a memory design for Wingman

Wingman already has a local store of up to 500 editable memories, a learning review after qualifying tasks, an index in the cached prompt and explicit correction and undo. The most useful improvement was finding evidence in those files when a question spans notes or dates. A solution also needs to work on a managed Windows machine with the approved runtime, keep the same files readable across releases and avoid a second copy of forgotten facts.

| Design reviewed | What fits Wingman | Tradeoff |
| --- | --- | --- |
| [Hindsight hybrid retrieval](https://hindsight.ai/oss/blog/2026/03/27/parallel-hybrid-search) | Word matches, links and time can contribute different evidence to one answer. The existing learning loop can keep handling reflection. | Its full pipeline also includes semantic vectors, rank fusion and a neural reranker. Wingman implements a smaller deterministic subset. |
| [Mem0 Open Source](https://docs.mem0.ai/open-source/overview) | Can run as a library with configurable storage and models. | Its extraction and embedding stack would overlap Wingman's learner and introduce another representation to keep in sync. |
| [Letta memory blocks](https://docs.letta.com/v1-sdk/memory/memory-blocks) and [archive](https://docs.letta.com/v1-sdk/memory/archival-memory) | Separate always-visible context from searchable detail. | Wingman already separates its summary index from on-demand reads. More always-visible detail would increase every request. |
| [Zep temporal facts](https://help.getzep.com/facts) | Distinguishes a fact's validity period from its source. | Automatically invalidating inferred contradictions risks hiding user corrections. Wingman already has explicit replacement chains. |

## Decision

Adapt Hindsight's retrieval strategy in Wingman. This is a comparison of architectures, not a benchmark of hosted services. No provider SDK, account, service or model download is required.

- **Retain.** Keep the Markdown store, user controls and approval rules. Background learning checks for exact repeats within a scope before saving or suggesting. Explicit saves and corrections remain available.
- **Recall.** Rank by how many distinct query words a memory covers. Two candidates can share evidence across one link if each adds a different word and the identifier or capitalized word pair appears in at most four records in that scope. Prefer a direct match for the same coverage. Use requested time order, word rarity, title matches, declared source and date to break ties. Derive the links from current records at query time. A replacement, edit or deletion requires no separate graph update.
- **Reflect.** When more than 120 summaries compete for the background review, show relevant ones first within the existing limit. The chat gets at most three excerpts within the existing 1,500-character allowance plus a heading. Connected records remain separate so the model can check them.

The approach can miss paraphrases, ambiguous names and relationships that need more than one hop. It does not reconstruct a historical state from replaced records. The [recall tests](../test/memory-recall.test.js) exercise these boundaries with synthetic data. The standard quick eval measures general agent behavior separately.
