# Storage

Storage writes new files to Oracle as BLOBs and can move eligible files to an S3-compatible object store. `odbStorage` installs the S3 endpoint, usage, file, reference, and transfer tables plus the `odb_storage` PL/SQL package. Transfer work runs in Oracle through `odbScheduler`, `UTL_HTTP`, and the existing network ACL capability; no external worker or cloud principal is used.

The capability does not define ORDS routes, authenticate callers, or emit HTTP headers. An application package owns those responsibilities.

## Install

```ts
import { defineMigration, odbStorage } from '@odbvue/odb'

export const migration = defineMigration('20261002120000_storage', {
  schema: process.env.ODBVUE_ADB_SCHEMA_USERNAME ?? '',
}).install(odbStorage)
```

This installs the tables before the package. Rollback drops the package and then the tables, including all stored files and transfer history.

Binary uploads use the native ORDS BLOB body binding; they do not require `odbLob`.

## Data Model

| Column            | Type                       | Purpose                                                                |
| ----------------- | -------------------------- | ---------------------------------------------------------------------- |
| `id`              | `CHAR(32)`                 | Generated lowercase hexadecimal file ID.                               |
| `owner_id`        | `VARCHAR2(32)`             | Owner supplied by the trusted caller.                                  |
| `file_name`       | `VARCHAR2(255)`            | Trimmed filename, without directory separators or control characters.  |
| `mime_type`       | `VARCHAR2(200)`            | Validated MIME type; defaults to `application/octet-stream` when NULL. |
| `file_size`       | `NUMBER(19)`               | Byte count calculated from the BLOB with `DBMS_LOB.GETLENGTH`.         |
| `content`         | `BLOB`                     | File bytes while the Oracle backend is active.                         |
| `backend`         | `VARCHAR2(3)`              | `DB` while stored in Oracle; `S3` after upload and verification.       |
| `status`          | `VARCHAR2(10)`             | `ACTIVE`, `MIGRATING`, `ERROR`, or `DELETING`.                         |
| `s3_endpoint_id`  | `CHAR(32)`                 | Stable reference to the assigned S3 configuration.                     |
| `object_key`      | `VARCHAR2(1024)`           | Deterministic object key once a transfer starts.                       |
| `checksum_sha256` | `VARCHAR2(64)`             | SHA-256 checksum verified after upload and before remote reads.        |
| `hot_until`       | `TIMESTAMP(6)`             | Earliest time the file may be moved from Oracle.                       |
| `meta`            | `CLOB` constrained to JSON | Free-form metadata; defaults to `{}`.                                  |
| `created_at`      | `TIMESTAMP(6)`             | Database-generated creation timestamp.                                 |

The table has a primary key on `id`, an index on `(owner_id, id)`, and a check limiting file size to 10 MiB. `odb_storage_refs` protects files used by other entities; `odb_storage_transfers` records durable move and delete attempts. The list operation includes `backend` (`DB` or `S3`), does not select file content, and hides files queued for deletion. The sandbox storage page shows this location; a file remains on `DB` until its transfer has been verified.

## Usage accounting

`odb_storage_usage` stores `file_count` and `total_bytes` in one `DB` row and
one row per S3 endpoint (keyed by its endpoint ID). New endpoints start at zero.
The storage package updates totals atomically with file writes, confirmed moves,
reconciliation, and final deletions. Failed or rolled-back work does not change
totals. Migrating or uncertain files remain counted in DB until a verified move;
pending deletions remain counted at their current backend until removed.

These are managed file payload bytes, not Oracle allocated space, bucket-wide
usage, or temporary duplicate copies. Use the storage package for mutations:
direct SQL changes to files or usage bypass accounting.

Admin Storage has URL-persistent **Files** and **Endpoints** tabs. Endpoints
includes the database and zero-usage S3 locations, with file counts and byte
totals. Tables use the shared `format: { bytes: true }` display option (decimal
KB/MB/GB, up to two locale-aware fractional digits); the API retains raw bytes.

## S3-compatible configuration

The bootstrap migration disables remote storage by default and seeds these
global settings:

