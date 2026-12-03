# Storage

Storage writes new files to Oracle as BLOBs and can move eligible files to an S3-compatible object store. `odbStorage` installs the file, reference, and transfer tables plus the `odb_storage` PL/SQL package. Transfer work runs in Oracle through `odbScheduler`, `UTL_HTTP`, and the existing network ACL capability; no external worker or cloud principal is used.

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
| `object_key`      | `VARCHAR2(1024)`           | Deterministic object key once a transfer starts.                       |
| `checksum_sha256` | `VARCHAR2(64)`             | SHA-256 checksum verified after upload and before remote reads.        |
| `hot_until`       | `TIMESTAMP(6)`             | Earliest time the file may be moved from Oracle.                       |
| `meta`            | `CLOB` constrained to JSON | Free-form metadata; defaults to `{}`.                                  |
| `created_at`      | `TIMESTAMP(6)`             | Database-generated creation timestamp.                                 |

The table has a primary key on `id`, an index on `(owner_id, id)`, and a check limiting file size to 10 MiB. `odb_storage_refs` protects files used by other entities; `odb_storage_transfers` records durable move and delete attempts. The list operation includes `backend` (`DB` or `S3`), does not select file content, and hides files queued for deletion. The sandbox storage page shows this location; a file remains on `DB` until its transfer has been verified.

## S3-compatible configuration

The bootstrap migration seeds these settings with blank credentials and disables
remote storage by default:

These names replace the previous `STORAGE_*` storage settings. Existing deployments
must provision the new settings before deploying the updated storage package;
editing bootstrap does not reapply a migration. Reconfigure all values with
`ov ss` or redeploy the bootstrap, and remove old settings separately if desired.

| Setting                                     | Purpose                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| `S3_ENABLED`                                | `Y` enables scheduled transfers and remote reads/deletes.                  |
| `S3_ENDPOINT`                               | Base `http` or `https` URL with no path or trailing slash.                 |
| `S3_REGION`                                 | Signature V4 region.                                                       |
| `S3_BUCKET`                                 | Lowercase bucket name.                                                     |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | Static S3-compatible credentials; both are marked secret.                  |
| `S3_PREFIX`                                 | Optional object-key prefix, default `odbvue`.                              |
| `S3_DEFAULT_HOT_DAYS`                       | Days to retain new files in Oracle before upload, default `7`.             |
| `S3_SYNC_BATCH_SIZE`                        | Maximum files processed per scheduled run, default `10` (range `1`–`100`). |

Configure these values through `ov ss` using a JSON settings file or through
the administrator Settings page. For example:

```json
{
  "s3_enabled": "Y",
  "s3_endpoint": "https://object-storage.example.com",
  "s3_region": "eu-stockholm-1",
  "s3_bucket": "app-files",
  "s3_access_key_id": "replace-with-access-key",
  "s3_secret_access_key": "replace-with-secret-key",
  "s3_prefix": "odbvue",
  "s3_default_hot_days": "7",
  "s3_sync_batch_size": "10"
}
```

```sh
ov ss .config/dev/settings.json
```

Supported endpoints include OCI Object Storage's S3 Compatibility API, AWS S3,
and MinIO. Use a static access key and secret; the implementation does not use
instance or resource principals. When `S3_ENDPOINT` is present, `ov ss`
grants the schema's HTTP ACL to the endpoint's exact hostname and port in the
same transaction as the settings writes. HTTPS defaults to port 443 and HTTP to
port 80; an explicit endpoint port is used as-is. The bootstrap already grants
`UTL_HTTP` access, but the schema still needs outbound network and TLS access.
Editing settings through the admin page does not change ACLs; use `ov ss` when
changing the endpoint, or manage the grant separately with `odbAcl`.

Each `write` keeps the BLOB in Oracle and schedules it for transfer after
`hot_until`. The enabled `ODB_STORAGE_SYNC` job runs every 10 minutes, uploads
to a deterministic key, downloads the object back, and checks its length and
SHA-256 before switching the file to the S3 backend and clearing the Oracle
BLOB. Failed attempts and their error text remain in `odb_storage_transfers`
and retry after five minutes. `read` transparently fetches S3 objects and
verifies their size and checksum. S3 deletion is also queued: the file is hidden
immediately, then the job deletes the remote object and its metadata. Deletion
is blocked while a file has references.

The worker processes at most the configured batch size and uses
`FOR UPDATE SKIP LOCKED` so scheduled invocations do not claim the same work.
`sync` runs as an autonomous transaction so its commits do not commit a caller's
unrelated work.
With `S3_ENABLED = 'N'`, the job does no work and remote reads/deletes
are disabled.

## Capability API

The TypeScript helpers return typed PL/SQL calls for `body.call(...)`. Bare strings represent PL/SQL expressions; use `odbLiteral(...)` for literal values. Reuse `odbStorage.types` for procedure parameters and local variables.

| Helper                   | Parameters                                                                                 | Behavior                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `list`                   | `ownerId`, `after`, `limit`, `items` OUT                                                   | Lists one owner's file metadata, ordered by ID after `after`.                                                 |
| `write`                  | `ownerId`, `fileName`, `mimeType`, `content`, `meta`, `id` OUT                             | Creates a new file and returns its ID. Use `NULL` for default metadata. It does not replace an existing file. |
| `read`                   | `ownerId`, `id`, `fileName` OUT, `mimeType` OUT, `fileSize` OUT, `content` OUT, `meta` OUT | Reads a file's BLOB and metadata.                                                                             |
| `remove`                 | `ownerId`, `id`                                                                            | Deletes a file belonging to that owner.                                                                       |
| `sync`                   | None                                                                                       | Processes a bounded batch of due moves and deletes; normally called by the seeded Scheduler job.              |
| `ref.add` / `ref.remove` | `ownerId`, `id`, entity type/ID, relationship                                              | Adds or removes an owner-scoped file reference. Referenced files cannot be deleted.                           |
| `ref.list`               | `ownerId`, `id`, `after`, `limit`, `items` OUT                                             | Cursor-paged references for one file.                                                                         |

```ts
body.call(odbStorage.write(ownerId, fileName, mimeType, content, 'NULL', id))
body.call(odbStorage.write(ownerId, fileName, mimeType, content, meta, id))
body.call(odbStorage.read(ownerId, id, fileName, mimeType, fileSize, content, meta))
body.call(odbStorage.list(ownerId, after, limit, items))
body.call(odbStorage.remove(ownerId, id))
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
| `STORAGE_S3_CONFIG_INVALID`       | S3-compatible settings are missing or malformed.                                                   |
| `STORAGE_OBJECT_REQUEST_FAILED`   | The endpoint returned an unexpected HTTP status.                                                   |
| `STORAGE_OBJECT_INTEGRITY_FAILED` | Remote content does not match the stored size or checksum.                                         |

## Limits And Scope

This implementation provides DB-to-S3 transfer, verified remote reads, and
queued deletion. It does not provide a transfer-history UI, manual retry API,
file replacement, versioning, previews, public/shareable download URLs,
per-user quotas, resumable uploads, malware scanning, or content-based MIME
detection. Inspect `odb_storage_transfers` for operational transfer history.
Applications must add their own policies where needed.

The working test page is `/sandbox/capabilities/storage`. It supports file selection, upload, paginated listing, binary download, and confirmed deletion. Its navigation follows the sandbox's developer-role page policy; the underlying storage endpoints require authentication and restrict files to their owner.

See [LOB helpers](./lob) for Base64 conversions and [Authentication](./auth) for identity and service authorization.
