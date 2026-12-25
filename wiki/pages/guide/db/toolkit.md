# TypeScript Toolkit

Beyond authoring SQL and PL/SQL, `@odbvue/odb` is a typed toolkit that turns a single Oracle model into queries, contracts, types, and a REST client. Highlights:

## Database authoring

Database capabilities are implemented through ODB rather than maintained as handwritten PL/SQL packages. Their runtime control flow, queries, and package calls use the TypeScript builders. A procedure returned by `pkg.proc()` exposes `invoke(...)` for unqualified calls from another member of the same package; external callers use the package's qualified member helpers.

Application code and migrations must not contain handwritten SQL or PL/SQL,
including `.raw()`, `.upRaw()`, generic call strings, or custom artifacts that
assemble SQL text. Reuse typed helpers first; when support is missing, extend
the shared builder or Oracle wrapper and its emitter with focused database
unit tests. SQL text belongs in shared emitters and database test assertions.
For database-only changes, run database unit tests and backend build/type checks,
not browser tests.

Use `cond.exists(query)` (or `cond.not(cond.exists(query))`) for correlated
subqueries and `table.as(alias)` for aliased updates. Conditional counts compose
`odbOracle.count()` with `odbOracle.caseWhen()`. Use `odbDbmsOutput.putLine()`,
`odbDbmsUtility.formatErrorBacktrace()`, and `odbOracle.substrb()` for bounded
execution diagnostics.

For upgrades, install `alterTable(table).addColumnIfNotExists(table.column)`
and `.addIndexIfNotExists(name, [table.column])` before dependent packages.
These forward-only alterations preserve existing data on rollback and use the
migration schema for catalog checks and DDL. `migration.upCall(typedPackageCall)`
qualifies a schema-owned package call and runs it after dependencies are installed.
Use `.install(artifact, { retainOnRollback: true })` when replacing a shared
runtime that must remain available to earlier migrations.

## Typed schema and query builder

Return an object from `odbTable()` to expose typed columns. The same definition infers selected rows, required inserts, nullable values, defaults, and updates.
Use `.fullJoin(table, condition)` when a result must include unmatched rows from
both typed tables.

```ts
import { odbQuery, odbTable } from '@odbvue/odb'
import type { Insertable, Selectable, Updateable } from '@odbvue/odb'

const users = odbTable('APP_USERS', (t) => ({
  id: t.number().identity().primaryKey(),
  uuid: t.guid().defaultSysGuid(),
  email: t.string(255),
  status: t.string(1).default('N').notNull(),
  createdAt: t.timestamp().defaultUtcTimestamp().notNull(),
}))
  .unique((columns) => [columns.uuid])
  .check((columns, expression) => expression.in(columns.status, ['A', 'D', 'N']))

odbQuery().selectFrom(users).select([users.id]).where(users.id, '=', 123)
odbQuery().insertInto(users).values({ email: 'ada@example.com' })
odbQuery().updateTable(users).set({ email: null }).where(users.id, '=', 123)

type User = Selectable<typeof users>
type NewUser = Insertable<typeof users>
type UserUpdate = Updateable<typeof users>
```

For a set-based insert, use `insertInto(target).fromSelect(columns, query)`.
The selected expressions must match the target columns in order and count.
`fromSelect` and `values` cannot be combined on the same insert.

Use `serialDml()` on an insert or update to request serial DML and, for inserts,
conventional-path insertion via Oracle statement hints. This does not undo
earlier parallel writes in the transaction. The default query behavior is unchanged.

Application-owned timezone-less `TIMESTAMP` values representing instants are UTC.
Use `defaultUtcTimestamp()` for column defaults and `odbOracle.utcNow()` for
writes and comparisons; both extract UTC from the timezone-aware system clock.
Convert external instants to UTC before passing them to timestamp parameters.
Date-only values and timezone-aware Oracle system fields are not covered by this
convention. The existing `defaultSysTimestamp()`, `defaultCurrentTimestamp()`,
and `odbOracle.sysTimestamp()` retain their Oracle clock semantics.

Existing databases require an explicit data and schema upgrade before adopting
this convention. Previously stored timezone-less values do not record their
original time zone and can be ambiguous across daylight-saving transitions.
Rebuilding migrations does not convert existing tables or rows.

Omitted names are inferred from object keys, so `createdAt` maps to `created_at`. Explicit names are supported for existing schemas. Table-level selectors provide autocomplete and reject unknown columns:

```ts
users.index((columns) => [columns.email, columns.createdAt]).unique((columns) => [columns.uuid])
```

Constraint and index names are generated from the table and selected columns. An explicit name can be supplied as the first argument when required. Column-level `.unique()` is also available for a single inline unique constraint.

Named foreign keys belong to the referencing table and select typed columns from both tables:

