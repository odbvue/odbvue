# Hugging Face model discovery

Knoba discovers Oracle-prepared ONNX artifacts in public Hugging Face repositories. Add collection URLs or repository IDs to the private `ov ss` settings file:

```json
{
  "knoba_huggingface_repositories": [
    "https://huggingface.co/AnthonyHarper/oml4py-2.1-preconfigured-onnx",
    "https://huggingface.co/AnthonyHarper/oml4py-2.0-preconfigured-onnx",
    "https://huggingface.co/maxjahn/pretrained-for-oracle"
  ]
}
```

Run `ov ss <settings-file>` after deploying the database. Setup grants HTTPS access to Hugging Face and its approved CDN hosts, then synchronously fetches the catalog. This can take several minutes. The normalized IDs and the complete refreshed catalog are committed together; if discovery fails, other settings and ACLs remain saved but the previous catalog and collection list remain unchanged. Omitting the field preserves the current list and cache. Rerun `ov ss` with the field to refresh them.

The AI Models catalog searches the cached database rows; it does not contact Hugging Face while browsing. The dialog shows the last successful refresh time. The collection's `models/models.json`, when present, and Hugging Face file metadata are read during refresh. No OdbVue-specific tag or manifest is required.

Outside Knoba, install `aiHuggingFaceModels` and `aiHuggingFaceState`, seed the state row with ID `catalog`, and install `odbAIModels`. Its `refreshHuggingFace` procedure accepts the JSON array of repository IDs and does not commit: update the application configuration and refresh in the same transaction, committing only after success.

Collections may include classifiers, rerankers and image models. Discovery requires an upstream sentence-similarity task and a plain-text encoding example, and skips model cards that mention prompts, instructions or query/passage prefixes. This is a conservative filter, not a proof of model provenance or preprocessing. Models with missing or ambiguous upstream information, or requiring preprocessing, may be omitted. Review licenses and model documentation before installation.

Each install pins a collection revision and artifact path, verifies its size and any published LFS SHA-256, imports the ONNX artifact, generates embeddings and probes inputs at the configured byte limit. The actual embedding dimensions and downloaded SHA-256 are recorded. An external vocabulary is not required: the ONNX model must contain the tokenizer needed for inference. If no verified vocabulary is configured, automatic Knoba chunking uses characters and byte-bounded fragments rather than vocabulary-aware token counts.

The model's entry in `KNOBA_MODEL_MAX_INPUT_BYTES` takes precedence over its catalog limit and the `"*"` default in that setting; otherwise Hugging Face models use 512 bytes. Values must be integers from 1 to 4000, and prefix bytes count toward the limit. The cap and inference probes are operational safeguards, **not** proof that a model accepts every input without silently truncating tokens. Use a matching vocabulary and reliable token budget when available, and choose a lower limit if appropriate for the model.

The **AI Models** tab queues installation and optionally reindexing after success. Failure cleanup removes models created by the failed installation.

Database HTTPS access, network ACLs, TLS trust, and Oracle model and package privileges are required. The Hugging Face endpoint and approved CDN hosts must be reachable. Standard Hugging Face ONNX graphs are not necessarily Oracle-compatible.

Knoba is installed by the consolidated `00000000000004_knoba` migration. Redeploy the database when replacing the previous experimental migrations.

The shared AI Models builder separates Hugging Face discovery, metadata resolution, downloads, integrity checks, and model import under `packages/odb/src/capabilities/ai-models/huggingface`. These stages emit the same database package installed by the Knoba migration.