| Setting               | Purpose                                                                    |
| --------------------- | -------------------------------------------------------------------------- |
| `S3_ENABLED`          | `Y` enables DB-to-S3 moves; queued remote deletes still run when disabled. |
| `S3_ENDPOINT_ID`      | Default destination ID, maintained by trusted setup through `s3_default`.  |
| `S3_DEFAULT_HOT_DAYS` | Days to retain new files in Oracle before upload, default `7`.             |
| `S3_SYNC_BATCH_SIZE`  | Maximum files processed per scheduled run, default `10` (range `1`–`100`). |

Seed named S3 configurations through `ov ss` using the `s3` JSON object.
`s3_default` selects a configured name for future transfers; it may also select
a previously imported name without resupplying its credentials. For example,
add these keys to the settings file alongside the required SMTP/auth settings:

```json
{
  "s3_enabled": "Y",
  "s3_default": "eu-stockholm-1",
  "s3": {
    "eu-stockholm-1": {
      "endpoint": "https://object-storage.example.com",
      "region": "eu-stockholm-1",
      "bucket": "app-files",
      "access_key_id": "replace-with-access-key",
      "secret_access_key": "replace-with-secret-key",
      "prefix": "odbvue"
    }
  },
  "s3_default_hot_days": "7",
  "s3_sync_batch_size": "10"
}
```

```sh
ov ss .config/dev/settings.json
```

Names use 1–64 lowercase letters, digits, dots, underscores or hyphens, beginning
with a letter or digit. Configuration fields are case-insensitive. `endpoint`
is a base HTTP(S) URL without a path or trailing slash, `region` is the SigV4
region, and `bucket` is a lowercase bucket name. `prefix` defaults to `odbvue`;
an empty string means no prefix. The old flat location/credential keys are no
longer accepted. Redeploy the modified bootstrap before importing this format.

Each name maps to one location in `odb_storage_s3_endpoints`. Reimporting
the same name and location rotates credentials without changing its ID. The
`configure_s3` procedure rejects changes to endpoint, region, bucket or prefix
under that name: create a new name and select it through `s3_default`. Do not
modify endpoint rows directly; direct SQL bypasses this protection and can
redirect existing files and transfers. Omitting names from an import never
deletes them. Foreign keys prevent deleting endpoint records referenced by files
or transfer history; do not remove old credentials or ACLs while they are needed.
Global enable/policy settings remain editable through the Settings page.

Both credential columns hold authenticated ciphertext, never plaintext. Storage
reuses the Settings master-key loader and encryption implementation with a
separate cryptographic context, binding each value to its endpoint ID and
credential field. Configure the [Settings master key](./settings) before seeding
credentials. JSON credential inputs are passed as binds, not embedded in SQL;
keep settings files containing secrets out of source control.

Supported endpoints include OCI Object Storage's S3 Compatibility API, AWS S3,
and MinIO. Use a static access key and secret; S3 requests do not use instance or
resource principals. For every imported endpoint, `ov ss` grants the schema's
HTTP ACL to its exact hostname and port in the same transaction as configuration,
default selection, and settings writes. HTTPS defaults to port 443 and HTTP to
port 80; an explicit port is used as-is. Old ACLs are retained. The bootstrap
grants `UTL_HTTP` access, but outbound network and TLS access are still required.

Each `write` keeps the BLOB in Oracle and schedules it for transfer after
`hot_until`. The enabled `ODB_STORAGE_SYNC` job runs every 10 minutes. Before
network I/O, it durably assigns the default endpoint ID and complete object key
to due, unassigned transfers. Retries reuse that assignment even after a default
change or interrupted upload; transfers not yet assigned use the new default.
The job uploads to a deterministic key, downloads the object back, and checks its length and
SHA-256 before switching the file to the S3 backend and clearing the Oracle
BLOB. Definite failed attempts and their error text remain in `odb_storage_transfers` and retry
with exponential backoff from five minutes to 24 hours, up to 10 attempts. An owner can manually retry a failed
transfer with `odbStorage.retry(ownerId, transferId)`. `read` transparently
fetches S3 objects from the file's saved endpoint and verifies their size and
checksum, regardless of whether new moves are enabled. S3 deletion is also
queued: the file is hidden immediately, then the job deletes the remote object
and its metadata. Deletion is blocked while a file has references. Delete
transfers copy the saved endpoint and key from the file, which retains that location
until remote deletion succeeds. Deleting a file with a processing or uncertain move waits for
that move to finish before queuing cleanup. Invalid default configuration
records a failed assignment without preventing already assigned transfers from
using their own endpoints.