```ts
const sessions = odbTable('APP_SESSIONS', (t) => ({
  id: t.guid().primaryKey(),
  userId: t.number().notNull(),
})).foreignKey(
  'sessions_fk_user',
  (columns) => [columns.userId],
  users,
  (columns) => [columns.id],
  { onDelete: 'cascade' },
)
```

Selectors reject unknown columns, mismatched column types, empty lists, and mismatched tuple lengths. Composite foreign keys use matching ordered tuples. Omit `onDelete` for Oracle's default behavior, or use `'cascade'` or `'set null'`. `toSQLUp({ schema })` qualifies both tables and emits an `ALTER TABLE ... ADD CONSTRAINT` after table creation; create referenced tables first.

Typed checks use the same column shape and validate values against the selected column type:

```ts
users.check((columns, expression) =>
  expression.and([
    expression.in(columns.status, ['A', 'D', 'N']),
    expression(columns.email, 'IS NOT NULL'),
  ]),
)
```

Table and column comments emit Oracle `COMMENT ON` statements:

```ts
const files = odbTable('app_files', (t) => ({
  id: t.number().identity().primaryKey().comment('Primary key'),
})).comment('Application files')
```

## Query conditions

Use `cond` for comparisons and logical groups in both PL/SQL control flow and query predicates. Query builders remain backed by a real AST + Oracle compiler (`compile()` returns SQL + binds).

```ts
.where(cond.or([cond.eq(users.id, 1), cond.isNull(users.email)]))
```

## Application contract

`odbPackage()` is the application model. Procedures retain their inputs, outputs, implementation, and service metadata in one serializable contract. PL/SQL, ORDS, TypeScript clients, and OpenAPI are generated from that model.

