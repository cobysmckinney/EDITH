# Local memory embeddings

Wingman includes a quantized copy of MinishLab's [potion-base-8M](https://huggingface.co/minishlab/potion-base-8M/tree/bf8b056651a2c21b8d2565580b8569da283cab23), a static English embedding model distilled from [BGE-base-en-v1.5](https://huggingface.co/BAAI/bge-base-en-v1.5) and trained with Tokenlearn. The model is data. Wingman's [JavaScript encoder](../../src/memory-embedding.js) runs locally and loads no third-party code.

## Reproduce the packed file

Download [model.safetensors](https://huggingface.co/minishlab/potion-base-8M/resolve/bf8b056651a2c21b8d2565580b8569da283cab23/model.safetensors) and [vocab.txt](https://huggingface.co/minishlab/potion-base-8M/resolve/bf8b056651a2c21b8d2565580b8569da283cab23/vocab.txt) from that revision into the same directory, preserving the bytes. From the root of the checkout run

```sh
node scripts/pack-memory-model.js <directory>
```

The [packer](../../scripts/pack-memory-model.js) verifies the SHA-256 of both inputs and checks the tensor layout. It divides each of the 29,528 rows by its largest absolute value divided by 127 and rounds to signed 8-bit integers. The output holds the row scales as little-endian 32-bit floats, the 256 weights per row in token order and the original vocabulary. The SHA-256 of the 7,896,970-byte file is `b7098d8c9e75c1b72821aab01e35c1ae31a89f8842761281a0097a8b2df9c9f2`. Wingman checks this digest before using the model. Users need no separate install or download.

## Credits and licenses

- Stephan Tulkens and Thomas van Dongen (2024), [Model2Vec](https://github.com/MinishLab/model2vec), [DOI 10.5281/zenodo.17270888](https://doi.org/10.5281/zenodo.17270888). The [model card](https://huggingface.co/minishlab/potion-base-8M/blob/bf8b056651a2c21b8d2565580b8569da283cab23/README.md) lists MIT. See [LICENSE-model2vec](LICENSE-model2vec).
- [BGE and FlagEmbedding](https://github.com/FlagOpen/FlagEmbedding) under [MIT](LICENSE-bge).
- The vocabulary is derived from [Google BERT](https://github.com/google-research/bert) under [Apache 2.0](LICENSE-bert). Wingman keeps the vocabulary shipped by MinishLab and uses its own tokenizer for English letters and numbers.