The worker orders eligible transfers by creation time before applying the batch
limit. It atomically marks each transfer as processing and commits that claim
before remote requests, without holding transfer or file locks during network
I/O. Each transfer's final state is committed independently and fenced by a
unique claim token. Expired DELETE claims are recovered after six hours; a late
worker cannot finalize a reclaimed claim.

An interrupted MOVE, or a PUT with an unknown outcome, becomes `UNCERTAIN`.
A complete S3 HTTP 403 response reporting `SignatureDoesNotMatch` or
`InvalidAccessKeyId` is treated as a definitive rejection and follows normal
retry policy. Other PUT failures are conservatively considered uncertain.
A lease expiry, a stopped database session, a GET, and HTTP 404 do
not prove that an S3 server has stopped processing a PUT. An uncertain MOVE
blocks remote deletion and ordinary retry, even after its lease expires.

Only a trusted database operator can authorize reconciliation. Inspect the
transfer's `writer_token`, `writer_session_id` (Oracle audit session ID),
`writer_instance`, `writer_started_at`, endpoint and object key. Establish
independently that the original database worker cannot resume **and** the S3
provider has definitively finished the corresponding PUT. Session IDs alone do
not establish remote quiescence. If either condition cannot be established,
leave the transfer quarantined; there is no generally safe timeout or GET-based
proof. After confirming both, the operator connects directly as the storage
schema owner and records the attestation with the observed writer token and a
nonempty explanation (at most 2,000 characters):

```sql
BEGIN
  odb_storage.confirm_writer_quiesced(:transfer_id, :observed_writer_token, :reason);
END;
```

The operation rejects proxy and HTTP sessions and direct sessions not logged in
as the schema owner. Oracle grants package execution rather than individual
procedures, so do not expose this operation through an application endpoint or
share schema-owner credentials with untrusted users. It locks the transfer,
rejects stale tokens and active reconciliation, and records the operator, token,
reason, and timestamp. An audit event retains the attestation after active
confirmation is cleared. The audit log is autonomous: if the confirmation later
rolls back, the event still records that an attestation was made, not that it
was committed. Audit failure prevents confirmation.

An owner can then call `odbStorage.reconcile(ownerId, transferId)`.
Reconciliation uses the saved endpoint and key and checks object size and
SHA-256. A matching object finalizes migration or queues deletion. A definite
HTTP 404 queues deletion for a deleting file or marks a live file `FAILED` for
retry. Other failures preserve the Oracle BLOB and confirmation and surface the
error. Stale reconciliation recovery also preserves confirmation for the same
writer. A new MOVE attempt clears it; successful reconciliation clears the
active confirmation but not its audit history.

`sync`, `reconcile`, and `confirm_writer_quiesced` run as autonomous
transactions so their commits do not commit a caller's unrelated work. With
`S3_ENABLED = 'N'`, new moves pause while queued deletes continue; reads remain
available for existing S3-backed files.

### Live S3 lifecycle regression

The opt-in Oracle test can exercise a configured OCI S3-compatible endpoint or
MinIO with `ODB_TEST_CONNECT_STRING`, `ODB_TEST_USER`, `ODB_TEST_PASSWORD`,
`ODB_TEST_STORAGE_APP=1`, `ODB_TEST_STORAGE_LIVE=1`, and
`ODB_TEST_STORAGE_ENDPOINT_NAME` set. Configure an enabled named endpoint and
Oracle network/TLS access first. Run it separately against each provider.
Use only a dedicated test schema and bucket: `sync` processes the shared queue,
and failures may leave test files, transfers, or remote objects for inspection.
For a real cross-schema authorization check, also set
`ODB_TEST_UNPRIVILEGED_USER` and `ODB_TEST_UNPRIVILEGED_PASSWORD` for a test
user granted `EXECUTE` on the storage package.

## Capability API

The TypeScript helpers return typed PL/SQL calls for `body.call(...)`. Bare strings represent PL/SQL expressions; use `odbLiteral(...)` for literal values. Reuse `odbStorage.types` for procedure parameters and local variables.