Typed cursor projections automatically alias `json` columns as `"{}fieldName"`,
including implicit selections and `selectAs()` expressions. This follows
[ORDS's JSON-column alias convention](https://docs.oracle.com/en/database/oracle/oracle-rest-data-services/25.3/orddg/developing-REST-applications.html#GUID-24084688-616A-40D6-B267-72254092096B).
The generated JSON handler embeds these columns with `FORMAT JSON`, preserving
camelCase keys and native JSON values. Ordinary SQL queries and database column
names are unchanged. Raw SQL projections must supply their own aliases and
cannot infer typed response metadata.

For a computed field that is not a table column, use `resultField()` with
`selectAs()`. Field names are camelCase; the declared type and nullability
describe the expression's result, so choose them to match the SQL. Fields are
nullable by default.

```ts
odbQuery()
  .selectFrom(emails)
  .select(emails.id)
  .selectAs(
    odbDbmsLob.getLength(emails.content),
    resultField('bodyLength', 'number', { nullable: false }),
  )
```

```ts
const settings = odbPackage('PCK_SETTINGS', (p) => ({
  getValue: p.func('GET_VALUE', odbType.string(), (fn) => {
    fn.parameters({ in: { key: odbType.string() } })
  }),
}))

body.set(result, settings.getValue(odbLiteral('APP_VERSION')))
```

Use `generateApplication(pkg)` to emit its TypeScript contract, ORDS registration SQL, and OpenAPI document together. Generate HTTP clients from the OpenAPI document with your preferred OpenAPI tool.

## Introspection

`introspect.ts` emits data-dictionary queries and maps the returned rows into ODB tables, TypeScript row interfaces, and `odbTable(...)` scaffolds — useful for adopting an existing database. It stays driver-free (you supply the rows).

## Oracle execution

`@odbvue/odb` runs compiled queries against Oracle with `OdbExecutor` (`execute`, `run`, `transaction`, `executeMany`) and includes its `oracledb` integration.

```ts
await withConnection(config, async (_conn, db) => {
  await db.execute(odbQuery().selectFrom(users).select([users.id]))
})
```

## OpenAPI contract

Use `p.proc()` to declare the PL/SQL signature and implementation together, then attach its HTTP contract with `defineService()`. A typed table query passed to `body.openFor()` carries its selected row shape into the generated response.

```ts
const listUsers = pkg.proc(
  'list_users',
  { out: { result: odbType.resultset() } },
  ({ params, body }) =>
    body.openFor(params.result, odbQuery().selectFrom(users).select([users.id, users.email])),
)
defineService(listUsers, {
  auth: 'anonymous',
  method: 'GET',
  path: '/users',
  response: { result: listUsers.parameters.result },
})
```

The CLI writes `apps/db/dist/openapi.json` after every successful database migration operation. The document describes the API currently deployed to ORDS: `ov du` includes newly applied migrations, `ov dd` removes rolled-back migrations, and `ov di` writes an empty document after the schema is removed.

`ov di` permanently removes the configured schema and its data. It removes ORDS metadata, locks the account, and terminates schema sessions before dropping the user. Oracle can finish session cleanup asynchronously, so `ORA-01940` triggers up to 10 drop attempts with waits of 1, 2, 4, then 5 seconds between attempts (37 seconds of total retry waits). The CLI reports when it is waiting. If cleanup still prevents removal, stop applications and ORDS connections using the schema, allow Oracle cleanup to finish, and retry. If session termination is not permitted, an active-session failure is reported immediately instead.

`SYS_REFCURSOR` outputs opened through a typed ODB query become reusable OpenAPI row schemas. The response preserves column types and nullability, so OpenAPI client generators can produce typed result arrays.

For a nullable scalar response, declare its output with
`{ ...odbType.string(240), nullable: true }` (or another scalar type). This
marks the response property as nullable in OpenAPI; the procedure must still
produce the corresponding value or null.

`body.openFor()` automatically renders typed columns with quoted camelCase aliases,
such as `severity_text AS "severityText"`. This also applies to `selectAs()` expressions
and an implicit selection of all columns from a single typed table. Database column
names, ordinary `toSQL()` / `compile()` queries, predicates, and ordering stay unchanged.
ORDS's RESULTSET serializer lowercases even quoted aliases. For typed cursor
responses, ODB therefore generates JSON explicitly in the service handler using
the same camelCase names as OpenAPI, and streams it through the existing JSON
response writer. Empty cursors produce `[]`; null fields, numeric values, timestamp
strings, and CLOB strings keep their response shapes.
Raw SQL projections are emitted as written and lack inferred row metadata.
Untyped cursors and cursors containing binary columns retain ORDS RESULTSET
serialization; quoted aliases alone do not guarantee camelCase there.
Existing services that delegate to capability list procedures inherit explicit
JSON serialization after database redeployment; no per-service migration changes
or client-side snake_case mapping are needed.

## Cursor pagination

Declare ordering once in a typed query and finish with `paginate()`. The cursor
input is `odbType.json()` internally; ORDS exposes an opaque string, validates
it, and passes the decoded ordering tuple to the procedure.

```ts
const list = pkg.proc(
  'list_users',
  {
    in: { after: odbType.json(), limit: odbType.integer() },
    out: { items: odbType.resultset() },
  },
  ({ params, body }) =>
    body.openFor(
      params.items,
      odbQuery()
        .selectFrom(users)
        .select([users.id, users.createdAt])
        .orderBy(users.createdAt, 'desc')
        .orderBy(users.id, 'desc')
        .paginate({ cursor: params.after, limit: params.limit }),
    ),
)
defineService(list, {
  auth: 'authenticated',
  method: 'GET',
  path: '/users',
  query: { cursor: list.parameters.after, limit: list.parameters.limit },
  response: { items: list.parameters.items },
})
```

The public response is `{ items: T[], nextCursor?: string }`. Request `limit`
means displayed rows. The query fetches one extra row internally; the framework
handler returns at most `limit`, builds continuation from the last displayed
tuple, and omits `nextCursor` when exhausted. Delegated capability calls retain
their query pagination metadata.
Services infer this contract automatically from `paginate()`; ordinary queries,
including detail lookups, remain unpaginated. There is no service enable flag.

`CURSOR_PAGE_DEFAULTS`, defined once in `packages/odb/src/constants.ts` and
re-exported by the public API and pagination module, supplies page size 25 and maximum 100. Set `odbPackage(name, { pagination: { defaultLimit: 50 } }, build)` for
package-wide defaults, or `pagination: { maxLimit: 200 }` for a service override.
No service needs to repeat keys or limits.

The helper supports typed, single-table queries and selected, non-null ordering
columns of string, GUID, number, boolean, date or timestamp type. Ordering must
end in a unique non-null tie-breaker; all columns of a composite primary key
must be included. With no ordering, a single primary key can be inferred.
Nullable sort keys, direct joins, raw ordering expressions and oversized string keys
are rejected explicitly rather than guessed. For a joined result whose ordering
keys stay unique, use `selectFromSubquery()` with a typed row descriptor and
paginate the outer query. Add ordering before `paginate()`;
the helper owns the query limit. Timestamp cursors retain microsecond precision.

Tokens are versioned and bound to the endpoint, ordering, authenticated user,
and other query inputs; page size can change without changing the boundary.
Malformed or incompatible cursors and invalid limits return HTTP 400.
Tokens are encoded, not encrypted or signed, and never replace authorization.
The encoded token is limited to 4000 characters; an oversized boundary raises
an explicit `CURSOR_TOO_LARGE` error. Clients must restart pagination when
search, filters or sorting changes. Keyset ordering avoids offset drift, but
does not provide a snapshot when records change between requests.

The web app consumes this manifest through `openapi-typescript`; see [Consuming Web Services](/guide/web/consuming-web-services#generated-ords-types).
