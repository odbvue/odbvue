# **Knoba — high-level feature stories**

**Knoba** is an Oracle-native knowledge base module for OdbVue. Users can upload and organize documents, search their contents through AI-powered chat, and manage local AI models and indexing jobs.

Uploads accept TXT, Markdown, CSV, PDF, DOC/DOCX, XLS/XLSX, PPT/PPTX,
HTML and RTF files. TXT, Markdown and CSV must be UTF-8. Other formats are
extracted as plain text with `DBMS_VECTOR_CHAIN.UTL_TO_TEXT`, requiring Oracle
Text (`CONTEXT`) and a direct execute grant on `DBMS_VECTOR_CHAIN`. The original
file is retained, and successfully extracted text is cached independently of
indexing for later reindexing.
Scanned documents require OCR; encrypted or unsupported documents, and documents
without extractable text, fail indexing with an error. Format support depends on
the Oracle installation and version.

Uploads and indexing use the application settings `KNOBA_MAX_FILE_SIZE_MB`
(25 MiB), `KNOBA_MAX_EXTRACTED_CHARS` (500,000), and
`KNOBA_MAX_CHUNKS_PER_DOCUMENT` (1,000). Documents exceeding a limit are
rejected or fail indexing rather than being truncated. Adjust these initial
limits based on database resource measurements. Sources lists the shared
knowledge base; ownership is retained as metadata. The shared storage
capability currently imposes a separate 10 MiB upload limit, so the effective
file limit is the lower of that limit and the Knoba setting.

Collections and search changes are included in the Knoba baseline migration
`00000000000004_knoba` and require a database redeployment; editing an applied
migration does not rerun it. **There is no in-place upgrade migration.**
Redeploying an existing database does not automatically preserve its documents,
extracted text, chunks, or embeddings. Back up existing data and plan and test
its migration separately before redeploying.

Knoba has three tabs:

**Knoba**

Module

Chat

Ask & discover

Sources

Manage content, collections and access

AI Models

Manage models and rebuild the index

## **1. Chat —&#x20;**`knowledge-chat`

| Story | Feature                                                          | Priority |
| ----- | ---------------------------------------------------------------- | -------- |
| C1    | Ask natural-language questions about indexed documents           | MVP      |
| C2    | Retrieve relevant passages using Oracle vector similarity search | MVP      |
| C3    | Show source references, with links to original documents         | MVP      |
| C4    | Generate grounded answers using a configured local LLM           | MVP\*    |
| C5    | Maintain conversation history and follow-up context              | Later    |
| C6    | Combine keyword and semantic search (hybrid retrieval)           | MVP      |
| C7    | Search images and other multimodal content                       | Later    |

_Important: local ONNX embedding and retrieval are already proven, but local LLM answer generation inside Oracle still needs validation. Until then, chat can return ranked passages with citations._

## **2. Sources —&#x20;**`knowledge-admin`

| Story | Feature                                                          | Priority |
| ----- | ---------------------------------------------------------------- | -------- |
| S1    | List documents with name, type, size, date and indexing status   | MVP      |
| S2    | Upload documents, including multiple files                       | MVP      |
| S3    | Download original documents                                      | MVP      |
| S4    | Delete documents and their associated search data                | MVP      |
| S5    | Automatically queue indexing after upload                        | MVP      |
| S6    | View extraction/indexing failures and retry individual documents | MVP      |
| S7    | Preview extracted text                                           | MVP      |
| S8    | Organize documents into collections                              | MVP      |
| S9    | Support image upload and visual semantic search                  | Later    |

I'd distinguish **file storage** from **knowledge indexing**: a document may be uploaded successfully even when its indexing is pending or has failed.

## **3. Models and Reindexing —&#x20;**`knowledge-admin`