| Helper                   | Parameters                                                                                 | Behavior                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `list`                   | `ownerId`, `after`, `limit`, `items` OUT                                                   | Lists one owner's file metadata, ordered by ID after `after`.                                                 |
| `write`                  | `ownerId`, `fileName`, `mimeType`, `content`, `meta`, `id` OUT                             | Creates a new file and returns its ID. Use `NULL` for default metadata. It does not replace an existing file. |
| `read`                   | `ownerId`, `id`, `fileName` OUT, `mimeType` OUT, `fileSize` OUT, `content` OUT, `meta` OUT | Reads a file's BLOB and metadata.                                                                             |
| `remove`                 | `ownerId`, `id`                                                                            | Deletes a file belonging to that owner.                                                                       |
| `retry`                  | `ownerId`, `transferId`                                                                    | Resets one failed transfer for its owning user.                                                               |
| `reconcile`              | `ownerId`, `transferId`                                                                    | Resolves an uncertain MOVE after a trusted operator has recorded writer quiescence.                           |
| `confirmWriterQuiesced`  | `transferId`, `writerToken`, `reason`                                                      | Trusted schema-owner attestation for a specific uncertain MOVE writer; not an owner API.                      |
| `sync`                   | None                                                                                       | Processes a bounded batch of due moves and deletes; normally called by the seeded Scheduler job.              |
| `configureS3`            | `name`, `endpoint`, `region`, `bucket`, `accessKey`, `secretKey`, `prefix`                 | Trusted provisioning: creates a named endpoint or rotates encrypted credentials for an unchanged location.    |
| `useS3`                  | `name`                                                                                     | Trusted provisioning: selects an existing named endpoint as the default.                                      |
| `ref.add` / `ref.remove` | `ownerId`, `id`, entity type/ID, relationship                                              | Adds or removes an owner-scoped file reference. Referenced files cannot be deleted.                           |
| `ref.list`               | `ownerId`, `id`, `after`, `limit`, `items` OUT                                             | Cursor-paged references for one file.                                                                         |

## Administration

The admin application exposes read-only storage views to callers with the
`admin` role:

- `GET /admin/storage` lists file metadata across owners. Search matches
  filenames and owner IDs; an optional `ownerId` query narrows the results.
  Results use server-side cursor paging.
- `GET /admin/users/:id/storage` lists only the selected user's files, also
  with server-side cursor paging. Unknown user IDs return `404`.
- `GET /admin/storage/:id` returns file metadata, JSON metadata, references,
  and transfer history.

These routes never return file bytes, S3 object keys or credentials, or
transfer-worker fencing tokens. They do not download or delete files. The
administration pages provide the same metadata-only views globally and on each
user's Storage tab.

```ts
body.call(odbStorage.write(ownerId, fileName, mimeType, content, 'NULL', id))
body.call(odbStorage.write(ownerId, fileName, mimeType, content, meta, id))
body.call(odbStorage.read(ownerId, id, fileName, mimeType, fileSize, content, meta))
body.call(odbStorage.list(ownerId, after, limit, items))
body.call(odbStorage.remove(ownerId, id))
body.call(odbStorage.retry(ownerId, transferId))
body.call(odbStorage.ref.add(ownerId, id, entityType, entityId, relationship))
```

The TypeScript helper and PL/SQL procedure use the same order, with the OUT parameter last:

```sql
odb_storage.write(p_owner_id, p_file_name, p_mime_type, p_content, p_meta, p_id);
```

`meta` is validated as JSON but otherwise stored without interpretation. The capability does not infer a file extension or inspect bytes to verify the declared MIME type.

### Ownership

Every list, read, and delete is filtered by `owner_id`. Reading or deleting a missing file, including a file owned by somebody else, raises `STORAGE_FILE_NOT_FOUND`.

The capability trusts the supplied owner ID. This filter is not authentication: application services must obtain ownership from a trusted identity rather than accepting an arbitrary owner ID from the client.

The sandbox uses `auth: 'authenticated'` and `context: { userId: procedure.parameters.ownerId }`. The generated handler authenticates the bearer token and supplies the user ID without exposing `ownerId` as an HTTP input. Transactions remain the caller's responsibility.

