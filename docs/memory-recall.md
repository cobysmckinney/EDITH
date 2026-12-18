# Choosing a memory design for Wingman

Wingman already has a local store of up to 500 editable memories, a learning review after qualifying tasks, an index in the cached prompt and explicit correction and undo. The most useful improvement was finding evidence in those files when a question spans notes or dates. A solution also needs to work on a managed Windows machine with the approved runtime, keep the same files readable across releases and avoid a second copy of forgotten facts.

| Design reviewed | What fits Wingman | Tradeoff |
| --- | --- | --- |
| [Hindsight hybrid retrieval](https://hindsight.ai/oss/blog/2026/03/27/parallel-hybrid-search) | Words, meaning, links and time can contribute different evidence to one answer. The existing learning loop can keep handling reflection. | Its full pipeline includes rank fusion and a neural reranker. Wingman gives priority to direct and linked evidence and uses a small local embedding model for paraphrases. |
| [Mem0 Open Source](https://docs.mem0.ai/open-source/overview) | Can run as a library with configurable storage and models. | Its extraction and embedding stack would overlap Wingman's learner and introduce another representation to keep in sync. |
| [Letta memory blocks](https://docs.letta.com/v1-sdk/memory/memory-blocks) and [archive](https://docs.letta.com/v1-sdk/memory/archival-memory) | Separate always-visible context from searchable detail. | Wingman already separates its summary index from on-demand reads. More always-visible detail would increase every request. |
| [Zep temporal facts](https://help.getzep.com/facts) | Distinguishes a fact's validity period from its source. | Automatically invalidating inferred contradictions risks hiding user corrections. Wingman already has explicit replacement chains. |

## Decision

Wingman adapts Hindsight's retrieval strategy. The comparison covers how the designs fit Wingman's constraints. We did not benchmark the hosted services. Wingman needs no provider SDK, additional service, account or separate model download.

- **Retain.** Keep the Markdown store, user controls and approval rules. Background learning checks for exact repeats within a scope before saving or suggesting. Explicit saves and corrections remain available.
- **Recall.** Rank by how many distinct query words a memory covers. Two candidates can share evidence across one link if each adds a different word and the identifier or capitalized word pair appears in at most four records in that scope. Prefer a direct match for the same coverage. Use requested time order, word rarity, title matches, declared source and date to break ties. Derive the links from current records at query time. A replacement, edit or deletion requires no separate graph update.
- **Reflect.** When more than 120 summaries compete for the background review, show relevant ones first within the existing limit. The chat gets at most three excerpts within the existing 1,500-character allowance plus a heading. Connected records remain separate so the model can check them.

## Neural semantic search

[MinishLab's potion-base-8M](https://huggingface.co/minishlab/potion-base-8M) distills a sentence transformer into static English token embeddings. This fits the approved desktop runtime. Wingman's JavaScript encoder can compare a phrase with every active note without a native inference library, remote service or persistent vector database. The [packed weights and vocabulary](../vendor/potion-base-8m/README.md) add about 7.9 MB. If the file is absent or fails its checksum, word search and links still work.

The encoder splits words into WordPiece tokens, sums their learned vectors and normalizes the result. Each note gets vectors for short passages and for its summary with the opening passage. Wingman compares the query to each by cosine similarity and remembers where the best passage starts and ends. The cache lives in the process and follows changes to the indexed text. Searches still use current scope and replacement information.

- A complete word or linked match takes priority. Questions with numbers, including dates and device IDs, and queries over 512 characters use word search alone.
- Explicit search can suggest up to three related passages starting at 0.39 cosine similarity, or 0.54 for a single term. A weak match on one word also needs evidence for the rest of the question. A matching project or app alone supplies no topic evidence.
- Automatic recall can add one semantic result when stronger evidence is absent. It requires at least 0.48 similarity, or 0.60 for a single term, and a lead of at least 0.035 over the next eligible result. The same scope, redaction and excerpt limits apply. These cutoffs are heuristics, not probabilities.

Static embeddings can miss paraphrases and confuse related topics. They cannot reliably distinguish word order or negation. A suggested memory is evidence to check. It never changes a saved fact. Links span one hop and do not reconstruct a historical state from replaced records. The [recall tests](../test/memory-recall.test.js) exercise these boundaries with synthetic data. The standard quick eval measures general agent behavior separately.

The [paraphrase check](../test/memory-semantic.test.js) compares 20 synthetic questions against the same 20 notes. Words and links alone miss the intended note in every case by design. With the bundled model, 17 intended notes appear in the first three results. Chat automatically includes 10 correct notes and stays quiet on 10 unrelated questions. The misses involve billing a customer, finding a gym and filing meeting notes. These counts describe this small fixture only.
