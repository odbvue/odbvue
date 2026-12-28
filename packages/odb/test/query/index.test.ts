import { describe, expect, expectTypeOf, it } from 'vitest'
import { cond, odbLiteral, Param } from '../../src/schema/attribute.js'
import { odbOracle } from '../../src/oracle/standard/standard.js'
import { type SelectQuery, odbQuery, resultField } from '../../src/query/index.js'
import { type Column } from '../../src/schema/column.js'
import {
  type Insertable,
  type Selectable,
  type Updateable,
  odbTable,
} from '../../src/schema/table.js'

describe('odbQuery', () => {
  it('renders typed full outer joins with schema qualification', () => {
    const models = odbTable('models', (t) => ({ modelName: t.string().primaryKey() })).as('m')
    const installs = odbTable('installs', (t) => ({ modelName: t.string().primaryKey() })).as('i')
    const query = odbQuery()
      .selectFrom(models)
      .resolveSchema('APP')
      .fullJoin(installs, cond.eq(models.modelName, installs.modelName))
      .select([models.modelName, installs.modelName])
    expect(query.toSQL()).toBe(
      'SELECT m.model_name, i.model_name FROM APP.models m FULL OUTER JOIN APP.installs i ON m.model_name = i.model_name',
    )
    expect(query.compile().sql).toBe(query.toSQL())
  })

  it('joins independently filtered subqueries with schema and bind propagation', () => {
    const source = odbTable('docs', (t) => ({ id: t.guid().primaryKey(), status: t.string() }))
    const left = odbTable('left_rank', (t) => ({ id: t.guid().notNull() })).as('l')
    const right = odbTable('right_rank', (t) => ({ id: t.guid().notNull() })).as('r')
    const leftQuery = odbQuery()
      .selectFrom(source)
      .select(source.id)
      .where(source.status, '=', 'READY')
    const rightQuery = odbQuery()
      .selectFrom(source)
      .select(source.id)
      .where(source.status, '=', 'DONE')
    const query = odbQuery()
      .selectFromSubquery(left, leftQuery)
      .fullJoinSubquery(right, rightQuery, cond.eq(left.id, right.id))
      .select([left.id, right.id])
      .resolveSchema('APP')
    expect(query.compile()).toEqual({
      sql: 'SELECT l.id, r.id FROM (SELECT id FROM APP.docs WHERE status = :w0) l FULL OUTER JOIN (SELECT id FROM APP.docs WHERE status = :w1) r ON l.id = r.id',
      bindings: { w0: 'READY', w1: 'DONE' },
    })
  })

  it('renders aliased updates with correlated existence checks and preserves update bindings', () => {
    const documents = odbTable('documents', (t) => ({
      id: t.guid().primaryKey(),
      status: t.string(),
    })).as('d')
    const jobs = odbTable('jobs', (t) => ({
      documentId: t.guid(),
      status: t.string(),
    })).as('j')
    const query = odbQuery()
      .updateTable(documents)
      .resolveSchema('APP')
      .set({ status: 'QUEUED' })
      .where(
        cond.not(
          cond.exists(
            odbQuery()
              .selectFrom(jobs)
              .resolveSchema('APP')
              .select(jobs.documentId)
              .where(cond.eq(jobs.documentId, documents.id))
              .where(cond.eq(jobs.status, 'RUNNING')),
          ),
        ),
      )
      .where(documents.status, '=', 'INDEXING')
    expect(query.toSQL()).toBe(
      "UPDATE APP.documents d SET status = 'QUEUED' WHERE NOT (EXISTS (SELECT j.document_id FROM APP.jobs j WHERE j.document_id = d.id AND j.status = 'RUNNING')) AND d.status = 'INDEXING'",
    )
    expect(query.compile()).toEqual({
      sql: "UPDATE APP.documents d SET status = :s_status WHERE NOT (EXISTS (SELECT j.document_id FROM APP.jobs j WHERE j.document_id = d.id AND j.status = 'RUNNING')) AND d.status = :w0",
      bindings: { s_status: 'QUEUED', w0: 'INDEXING' },
    })
  })

  it('orders pending work by a typed expression before its stable tie-breakers', () => {
    const jobs = odbTable('jobs', (t) => ({ id: t.guid().primaryKey(), status: t.string() }))
    const query = odbQuery()
      .selectFrom(jobs)
      .select(jobs.id)
      .orderBy(
        odbOracle.caseWhen(cond.eq(jobs.status, 'RUNNING'), odbLiteral(0), odbLiteral(1), 'NUMBER'),
      )
      .orderBy(jobs.id)
    expect(query.toSQL()).toBe(
      "SELECT id FROM jobs ORDER BY CASE WHEN status = 'RUNNING' THEN 0 ELSE 1 END ASC, id ASC",
    )
    expect(query.compile().sql).toBe(query.toSQL())
  })
  it('inserts a selected set of rows with schema qualification and bindings', () => {
    const source = odbTable('source', (t) => ({
      id: t.guid().primaryKey(),
      state: t.string(),
    }))
    const target = odbTable('target', (t) => ({
      id: t.guid().primaryKey(),
      sourceId: t.guid().notNull(),
    }))
    const select = odbQuery()
      .selectFrom(source)
      .select([source.id, source.id])
      .where(source.state, '=', 'READY')
    const insert = odbQuery()
      .insertInto(target)
      .fromSelect(['id', 'sourceId'], select)
      .resolveSchema('APP')
    expect(insert.toSQL()).toBe(
      "INSERT INTO APP.target (id, source_id) SELECT id, id FROM APP.source WHERE state = 'READY'",
    )
    expect(insert.compile()).toEqual({
      sql: 'INSERT INTO APP.target (id, source_id) SELECT id, id FROM APP.source WHERE state = :w0',
      bindings: { w0: 'READY' },
    })
    expect(select.toSQL()).toBe("SELECT id, id FROM source WHERE state = 'READY'")
    expect(() => insert.values({ id: 'a', sourceId: 'b' })).toThrow()
    expect(() =>
      odbQuery().insertInto(target).values({ id: 'a', sourceId: 'b' }).fromSelect(['id'], select),
    ).toThrow()
    expect(() => odbQuery().insertInto(target).fromSelect([], select)).toThrow()
    expect(() => odbQuery().insertInto(target).fromSelect(['id', 'id'], select)).toThrow()
  })

  it('supports serial DML in inline and bound inserts and updates', () => {
    const values = odbTable('values_table', (t) => ({
      id: t.number().primaryKey(),
      value: t.number().notNull(),
    }))
    const insert = odbQuery().insertInto(values).serialDml().values({ id: 1, value: 2 })
    expect(insert.toSQL()).toBe(
      'INSERT /*+ DISABLE_PARALLEL_DML NOAPPEND */ INTO values_table (id, value) VALUES (1, 2)',
    )
    expect(insert.compile()).toEqual({
      sql: 'INSERT /*+ DISABLE_PARALLEL_DML NOAPPEND */ INTO values_table (id, value) VALUES (:id, :value)',
      bindings: { id: 1, value: 2 },
    })
    const update = odbQuery()
      .updateTable(values)
      .serialDml()
      .set({ value: 3 })
      .where(values.id, '=', 1)
    expect(update.toSQL()).toBe(
      'UPDATE /*+ DISABLE_PARALLEL_DML NO_PARALLEL */ values_table SET value = 3 WHERE id = 1',
    )
    expect(update.compile()).toEqual({
      sql: 'UPDATE /*+ DISABLE_PARALLEL_DML NO_PARALLEL */ values_table SET value = :s_value WHERE id = :w0',
      bindings: { s_value: 3, w0: 1 },
    })
  })

  it('marks typed JSON cursor columns without changing SQL queries or response metadata', () => {
    const settings = odbTable('settings', (t) => ({
      id: t.string().primaryKey(),
      meta: t.json(),
      displayText: t.clob(),
    })).as('s')
    const query = odbQuery()
      .selectFrom(settings)
      .select([settings.id, settings.meta, settings.displayText])
    expect(query.toCursorSQL()).toBe(
      'SELECT s.id AS "id", s.meta AS "{}meta", s.display_text AS "displayText" FROM settings s',
    )
    expect(query.toSQL()).toBe('SELECT s.id, s.meta, s.display_text FROM settings s')
    expect(query.selectedColumns()?.[1]).toMatchObject({ name: 's.meta', type: 'json' })
    const expression = odbQuery()
      .selectFrom(settings)
      .selectAs("JSON_OBJECT('label' VALUE 'Version' RETURNING CLOB)", settings.meta)
    expect(expression.toCursorSQL()).toContain(
      `JSON_OBJECT('label' VALUE 'Version' RETURNING CLOB) AS "{}meta"`,
    )
    expect(expression.selectedColumns()?.[0]).toMatchObject({ name: 'meta', type: 'json' })
    expect(odbQuery().selectFrom(settings).toCursorSQL()).toContain('meta AS "{}meta"')
  })

  it('quotes camelCase cursor fields without changing ordinary queries or database metadata', () => {
    const logs = odbTable('logs', (t) => ({
      id: t.guid('ID').primaryKey(),
      observedTimestamp: t.timestamp('OBSERVED_TIMESTAMP').notNull(),
      severityText: t.string('SEVERITY_TEXT'),
    }))
    const query = odbQuery()
      .selectFrom(logs)
      .select([logs.id, logs.observedTimestamp, logs.severityText])
      .where(logs.id, '=', 'cursor')
      .orderBy(logs.observedTimestamp, 'desc')
      .limit(51)
    expect(query.toCursorSQL()).toBe(
      'SELECT ID AS "id", OBSERVED_TIMESTAMP AS "observedTimestamp", SEVERITY_TEXT AS "severityText" FROM logs WHERE ID = \'cursor\' ORDER BY OBSERVED_TIMESTAMP DESC FETCH FIRST 51 ROWS ONLY',
    )
    expect(query.toSQL()).toBe(
      "SELECT ID, OBSERVED_TIMESTAMP, SEVERITY_TEXT FROM logs WHERE ID = 'cursor' ORDER BY OBSERVED_TIMESTAMP DESC FETCH FIRST 51 ROWS ONLY",
    )
    expect(query.compile().sql).toContain('SELECT ID, OBSERVED_TIMESTAMP, SEVERITY_TEXT')
    expect(query.selectedColumns()?.map((column) => column.name)).toEqual([
      'ID',
      'OBSERVED_TIMESTAMP',
      'SEVERITY_TEXT',
    ])
  })

  it('aliases typed join columns and selectAs expressions but preserves raw projections', () => {
    const logs = odbTable('logs', (t) => ({
      userId: t.guid(),
      severityText: t.string(),
    })).as('l')
    const users = odbTable('users', (t) => ({ id: t.guid() })).as('u')
    const query = odbQuery()
      .selectFrom(logs)
      .join(users, cond.eq(logs.userId, users.id))
      .select(logs.userId)
      .selectAs("COALESCE(l.severity_text, 'INFO')", logs.severityText)
    expect(query.toCursorSQL()).toBe(
      'SELECT l.user_id AS "userId", COALESCE(l.severity_text, \'INFO\') AS "severityText" FROM logs l JOIN users u ON l.user_id = u.id',
    )
    expect(query.selectedColumns()?.map((column) => column.name)).toEqual([
      'l.user_id',
      'severity_text',
    ])
    query.select('COUNT(*) AS "totalCount"')
    expect(query.toCursorSQL()).toContain('COUNT(*) AS "totalCount"')
    expect(query.selectedColumns()).toBeUndefined()
    expect(odbQuery().selectFrom('logs').select('severity_text').toCursorSQL()).toBe(
      'SELECT severity_text FROM logs',
    )
  })

  it('expands implicit typed cursor selections while keeping ordinary SELECT star unchanged', () => {
    const logs = odbTable('logs', (t) => ({
      eventTimestamp: t.timestamp().notNull(),
      severityText: t.string(),
    })).as('l')
    const query = odbQuery().selectFrom(logs).resolveSchema('APP')
    expect(query.toCursorSQL()).toBe(
      'SELECT event_timestamp AS "eventTimestamp", severity_text AS "severityText" FROM APP.logs l',
    )
    expect(query.toSQL()).toBe('SELECT * FROM APP.logs l')
    expect(query.selectedColumns()?.map((column) => column.name)).toEqual([
      'event_timestamp',
      'severity_text',
    ])
    expect(odbQuery().selectFrom('logs').toCursorSQL()).toBe('SELECT * FROM logs')
  })

  it('preserves typed cursor metadata for aliased select expressions', () => {
    const settings = odbTable('settings', (t) => ({
      id: t.string(128).primaryKey(),
      value: t.clob(),
    }))
    const query = odbQuery()
      .selectFrom(settings)
      .select(settings.id)
      .selectAs("TO_CLOB('********')", settings.value)
    expect(query.toSQL()).toBe("SELECT id, TO_CLOB('********') AS value FROM settings")
    expect(query.compile().sql).toBe(query.toSQL())
    expect(query.selectedColumns()?.map((column) => column.name)).toEqual(['id', 'value'])
    expect(query.selectedColumns()?.[1]?.type).toBe('clob')
    const raw = odbQuery().selectFrom(settings).select('1').selectAs('NULL', settings.value)
    expect(raw.selectedColumns()).toBeUndefined()
    const aliased = settings.as('s')
    const aliasedQuery = odbQuery().selectFrom(aliased).selectAs('s.value', aliased.value)
    expect(aliasedQuery.toSQL()).toBe('SELECT s.value AS value FROM settings s')
    expect(aliasedQuery.selectedColumns()?.[0]?.name).toBe('value')
  })

  it('selects standalone typed result fields alongside physical columns', () => {
    const emails = odbTable('emails', (t) => ({ id: t.guid().primaryKey() }))
    const query = odbQuery()
      .selectFrom(emails)
      .select(emails.id)
      .selectAs('COUNT(*)', resultField('bodyLength', 'number', { nullable: false }))
      .selectAs('NULL', resultField('toRecipients', 'string'))
      .selectAs("JSON_OBJECT('ok' VALUE 1)", resultField('metadata', 'json'))

    expect(query.toSQL()).toBe(
      `SELECT id, COUNT(*) AS "BODY_LENGTH", NULL AS "TO_RECIPIENTS", JSON_OBJECT('ok' VALUE 1) AS "METADATA" FROM emails`,
    )
    expect(query.toCursorSQL()).toBe(
      `SELECT id AS "id", COUNT(*) AS "bodyLength", NULL AS "toRecipients", JSON_OBJECT('ok' VALUE 1) AS "{}metadata" FROM emails`,
    )
    expect(query.selectedColumns()).toMatchObject([
      { name: 'id', type: 'guid', options: { nullable: false } },
      { name: 'body_length', type: 'number', options: { nullable: false } },
      { name: 'to_recipients', type: 'string', options: { nullable: true } },
      { name: 'metadata', type: 'json', options: { nullable: true } },
    ])
    expect(
      odbQuery()
        .selectFrom(emails)
        .select('1')
        .selectAs('NULL', resultField('x', 'number'))
        .selectedColumns(),
    ).toBeUndefined()
    expect(() => resultField('invalid_name', 'string')).toThrow('camelCase Oracle identifiers')
    expect(() => resultField('x;DROP', 'string')).toThrow('camelCase Oracle identifiers')
    expect(
      odbQuery().selectFrom(emails).selectAs('1', resultField('order', 'number')).toSQL(),
    ).toBe('SELECT 1 AS "ORDER" FROM emails')
  })
  it('emits NOWAIT and SKIP LOCKED consistently for row locks', () => {
    const queue = odbTable('queue', (t) => ({ id: t.guid().primaryKey() }))
    const query = odbQuery()
      .selectFrom(queue)
      .select(queue.id)
      .where(queue.id, '=', 'message')
      .forUpdate({ nowait: true })
    expect(query.toSQL()).toBe("SELECT id FROM queue WHERE id = 'message' FOR UPDATE NOWAIT")
    expect(query.compile()).toEqual({
      sql: 'SELECT id FROM queue WHERE id = :w0 FOR UPDATE NOWAIT',
      bindings: { w0: 'message' },
    })
    query.forUpdate()
    expect(query.toSQL()).toBe("SELECT id FROM queue WHERE id = 'message' FOR UPDATE")
    query.forUpdate({ skipLocked: true })
    expect(query.toSQL()).toBe("SELECT id FROM queue WHERE id = 'message' FOR UPDATE SKIP LOCKED")
    expect(() => query.forUpdate({ nowait: true, skipLocked: true })).toThrow(
      'forUpdate: nowait and skipLocked cannot both be enabled.',
    )
  })
  it('supports typed table schemas and column references', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.number('id').notNull(),
      username: t.string('username', 100).notNull(),
      email: t.string('email'),
    }))

    const query = odbQuery()
      .selectFrom(users)
      .select([users.id, users.username])
      .where(users.id, '=', 42)
      .forUpdate()

    expect(query.toSQL()).toBe('SELECT id, username FROM APP_USERS WHERE id = 42 FOR UPDATE')
    const compiled = query.compile()
    expect(compiled.sql).toBe('SELECT id, username FROM APP_USERS WHERE id = :w0 FOR UPDATE')
    expect(compiled.bindings).toEqual({ w0: 42 })
  })

  it('accepts reusable PL/SQL conditions as SQL predicates', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.number('ID').notNull(),
      enabled: t.boolean('ENABLED').notNull(),
    }))

    const query = odbQuery()
      .selectFrom(users)
      .select(users.id)
      .where(cond.and([cond.eq(users.enabled, true), cond.eq(users.id, 42)]))

    expect(query.toSQL()).toBe('SELECT ID FROM APP_USERS WHERE (ENABLED = 1 AND ID = 42)')
  })

  it('supports typed aliases and joins', () => {
    const sessions = odbTable('APP_SESSIONS', (t) => ({
      id: t.number('ID').notNull(),
      userId: t.number('USER_ID').notNull(),
    })).as('s')
    const users = odbTable('APP_USERS', (t) => ({
      id: t.number('ID').notNull(),
      enabled: t.boolean('ENABLED').notNull(),
    })).as('u')

    const query = odbQuery()
      .selectFrom(sessions)
      .join(users, (expression) => expression(users.id, '=', sessions.userId))
      .select([sessions.id, users.enabled])
      .where(users.enabled, '=', true)

    expect(query.toSQL()).toBe(
      'SELECT s.ID, u.ENABLED FROM APP_SESSIONS s JOIN APP_USERS u ON u.ID = s.USER_ID WHERE u.ENABLED = 1',
    )
    expect(query.compile()).toEqual({
      sql: 'SELECT s.ID, u.ENABLED FROM APP_SESSIONS s JOIN APP_USERS u ON u.ID = s.USER_ID WHERE u.ENABLED = :w0',
      bindings: { w0: true },
    })
  })

  it('binds values across a typed inline query with a left join', () => {
    const logs = odbTable('logs', (t) => ({ id: t.number(), userId: t.number() })).as('l')
    const users = odbTable('users', (t) => ({ id: t.number() })).as('u')
    const rows = odbTable('audit_rows', (t) => ({ id: t.number() }))
    const source = odbQuery()
      .selectFrom(logs)
      .leftJoin(users, (e) => e.and([e(users.id, '=', logs.userId), e(users.id, '>', 1)]))
      .select(logs.id)
    const query = odbQuery()
      .selectFromSubquery(rows, source)
      .resolveSchema('APP')
      .where(rows.id, '>', 10)

    expect(query.compile()).toEqual({
      sql: 'SELECT * FROM (SELECT l.id FROM APP.logs l LEFT JOIN APP.users u ON u.id = l.user_id AND u.id > :w0) audit_rows WHERE id > :w1',
      bindings: { w0: 1, w1: 10 },
    })
    expect(query.toCursorSQL()).toBe(
      'SELECT id AS "id" FROM (SELECT l.id FROM APP.logs l LEFT JOIN APP.users u ON u.id = l.user_id AND u.id > 1) audit_rows WHERE id > 10',
    )
  })

  it('renders SELECT INTO for multiple typed targets', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.number('ID').notNull(),
      username: t.string('USERNAME').notNull(),
    }))
    const userId = new Param('p_user_id', 'NUMBER')
    const username = new Param('p_username', 'VARCHAR2')

    const query = odbQuery()
      .selectFrom(users)
      .select([users.id, users.username])
      .into(userId, username)

    expect(query.toSQL()).toBe('SELECT ID, USERNAME INTO p_user_id, p_username FROM APP_USERS')
    expect(query.compile().sql).toBe(
      'SELECT ID, USERNAME INTO p_user_id, p_username FROM APP_USERS',
    )
  })

  it('rejects mismatched where values at compile time', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.number('id').notNull(),
      username: t.string('username', 100).notNull(),
    }))

    const query = odbQuery().selectFrom(users).where(users.id, '=', 7)
    expect(query.compile().sql).toContain('WHERE id = :w0')

    // @ts-expect-error number columns require number values
    odbQuery().selectFrom(users).where(users.id, '=', 'bad')
  })

  it('infers select row shapes and typed insert/update payloads', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.number('id').notNull().default(0),
      username: t.string('username', 100).notNull(),
      email: t.string('email'),
    }))

    const selectQuery = odbQuery().selectFrom(users).select([users.id, users.username])
    const orderedQuery = odbQuery().selectFrom(users).orderBy(users.username)

    expect(selectQuery.toSQL()).toBe('SELECT id, username FROM APP_USERS')
    expect(orderedQuery.toSQL()).toBe('SELECT * FROM APP_USERS ORDER BY username ASC')

    expectTypeOf<Selectable<typeof users>>().toEqualTypeOf<{
      id: number
      username: string
      email: string | null
    }>()

    expectTypeOf(selectQuery).toExtend<
      SelectQuery<{
        id: number
        username: string
      }>
    >()

    expectTypeOf<Insertable<typeof users>>().toExtend<{
      id?: number
      username: string
      email?: string | null
    }>()

    expectTypeOf<Updateable<typeof users>>().toEqualTypeOf<{
      id?: number
      username?: string
      email?: string | null
    }>()

    odbQuery().insertInto(users).values({
      username: 'Ada',
      email: 'ada@example.com',
    })

    odbQuery().insertInto(users).values({
      username: 'Ada',
    })

    odbQuery().insertInto(users).values({
      // @ts-expect-error invalid insert value types are rejected
      id: 'bad',
      username: 'Ada',
      nope: true,
    })

    // @ts-expect-error invalid update value types are rejected
    odbQuery().updateTable(users).set({ username: 42 })
  })

  it('tracks generated and primary-key column metadata', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.number('id').primaryKey().generated(),
      email: t.string('email'),
    }))

    expectTypeOf(users.id).toEqualTypeOf<Column<number, 'id', false, false, true, true, 'number'>>()
    expectTypeOf<Insertable<typeof users>>().toExtend<{
      email?: string | null
    }>()

    odbQuery().insertInto(users).values({ email: 'ada@example.com' })

    // @ts-expect-error generated columns cannot be inserted
    odbQuery().insertInto(users).values({ id: 1, email: 'ada@example.com' })

    // @ts-expect-error generated columns cannot be updated
    odbQuery().updateTable(users).set({ id: 1 })
  })

  it('maps TypeScript property names to Oracle columns for writes', () => {
    const users = odbTable('APP_USERS', (t) => ({
      userId: t.number('USER_ID').notNull(),
      email: t.string('EMAIL_ADDRESS'),
    }))

    const insert = odbQuery().insertInto(users).values({ userId: 123 })
    expect(insert.compile()).toEqual({
      sql: 'INSERT INTO APP_USERS (USER_ID) VALUES (:userId)',
      bindings: { userId: 123 },
    })
    expect(insert.toSQL()).toBe('INSERT INTO APP_USERS (USER_ID) VALUES (123)')

    const update = odbQuery().updateTable(users).set({ email: 'x@y.com' })
    expect(update.compile()).toEqual({
      sql: 'UPDATE APP_USERS SET EMAIL_ADDRESS = :s_email',
      bindings: { s_email: 'x@y.com' },
    })
    expect(update.toSQL()).toBe("UPDATE APP_USERS SET EMAIL_ADDRESS = 'x@y.com'")
  })

  it('renders plain write values as literals and PL/SQL references as expressions', () => {
    const users = odbTable('APP_USERS', (t) => ({
      username: t.string('USERNAME').notNull(),
      fullname: t.string('FULLNAME').notNull(),
      attempts: t.number('ATTEMPTS').notNull(),
    }))
    const username = new Param('p_username', 'VARCHAR2')

    const insert = odbQuery().insertInto(users).values({
      username,
      fullname: "Bootstrap Admin's Account",
      attempts: 0,
    })

    expect(insert.compile()).toEqual({
      sql: 'INSERT INTO APP_USERS (USERNAME, FULLNAME, ATTEMPTS) VALUES (p_username, :fullname, :attempts)',
      bindings: { fullname: "Bootstrap Admin's Account", attempts: 0 },
    })
    expect(insert.toSQL()).toBe(
      "INSERT INTO APP_USERS (USERNAME, FULLNAME, ATTEMPTS) VALUES (p_username, 'Bootstrap Admin''s Account', 0)",
    )
  })

  it('builds an Oracle merge from typed target columns and source fields', () => {
    const users = odbTable('APP_USERS', (t) => ({
      username: t.string('USERNAME').notNull(),
      displayName: t.string('DISPLAY_NAME'),
      enabled: t.boolean('ENABLED').notNull(),
    })).as('target')
    const merge = odbQuery()
      .mergeInto(users)
      .using({ username: 'ada', displayName: 'Ada Lovelace' }, 'source')
      .on((target, source) => cond.eq(target.username, source.username))
      .whenMatched({ displayName: new Param('source.displayName', 'VARCHAR2'), enabled: true })
      .whenNotMatched({
        username: new Param('source.username', 'VARCHAR2'),
        displayName: new Param('source.displayName', 'VARCHAR2'),
        enabled: true,
      })

    expect(merge.toSQL()).toBe(
      "MERGE INTO APP_USERS target USING (SELECT 'ada' AS username, 'Ada Lovelace' AS displayName FROM dual) source ON (target.USERNAME = source.username) WHEN MATCHED THEN UPDATE SET target.DISPLAY_NAME = source.displayName, target.ENABLED = 1 WHEN NOT MATCHED THEN INSERT (USERNAME, DISPLAY_NAME, ENABLED) VALUES (source.username, source.displayName, 1)",
    )
    expect(merge.compile()).toEqual({
      sql: 'MERGE INTO APP_USERS target USING (SELECT :source_username AS username, :source_displayName AS displayName FROM dual) source ON (target.USERNAME = source.username) WHEN MATCHED THEN UPDATE SET target.DISPLAY_NAME = source.displayName, target.ENABLED = :update_enabled WHEN NOT MATCHED THEN INSERT (USERNAME, DISPLAY_NAME, ENABLED) VALUES (source.username, source.displayName, :insert_enabled)',
      bindings: {
        source_username: 'ada',
        source_displayName: 'Ada Lovelace',
        update_enabled: true,
        insert_enabled: true,
      },
    })
  })

  it('accumulates result types across chained select calls', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.number('ID').notNull(),
      username: t.string('USERNAME').notNull(),
      email: t.string('EMAIL'),
    }))

    const query = odbQuery().selectFrom(users).select(users.id).select(users.username)

    expect(query.toSQL()).toBe('SELECT ID, USERNAME FROM APP_USERS')
    expectTypeOf(query).toExtend<
      SelectQuery<{
        id: number
        username: string
      }>
    >()
  })

  it('rejects columns from tables outside the query scope', () => {
    const users = odbTable('APP_USERS', (t) => ({ id: t.number('USER_ID').notNull() }))
    const orders = odbTable('APP_ORDERS', (t) => ({
      orderDate: t.timestamp('ORDER_DATE').notNull(),
    }))

    // @ts-expect-error selected columns must belong to the FROM table
    odbQuery().selectFrom(users).select(orders.orderDate)
    // @ts-expect-error predicate columns must belong to the queried table
    odbQuery().selectFrom(users).where(orders.orderDate, '>', new Date())
    // @ts-expect-error ordering columns must belong to the queried table
    odbQuery().selectFrom(users).orderBy(orders.orderDate)
    // @ts-expect-error update predicates use columns from the updated table
    odbQuery().updateTable(users).where(orders.orderDate, '>', new Date())
    // @ts-expect-error delete predicates use columns from the deleted table
    odbQuery().deleteFrom(users).where(orders.orderDate, '>', new Date())
  })

  it('restricts convenience defaults to compatible column types', () => {
    const table = odbTable('DEFAULTS', (t) => ({
      id: t.guid('ID').defaultSysGuid(),
      created: t.timestamp('CREATED').defaultCurrentTimestamp(),
      observed: t.timestamp('OBSERVED').defaultSysTimestamp(),
      utc: t.timestamp('UTC_TIME').defaultUtcTimestamp(),
    }))

    expect(table.toSQLUp()).toContain('ID CHAR(32 CHAR) DEFAULT LOWER(SYS_GUID()) NOT NULL')
    expect(table.toSQLUp()).toContain('CREATED TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP')
    expect(table.toSQLUp()).toContain('OBSERVED TIMESTAMP(6) DEFAULT SYSTIMESTAMP')
    expect(table.toSQLUp()).toContain('UTC_TIME TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP)')

    expect(() =>
      odbTable('INVALID_DEFAULTS', (t) => ({
        // @ts-expect-error number defaults require number values
        invalidNumber: t.number('INVALID_NUMBER').default('0'),
        // @ts-expect-error SYS_GUID is only valid for GUID columns
        id: t.number('ID').defaultSysGuid(),
        // @ts-expect-error CURRENT_TIMESTAMP is only valid for date/timestamp columns
        flag: t.boolean('FLAG').defaultCurrentTimestamp(),
        // @ts-expect-error SYSTIMESTAMP is only valid for date/timestamp columns
        count: t.number('COUNT').defaultSysTimestamp(),
        // @ts-expect-error UTC instant defaults require timestamp columns
        day: t.date('DAY').defaultUtcTimestamp(),
      })),
    ).toThrow('Number column defaults must be finite numbers.')
  })
})