### Pagination

```ts
body.call(odbStorage.list(ownerId, after, limit, items))
```

- `after = NULL` starts from the first page.
- `after` otherwise contains the decoded JSON ordering tuple.
- Public limits default to 25 and range from 1 through 100, with service overrides.
- Rows are ordered by file ID, not creation time.
- Request the displayed page size. The typed query fetches lookahead and
  automatically lets the framework trim it and return an opaque `nextCursor`.

The result set contains `id`, `file_name`, `mime_type`, `file_size`, `meta`, and
`created_at`. The typed ORDS handler emits camelCase JSON fields directly.

## Sandbox HTTP Contract

The sandbox migration exposes the following authenticated routes:

| Method   | Route                                  | Result                                                                                      |
| -------- | -------------------------------------- | ------------------------------------------------------------------------------------------- |
| `POST`   | `/sandbox/storage`                     | Upload a file; returns JSON `{ "id": "..." }`.                                              |
| `GET`    | `/sandbox/storage?limit=50&cursor=...` | List files as `{ "items": [...], "nextCursor"?: "..." }`. Omit `cursor` for the first page. |
| `GET`    | `/sandbox/storage/:id`                 | Download a binary attachment, not a JSON/Base64 response.                                   |
| `DELETE` | `/sandbox/storage/:id`                 | Delete a file belonging to the current user.                                                |

All routes require `Authorization: Bearer <accessToken>`. The web development proxy prefixes them with `/api`.

### Upload

Send the file bytes as the request body with `Content-Type: application/octet-stream`. Supply `fileName`, `mimeType`, and optional JSON-serialized `meta` as URL-encoded query parameters:

```http
POST /sandbox/storage?fileName=hello.txt&mimeType=text%2Fplain&meta=%7B%7D
Authorization: Bearer <accessToken>
Content-Type: application/octet-stream

hello
```

Bind a single BLOB parameter with `defineService(..., { body: { content: upload.parameters.content }, ... })`. The ORDS handler reads `:body` once into a BLOB and passes it directly to the procedure. Binary bodies are supported for POST and PUT and cannot be mixed with JSON body fields. Metadata can use the existing `query` or `headers` bindings.

The application calls `odbStorage.write(ownerId, fileName, mimeType, content, meta, id)`. Storage computes and validates the byte count directly from the BLOB. The transport normalizes a NULL ORDS body locator to an empty temporary BLOB for zero-byte uploads. Files remain limited to `odbStorage.maxFileBytes`, currently 10,485,760 bytes (10 MiB).

The shared web client sends raw bytes, URL-encodes query values, and retains bearer-token attachment and refresh behavior:

```ts
const response = await http.upload('/sandbox/storage', file, { meta: { label: 'Example' } })
if (response.error) throw response.error
```

Keep query metadata small and non-sensitive: URLs may be logged and are subject to proxy/ORDS URL limits. Configure request-body limits for the actual binary size, without Base64 overhead. This replaces the previous JSON/Base64 upload contract; redeploy the sandbox migration and web client together. `odbStorage.write` also now takes `meta` before `id` in every call.

### Download

Downloads read the BLOB with `odbStorage.read`, then stream it with `odbHttp.download`:

```ts
import { defineService, odbHttp, odbPackage, odbStorage } from '@odbvue/odb'

const api = odbPackage('pck_files', (pkg) => {
  const download = pkg.proc(
    'download',
    { in: { ownerId: odbStorage.types.ownerId, id: odbStorage.types.id } },
    ({ params: { ownerId, id }, body }) => {
      const { fileName, mimeType, fileSize, content, meta } = body.variables({
        fileName: odbStorage.types.fileName,
        mimeType: odbStorage.types.mimeType,
        fileSize: odbStorage.types.fileSize,
        content: odbStorage.types.content,
        meta: odbStorage.types.meta,
      })
      body.call(odbStorage.read(ownerId, id, fileName, mimeType, fileSize, content, meta))
      body.call(odbHttp.download(content, fileName, mimeType))
    },
  )

  defineService(download, {
    auth: 'authenticated',
    method: 'GET',
    path: '/:id',
    responseMediaType: 'application/octet-stream',
    context: { userId: download.parameters.ownerId },
    uri: { id: download.parameters.id },
  })
  return {}
})
```