| Story | Feature                                               | Priority |
| ----- | ----------------------------------------------------- | -------- |
| T1    | List installed and available AI models                | MVP      |
| T2    | Download and install compatible ONNX embedding models | MVP      |
| T3    | Select the active embedding model                     | MVP      |
| T4    | Configure chunk size, overlap and retrieval limits    | MVP      |
| T5    | Start a background reindexing job                     | MVP      |
| T6    | View detailed job history in administration           | MVP      |
| T7    | Configure local generation models when supported      | Later    |
| T8    | Compare embedding models and retrieval quality        | Later    |
| T9    | Configure indexing schedules and maintenance          | Later    |

**Reindexing must be asynchronous.** The UI requests a job and shows whether reindexing is scheduled or running. Changing the embedding model queues a rebuild rather than silently mixing incompatible embeddings.

## **4. Roles and access control**

Your three roles are a good starting point.

| Role                 | Access                                                            |
| -------------------- | ----------------------------------------------------------------- |
| `knowledge-chat`     | Chat tab and search collections granted to this role              |
| `knowledge-read-all` | Chat tab and search across all knowledge                          |
| `knowledge-admin`    | Chat, Sources, models and reindexing                              |
| `admin`              | All Knoba functionality                                         |

The existing `knowledge-sources` and `knowledge-settings` roles no longer grant
Knoba access on their own. Assign `knowledge-admin` to users who manage either
sources or models. Each tab appears only for authorized roles, and the backend
enforces the same boundary.

Users with only `knowledge-chat` or `knowledge-read-all` can read cited passages
but cannot preview extracted documents, download originals or manage sources.
Collection access is explicitly granted to application roles in Sources.
Users need `knowledge-chat` (or a broader Knoba role) for the Chat tab and an
active role grant for each collection they search. `knowledge-read-all`,
`knowledge-admin`, and `admin` can search all active collections. The General
collection grants read access to `knowledge-chat` for compatibility.
Collection ownership is metadata, not an implicit access grant. Only
`knowledge-admin` and `admin` can manage collections, sources, and models.
Each document has one or more collection labels. Uploads default to General,
but General can be removed after another collection is assigned. A user can
search a document when any of its active collections is readable; leaving it
in General therefore also grants access to roles that can read General.
Search returns each passage once even when several labels match and identifies
one readable collection. Deleting a non-empty collection is rejected, and
adding or removing labels does not recreate chunks or embeddings. General
cannot be deleted or deactivated.

### Retrieval and Oracle Text

`KNOBA_SEARCH_MODE` selects `SEMANTIC` (the default), `KEYWORD`, or `HYBRID`.
`KNOBA_VECTOR_CANDIDATE_LIMIT` and `KNOBA_TEXT_CANDIDATE_LIMIT` default to 100
and accept integers from 1 to 1000. `KNOBA_RRF_K` defaults to 60 and accepts
integers from 1 to 10000. Hybrid retrieval combines independent candidate ranks
using reciprocal rank fusion, not raw vector distances and text scores.
Distance thresholds apply only to vector candidates. Search returns passages,
not generated answers.

The migration creates a multilingual Oracle Text `CONTEXT` index using
`WORLD_LEXER`. `KNOBA_TEXT_SYNC_JOB` synchronizes committed changes once a
minute, so newly indexed, updated, or deleted content is not necessarily
reflected immediately in keyword search. The database installation must provide
Oracle Text and the schema must have the privileges needed to create its text
index and execute `CTXSYS.CTX_DDL` directly from its definer-rights package.
The baseline grants this privilege before installing Knoba. The migration
account must be allowed to grant it. After the grant, Oracle
revalidates an invalid Knoba package body on its next invocation. Validate the
package and job execution in the target database. Questions are
tokenized into literal terms, not interpreted as user-supplied Oracle Text
syntax; keyword queries exceeding 32 terms or 3900 bytes are rejected.

Oracle execution, search quality, access-control behavior, index maintenance
overhead, latency and storage measurements still require validation on a
representative database. Keep semantic as the default until comparative
evaluation demonstrates an improvement from hybrid search.

## **5. Reusable capabilities vs Knoba-specific functionality**