`responseMediaType` declares a binary response in OpenAPI; it does not emit the response itself. `odbHttp.download` emits the stored MIME type (or `application/octet-stream`), the actual BLOB length, attachment headers with a safe fallback filename and UTF-8 filename, `Cache-Control: private, no-store`, and `X-Content-Type-Options: nosniff`. It closes the HTTP headers and calls `WPG_DOCLOAD.DOWNLOAD_FILE`.

Use the shared HTTP client to save a binary response while retaining bearer-token attachment and refresh behavior:

```ts
await http.download(`/sandbox/storage/${encodeURIComponent(id)}`, fileName, {
  expectedSize: fileSize,
})
```

`http.download` throws on request errors or an optional `expectedSize` mismatch, creates an object URL, saves using the supplied filename, removes the temporary anchor, and revokes the URL after triggering the download. Download bytes are not converted to Base64. `http.upload`, like other HTTP request methods, returns a response envelope rather than throwing on HTTP errors.

## Errors

The capability raises transport-independent ODB errors. The sandbox's ORDS handler maps validation errors to HTTP 422 and `NOT_FOUND` to HTTP 404; unauthenticated requests receive HTTP 401.

| Code                              | Meaning                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `STORAGE_OWNER_REQUIRED`          | An owner ID is required for write and list.                                                        |
| `STORAGE_FILENAME_INVALID`        | Filename is blank, exceeds 255 characters, or contains directory separators or control characters. |
| `STORAGE_MIME_TYPE_INVALID`       | MIME type is malformed or exceeds 200 characters.                                                  |
| `STORAGE_META_INVALID`            | Metadata is not valid JSON.                                                                        |
| `STORAGE_CONTENT_REQUIRED`        | A BLOB is required for internal Storage calls.                                                     |
| `STORAGE_FILE_TOO_LARGE`          | File exceeds the supported size.                                                                   |
| `STORAGE_LIMIT_INVALID`           | Explicit list limit is outside 1 through 101.                                                      |
| `STORAGE_FILE_NOT_FOUND`          | File does not exist for the supplied owner.                                                        |
| `STORAGE_FILE_REFERENCED`         | At least one entity reference prevents deletion.                                                   |
| `STORAGE_FILE_DELETE_PENDING`     | The file is already queued for remote deletion.                                                    |
| `STORAGE_TRANSFER_NOT_FOUND`      | The transfer is unavailable for the operation or is not owned by the supplied owner.               |
| `STORAGE_TRANSFER_NOT_RETRYABLE`  | The transfer changed state before the retry was applied.                                           |
| `STORAGE_WRITER_NOT_QUIESCED`     | A trusted operator has not confirmed that the uncertain writer has stopped.                        |
| `STORAGE_TRANSFER_CLAIM_LOST`     | The worker no longer owns its transfer claim.                                                      |
| `STORAGE_MOVE_UNRESOLVED`         | Remote deletion is blocked by an unresolved MOVE.                                                  |
| `STORAGE_S3_CONFIG_INVALID`       | S3-compatible settings are missing or malformed.                                                   |
| `STORAGE_OBJECT_REQUEST_FAILED`   | The endpoint returned an unexpected HTTP status.                                                   |
| `STORAGE_OBJECT_NOT_FOUND`        | The S3 GET returned HTTP 404.                                                                      |
| `STORAGE_OBJECT_INTEGRITY_FAILED` | Remote content does not match the stored size or checksum.                                         |

## Limits And Scope

This implementation provides DB-to-S3 transfer, verified remote reads, and
queued deletion and owner-scoped manual retry. It does not provide a transfer-history UI,
file replacement, versioning, previews, public/shareable download URLs,
per-user quotas, resumable uploads, malware scanning, or content-based MIME
detection. Inspect `odb_storage_transfers` for operational transfer history.
Applications must add their own policies where needed.

The working test page is `/sandbox/capabilities/storage`. It supports file selection, upload, paginated listing, binary download, and confirmed deletion. Its navigation follows the sandbox's developer-role page policy; the underlying storage endpoints require authentication and restrict files to their owner.

See [LOB helpers](./lob) for Base64 conversions and [Authentication](./auth) for identity and service authorization.