I inspected the uploaded `odbvue-main (56).zip`. The current framework already has capabilities for storage, scheduling, settings, ACL and authentication, and an admin UI with jobs and settings pages.

I'd build on those rather than introduce a large AI abstraction immediately.

| Component          | Responsibility                                        | Location            |
| ------------------ | ----------------------------------------------------- | ------------------- |
| `odbAIModels`      | ONNX model catalog, installation, metadata, inference | New DB capability   |
| Existing scheduler | Background indexing/reindexing jobs                   | Reuse               |
| Existing storage   | Original file storage and downloads                   | Reuse               |
| Existing ACL/auth  | Role enforcement                                      | Reuse               |
| **Knoba**          | Documents, chunks, embeddings, retrieval, chat and UI | New business module |

The key boundary is that `odbAIModels`**&#x20;should know nothing about documents, chunks, chat or Knoba**. It should provide reusable model operations that future modules could also use.

Likewise, I would initially keep chunking, vector indexing and retrieval inside Knoba. Extract them into a reusable capability only when another module genuinely needs them.

## **6. Suggested delivery milestones**

1. **Foundation — models and indexing**

   Implement `odbAIModels`, model installation, document chunking, embeddings, indexing jobs and the three roles.

2. **Sources — document management**

   Deliver upload, list, download, delete, indexing status and automatic background indexing.

3. **Chat — semantic knowledge search**

   Deliver conversational UI, question embedding, ranked retrieval and clickable citations. Add grounded LLM answers once generation is validated.

4. **AI Models — operational management**

   Deliver model selection, reindexing, progress monitoring, configuration and failure handling.

5. **Enhancements**

   Conversation history, hybrid search, image indexing, multimodal search and retrieval evaluation.

### **Three architectural decisions I'd make now**

1. **Models are managed globally, indexes belong to Knoba.** A model can be reused by multiple applications, while Knoba owns its own knowledge data.
2. **Indexing is always job-based**, including initial uploads. Small documents shouldn't get a special synchronous path.
3. **Chat and retrieval are separate operations.** This allows Knoba to provide useful semantic search even without a local generative model.

**Overall recommendation:** Make Knoba the first substantial business module demonstrating how OdbVue's existing capabilities work together, while introducing only one new generic capability initially: `odbAIModels`.

That gives us a practical feature scope without prematurely turning the framework into a generalized AI platform.

## Implementation plan

### 1. Database foundation

- Add one new migration for the Knoba business tables:
  - `knb_documents` for shared source metadata, ownership and storage references.
  - `knb_chunks` for extracted text, chunk metadata and embeddings.
  - `knb_index_jobs` for queued, running, completed and failed indexing work.
  - `knb_settings` for active model and retrieval configuration.
- Introduce `odbAIModels` as a generic database capability for the model catalog and local ONNX model operations. It must not import or reference Knoba tables.
- Seed the three application roles: `knowledge-chat`, `knowledge-sources`, and `knowledge-settings`.
- Seed Knoba chunk/retrieval defaults and add one scheduler entry for async document/reindex work.

### 2. API contracts

- Sources APIs: server-side paged list, upload metadata, storage download, delete, retry and preview text.
- Chat API: embed a question, run Oracle cosine retrieval, return ranked passages and document citations.
- Settings APIs: list models, register/install model metadata, select active embedding model, update configuration, start reindexing and read job history.
- Enforce role arrays in every endpoint and keep cited passage reads separate from original-file download authorization.

### 3. Web module

- Add `/knoba` with three role-aware tabs: Chat, Sources and AI Models.
- Use route metadata and shared navigation rules so tabs render only for their corresponding roles.
- Use server-side cursor tables for Sources and job history.
- Keep chat passage-first until local LLM generation is operational.
- Add English, German and French module translations.

### 4. Sandbox and verification

- Register Knoba as a capability in the Sandbox catalog.
- Add an admin-only Sandbox Knoba diagnostic page for model availability, retrieval smoke checks and job status.
- Deploy migrations, regenerate the web OpenAPI contract and generated types.
- Run focused database migrations/types/tests and web type/check/build validation.

## Tech

### Grants needed

GRANT EXECUTE ON DBMS_CLOUD TO ODBVUE;
GRANT CREATE MINING MODEL TO ODBVUE;
GRANT CREATE TABLE TO ODBVUE;

### PoC

oracle_26ai_vector_rag_smoketest_web.sql

### Other

Create a new migration for knob.

But u can modify existing migrations to install new capability.

Also at the end some Sandbox capability page would be nice.

## Current operation and limitations

- Bootstrap grants execute on `APEX_ZIP` and `SYS.DBMS_LOCK` for model
  installation, in addition to the direct `DBMS_CLOUD`, `DBMS_VECTOR` and
  `DBMS_VECTOR_CHAIN` grants and `CREATE MINING MODEL` and `CREATE TABLE`.
  The migration account must be able to grant these privileges. The database
  must provide the `APEX_ZIP.GET_DIR_ENTRIES` API and the
  `DBMS_VECTOR.LOAD_ONNX_MODEL` BLOB overload.
- The AI Models tab lists the catalog imported from the optional
  `knoba_model_catalog` object in a private `ov ss` settings file. Each
  lowercase hyphenated ID maps to an object with `model_name`, `label`,
  `languages`, `dimensions`, `size_mb`, `license`, `entry_name` and `url`;
  `passage_prefix`, `query_prefix`, `max_input_bytes`, and `distance_metric`
  (`COSINE`, `EUCLIDEAN`, or `DOT`; default `COSINE`) are optional. Supply the published ZIP
  URLs from [Oracle's model catalog](https://docs.oracle.com/en/database/oracle/oracle-database/26/vecse/import-pretrained-models-onnx-format-vector-generation-database.html)
  along with their model metadata and exact archive entry names. Setup creates
  or updates entries and secret URL settings and grants exact-host HTTPS ACLs.
  Omitted entries are unchanged. An existing ID's model name, dimensions and
  prefixes are immutable to avoid invalidating existing embeddings; use a new
  ID and model name for a different configuration. The catalog is empty until
  settings are imported.
  For vocabulary-aware chunking, supply all of `vocabulary_url`,
  `vocabulary_sha256` (the file's SHA-256 digest), `vocabulary_format` (`xlm`
  or `bert`), `vocabulary_cased` (boolean), and `max_input_tokens` (42–1,000).
  `xlm` reads a Unigram `tokenizer.json`; `bert` reads a one-token-per-line
  vocabulary file. Use files matching the installed ONNX artifact: upstream
  tokenizer files are not proof that an Oracle-augmented artifact is identical.
  `ov ss` stores the source and grants the configured host HTTPS access; model
  installation downloads and verifies the file before creating the vocabulary.
  Downloads are limited to 32 MiB and 500,000 tokens. Identical file digests,
  formats and casing reuse a vocabulary, including on retry. Only Hugging Face
  redirects to its approved CDN are followed; mirror URLs must serve files
  directly. Vocabulary creation may persist if a later installation step fails.
  Existing installed models keep their current vocabulary when settings change.
  The installer uses the configured
  URL without a database credential, so the database must have network access
  and the URL must itself permit access. Pre-authenticated URLs are secrets;
  never put them in migration source, logs, or issue reports. Configure the
  settings Vault master key in production; the local fallback is for development
  only. Model licenses and sizes describe the upstream models; artifact
  checksums have not been independently verified.
- Custom model URLs are not offered in the Knoba dialog; configure models in
  `ov ss`. The legacy API still accepts an Oracle-compatible HTTPS Oracle Object
  Storage `.onnx` URL. Its URL is encrypted temporarily and removed after
  success or failure; interrupted work retains it until the next recovery run.
  Model requests are queued and processed asynchronously by the
  `KNOBA_MODEL_INSTALL_JOB` scheduler job, normally within a minute. Refresh
  the installation table manually for status. A session-scoped lock prevents
  overlapping workers across commits, duplicate requests are rejected, and
  interrupted work is recovered. Catalog ZIP downloads and extracted model
  entries are limited to 1.5 GiB each. Model loading is followed by a test
  embedding, but deployment-specific installation and inference remain unverified.
  A model left in Oracle after a failed test is excluded from selection; an
  administrator must remove the failed model before retrying its installation.
  Both multilingual E5 models use metadata-defined `passage:` and `query:`
  input prefixes.
- **Install and reindex** also selects the model and queues all documents for
  reindexing after installation succeeds. The request persists across worker
  restarts and waits until existing indexing or reindexing finishes. Failed
  installations never trigger reindexing; if reindexing cannot be started for
  another reason, the model's error details offer a manual retry.
- Selecting a model queues a reindex. The scheduler starts every minute and
  processes queued jobs until the queue is empty or the `KNOBA_INDEX_BUDGET_SECONDS`
  setting is reached (default 55 seconds; integer from 1 to 86400). The budget
  is checked between batches, so extraction or one embedding batch may exceed
  it. `KNOBA_EMBEDDING_BATCH_SIZE` defaults to 16 and must be between 1 and
  1,000. Each job snapshots its model, passage prefix, chunk configuration and
  batch size. Committed chunks and embeddings are resumed on a later run.
  A REINDEX job stays running until its child
  document jobs finish;
  child failures make the batch fail, and an empty batch completes immediately.
  Existing queued document jobs join the batch instead of being duplicated.
  Only documents with queued batch jobs are marked queued.
- The active-model row is a global transaction lock acquired before choosing
  each job and released on its commit. Overlapping workers skip execution;
  reindex/model-change requests report a conflict while a document is executing,
  a partially completed document is waiting, or another batch is active. There is
  only one active reindex batch and one executing document job globally, including
  uploads. Job/document start states are published autonomously without releasing
  the worker lock. The next worker recovers interrupted running jobs and cancels
  any legacy duplicate reindex requests, retaining one batch and its child jobs.
- Chat shows a single warning when documents are not searchable. Sources shows
  document status and failure details, with manual table refresh. Sources users
  may download the original, preview extracted text, retry indexing, or delete a
  document. Deletion retains ownership metadata for auditing, removes its stored
  file and search data, and cancels pending work. Remote file deletion uses the
  storage capability's asynchronous cleanup. A storage reference protects the
  original from unrelated deletion while the source exists. If an indexing batch currently
  holds the worker lock, deletion and retry report a conflict; retry later.
  Reindexing
  identifies the active model and provides confirmed model-selection and
  background-reindex actions on the model rows.
  Status is loaded on tab entry and after relevant actions, without polling.
  Starting a chat search clears previous passages. Failed searches keep the
  question for retry and report an error without showing stale passages or a
  misleading no-results notice.
- Internal job rows retain bounded execution diagnostics (up to 4,000 bytes),
  errors, and start/completion times. Failures retain their backtrace, commit the
  failed document/job state, and let subsequent jobs run. Document contents are
  not logged.
  Migration `00000000000004_knoba` creates batch/output storage and the worker,
  and enables future Scheduler output capture for schema-owned database jobs.
  No historical output can be recovered.
- Oracle `UTL_TO_CHUNKS` uses `KNOBA_CHUNK_BY` (default `auto`),
  `KNOBA_CHUNK_SIZE` (160), `KNOBA_CHUNK_OVERLAP` (24),
  `KNOBA_CHUNK_SPLIT` (`sentence`), and `KNOBA_CHUNK_NORMALIZE` (`all`).
  `auto` uses the model's imported vocabulary when available and otherwise
  falls back to words. Sentence splitting requires words or vocabulary.
  Changes require Reindex, including changes to tokenizer metadata.
  Vocabulary chunk size must fit the model's token maximum less a 32-token
  reserve. The prefixed passage and query are also checked against that budget.
  Oracle vocabulary sizing is approximate, not an exact ONNX token count or a
  guarantee against truncation. Verify model/tokenizer compatibility and choose
  conservative limits for the deployed model.
  Oracle's chunk output limit is 4,000 bytes; passages exceeding the model's
  separate byte or approximate token budget are split further, preferring spaces
  and retaining proportional overlap. Normalization is applied to each passage.
  Oracle reports offsets and lengths in the extracted text, not the original
  file. Extraction and compatible chunks are reused; changing model or passage
  prefix regenerates embeddings. Each model needs a conservative, tokenizer-aware
  input byte limit (including prefix and allowance for model special tokens),
  either in its catalog metadata or as an entry such as `{"MY_MODEL":120}` in
  `KNOBA_MODEL_MAX_INPUT_BYTES`. The setting overrides catalog metadata and is
  also required for custom or preinstalled models without catalog metadata.
  No universal limit is assumed: indexing and search fail until one is supplied.
  The operator must verify that the byte limit respects the model's actual token
  limit; byte counts alone cannot determine token counts for arbitrary tokenizers.
  Very small budgets create many short passages, can hit the document chunk
  limit, and also limit query length.
  Custom model prefixes can be supplied in `KNOBA_MODEL_PREFIXES`, for example
  `{"MY_MODEL":{"passage":"passage: ","query":"query: "}}`; an entry overrides
  catalog prefixes. Reindex after changing passage preprocessing or input limits.
  `KNOBA_RETRIEVAL_LIMIT` defaults to 5 and
  `KNOBA_RETRIEVAL_MAX_PER_DOCUMENT` defaults to 2. Configure optional
  distance cutoffs in `KNOBA_RETRIEVAL_MAX_DISTANCE` as a JSON object
  keyed by the exact model name, for example `{"MY_MODEL":0.4}`. No cutoff is
  assumed for models missing from the object; calibrate each model and metric
  separately. `KNOBA_MODEL_DISTANCE_METRICS` can override metrics by model,
  for example `{"MY_MODEL":"DOT"}`. Models without catalog metadata or an
  override use cosine distance.
  Chat searches all ready documents for the active model; Sources lists all
  non-deleted documents. Stored originals are immutable; replacing a document
  means uploading a new source, so its extracted text cannot reuse an old cache.
- This is passage retrieval, not LLM-generated conversation. Source previews
  require source-management permission. Knoba-specific settings editing and
  aggregate progress are not yet implemented. Model installation, chunking,
  and live inference still require verification
  against the target database after deployment.

### Retrieval benchmark

`benchmarks/knoba/dataset.json` is a synthetic English/Latvian corpus with
known relevant sources and unanswerable questions. Run the benchmark against
an **empty, isolated** deployment; it uploads documents and does not delete
them. Use an account with the `knowledge-admin` or `admin` role. The URL
must be the API base ending before `knoba/`; use HTTPS except on localhost.
The v2 dataset adds exact identifiers, an error code, an abbreviation and a
certificate-recovery paraphrase. Reports from different dataset versions are
not comparable; rerun both configurations with the same dataset.

Set `KNOBA_BENCH_URL` and `KNOBA_BENCH_TOKEN` in the environment, then run
`node benchmarks/knoba/run.mjs native.json`. Configure a retrieval limit of
five and set the per-document limit to five for comparison with the previous
version. Record the model, chunking and threshold settings alongside the report.
The report includes recall@5, MRR, irrelevant-passage frequency, the fraction
of unanswerable questions returning passages, mean and p95 request latency,
upload-to-ready duration, and chunk count. The elapsed indexing time includes
upload and scheduler waiting.

For comparison, deploy the previous fixed-character version in a separate
empty environment with the same model and comparable retrieval settings, and
run the same command with `baseline.json`. Older versions do not expose chunk
counts in the jobs API; supply an independently measured count as the second
argument, or fill in the reported `generatedChunks` value afterward. Run
`node benchmarks/knoba/run.mjs --compare baseline.json native.json` to display
both reports. Treat timing differences as meaningful only on comparable
hardware and with comparable database load.
