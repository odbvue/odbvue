import { describe, expect, expectTypeOf, it } from 'vitest'
import type { MigrationApplicationArtifact, MigrationSqlArtifact } from '../../src/migration.js'
import { odbQuery } from '../../src/query/index.js'
import {
  cond,
  expr,
  odbLiteral,
  Param,
  plsqlCall,
  PlsqlStatement,
  type PlsqlBooleanExpression,
  type PlsqlExpression,
} from '../../src/schema/attribute.js'
import {
  compileApplicationEndpoints,
  defineService,
  emitApplicationSql,
  odbBlock,
  odbBlockStatement,
  odbPackage,
  odbType,
  Procedure,
  ProcedureBody,
} from '../../src/schema/package.js'
import { odbTable } from '../../src/schema/table.js'

describe('odbBlock', () => {
  it('renders empty blocks with the SQL*Plus terminator', () => {
    expect(odbBlock(() => {})).toBe('BEGIN\n  NULL;\nEND;\n/')
  })

  it('builds embeddable blocks with explicit variable prefixes and calls', () => {
    const block = odbBlockStatement((body) => {
      const { result } = body.variables({ result: odbType.string(20) }, { prefix: 'v' })
      body.set(result, "O'Brien")
      body.call(plsqlCall('example.save', result, true, 42, null, odbLiteral("O'Brien")))
      body.call(plsqlCall('example.finish'))
    })
    expect(block.toSQL()).toBe(
      "DECLARE\n  v_result VARCHAR2(20);\nBEGIN\n  v_result := 'O''Brien';\n  example.save(v_result, TRUE, 42, NULL, 'O''Brien');\n  example.finish;\nEND",
    )
    expect(() => plsqlCall('example.save; COMMIT')).toThrow('invalid procedure name')
    expect(() => plsqlCall('example.save', NaN)).toThrow('numeric arguments must be finite')
    expect(plsqlCall('example.save', 42).inSchema('APP').toSQL()).toBe('APP.example.save(42)')
    expect(() => plsqlCall('example.save').inSchema('APP;DROP')).toThrow()
    expect(() => odbBlockStatement((body) => body.variables({}, { prefix: 'bad name' }))).toThrow(
      'invalid name prefix',
    )
  })

  it('shares typed declarations, queries, nested handlers and transaction statements with packages', () => {
    const users = odbTable('users', (t) => ({ id: t.string(32).primaryKey() }))
    const sql = odbBlock((body) => {
      const { userId } = body.variables({ userId: users.id })
      body.savepoint('before_seed')
      body.query(odbQuery().selectFrom(users).select(users.id).into(userId))
      body.block((inner) => {
        inner.set(userId, odbLiteral("O'Brien"))
        inner.when('NO_DATA_FOUND', (handler) => handler.rollback('before_seed'))
      })
      body.when('OTHERS', (handler) => {
        handler.rollback()
        handler.raise()
      })
    })
    expect(sql).toContain('DECLARE\n  l_user_id users.id%TYPE')
    expect(sql).toContain('SAVEPOINT before_seed;')
    expect(sql).toContain('SELECT id INTO l_user_id FROM users;')
    expect(sql).toContain("l_user_id := 'O''Brien';")
    expect(sql).toContain('ROLLBACK TO before_seed;')
    expect(sql).toMatch(/EXCEPTION\n  WHEN OTHERS THEN\n    ROLLBACK;\n    RAISE;/)
    expect(sql).toMatch(/END;\n\/$/)
  })

  it.each(['', 'bad name', 'bad; COMMIT', 'a'.repeat(129)])(
    'rejects invalid savepoint identifiers: %s',
    (name) => {
      expect(() => odbBlock((body) => body.savepoint(name))).toThrow('Savepoint name')
      expect(() => odbBlock((body) => body.rollback(name))).toThrow('Savepoint name')
    },
  )
})

describe('odbPackage member typing', () => {
  it('invokes a declared procedure locally without assembling a call string', () => {
    const pkg = odbPackage('example', (builder) => {
      const log = builder.proc('write_log', { in: { message: odbType.string() } }, () => {})
      const run = builder.proc('run', {}, ({ body }) => {
        const call = log.invoke(odbLiteral("O'Brien"))
        expectTypeOf(call).toEqualTypeOf<PlsqlStatement>()
        body.call(call)
      })
      return { log, run }
    })
    expect(pkg.toSQLUp()).toContain("write_log('O''Brien');")
    expect(pkg.toSQLUp()).not.toContain("example.write_log('O''Brien');")
    expect(pkg.log(odbLiteral('external')).toSQL()).toBe("example.write_log('external')")
  })

  it('generates dynamic blocks with scoped declarations and ordered IN, OUT and IN OUT binds', () => {
    const pkg = odbPackage('dynamic_example', (p) => ({
      run: p.proc(
        'run',
        {
          in: { input: odbType.string() },
          out: { output: odbType.string() },
          inOut: { counter: odbType.number() },
        },
        ({ params: { input, output, counter }, body }) => {
          body.executeImmediate(
            (dynamic) => {
              const { value } = dynamic.variables({ value: odbType.string(128) })
              dynamic.set(value, new Param(':input', 'VARCHAR2'))
              dynamic.set(new Param(':output', 'VARCHAR2'), value)
              dynamic.set(new Param(':counter', 'NUMBER'), odbLiteral(1))
              dynamic.when('NO_DATA_FOUND', (handler) => handler.invalid('DYNAMIC_NOT_FOUND'))
            },
            [
              { direction: 'IN', value: input },
              { direction: 'OUT', value: output },
              { direction: 'IN OUT', value: counter },
            ],
          )
        },
      ),
    }))
    const sql = pkg.toSQLUp()
    expect(sql).toContain(
      "EXECUTE IMMEDIATE 'DECLARE\n  l_value VARCHAR2(128);\nBEGIN\n  l_value := :input;\n  :output := l_value;\n  :counter := 1;",
    )
    expect(sql).toContain("''ODB_ERROR|VALIDATION_ERROR|DYNAMIC_NOT_FOUND''")
    expect(sql).toContain("END;' USING IN p_input, OUT p_output, IN OUT p_counter;")
    expect(sql.indexOf('l_value VARCHAR2(128)')).toBeGreaterThan(sql.indexOf('EXECUTE IMMEDIATE'))
  })

  it('generates empty dynamic blocks without DECLARE or USING clauses', () => {
    const body = new ProcedureBody()
    body.executeImmediate(() => {})
    expect(body.toNode().statements).toEqual([
      {
        kind: 'call',
        sql: "EXECUTE IMMEDIATE 'BEGIN\n  NULL;\nEND;'",
      },
    ])
  })

  it('exposes typed package member invokers and rejects unknown members', () => {
    const settings = odbPackage('PCK_SETTINGS', (p) => ({
      getValue: p.func('GET_VALUE', odbType.string(), (fn) => {
        fn.parameters({ in: { key: odbType.string() } })
      }),
      setValue: p.proc(
        'SET_VALUE',
        { in: { key: odbType.string(), value: odbType.string() } },
        () => {},
      ),
    }))

    const value = settings.getValue(odbLiteral('APP_VERSION'))
    expect(value.toSQL()).toBe("PCK_SETTINGS.GET_VALUE('APP_VERSION')")
    expectTypeOf(value).toEqualTypeOf<PlsqlExpression<'VARCHAR2'>>()

    const viaCall = settings.call('getValue', odbLiteral('APP_VERSION'))
    expectTypeOf(viaCall).toEqualTypeOf<PlsqlExpression<'VARCHAR2'>>()

    // @ts-expect-error unknown members should not be accepted
    expect(() => settings.call('does_not_exist', odbLiteral('APP_VERSION'))).toThrow()

    // @ts-expect-error invalid argument types should be rejected
    settings.getValue(123)
  })

  it('renders procedure members as typed call statements', () => {
    const settings = odbPackage('PCK_SETTINGS', (p) => ({
      getValue: p.func('GET_VALUE', odbType.string(), (fn) => {
        fn.parameters({ in: { key: odbType.string() } })
      }),
      setValue: p.proc('SET_VALUE', { in: { key: odbType.string() } }, () => {}),
    }))

    const statement = settings.setValue(odbLiteral('APP_VERSION'))
    expect(statement.toSQL()).toBe("PCK_SETTINGS.SET_VALUE('APP_VERSION')")
    expectTypeOf(statement).toEqualTypeOf<PlsqlStatement>()
  })

  it('is compatible with migration artifact interfaces', () => {
    const settings = odbPackage('PCK_SETTINGS', (p) => ({
      getValue: p.func('GET_VALUE', odbType.string(), (fn) => {
        fn.parameters({ in: { key: odbType.string() } })
      }),
    }))

    const sqlArtifact: MigrationSqlArtifact = settings
    const applicationArtifact: MigrationApplicationArtifact = settings

    expectTypeOf(sqlArtifact.toSQLUp()).toEqualTypeOf<string>()
    expectTypeOf(applicationArtifact.application()).toEqualTypeOf<
      ReturnType<typeof settings.application>
    >()
  })
})

describe('Procedure ORDS contracts', () => {
  it('binds a named BLOB body directly without JSON parsing', () => {
    const pkg = odbPackage('PCK_API', (p) => {
      const upload = p.proc(
        'UPLOAD',
        { in: { content: odbType.blob(), fileName: odbType.string() } },
        () => {},
      )
      defineService(upload, {
        auth: 'authenticated',
        method: 'POST',
        path: '/files',
        body: { content: upload.parameters.content },
        query: { fileName: upload.parameters.fileName },
      })
      return { upload }
    })
    const sql = compileApplicationEndpoints(pkg.application())[0]!.toSQLUp()
    expect(sql).toContain('v_binary_body BLOB := :body')
    expect(sql).toContain('p_content => v_binary_body')
    expect(sql).toContain('DBMS_LOB.CREATETEMPORARY(v_binary_body, TRUE, DBMS_LOB.CALL)')
    expect(sql).toContain('p_file_name => :fileName')
    expect(sql).toContain('odb_auth.require_user')
    expect(sql).not.toContain(':body_text')
    expect(sql).not.toContain('JSON_VALUE')
  })

  it('declares a procedure with proc() and direct typed service bindings', () => {
    const pkg = odbPackage('PCK_API', (p) => {
      const login = p.proc(
        'LOGIN',
        {
          in: { username: odbType.string() },
          out: { token: odbType.string() },
        },
        ({ params, body }) => body.set(params.token, params.username),
      )
      defineService(login, {
        auth: 'anonymous',
        method: 'POST',
        path: '/login',
        body: { username: login.parameters.username },
        response: { token: login.parameters.token },
      })
      return { login }
    })

    expect(pkg.application().procedures[0].service?.params?.body?.username.name).toBe('p_username')
    expect(pkg.toSQLUp()).toContain(
      'PROCEDURE LOGIN(p_username IN VARCHAR2, p_token OUT VARCHAR2);',
    )
  })

  it('inherits a package base path while allowing service overrides', () => {
    const pkg = odbPackage('PCK_AUTH', { basePath: '/auth' }, (p) => {
      const login = p.proc('LOGIN', { in: { username: odbType.string() } }, () => {})
      defineService(login, {
        auth: 'anonymous',
        method: 'POST',
        path: '/login',
        body: { username: login.parameters.username },
      })

      const health = p.proc('HEALTH', {}, () => {})
      defineService(health, {
        auth: 'anonymous',
        method: 'GET',
        path: '/health',
        basePath: '/internal',
      })
    })

    expect(pkg.application().procedures.map((procedure) => procedure.service?.basePath)).toEqual([
      'auth/',
      'internal/',
    ])
  })

  it('binds a procedure through direct parameter references', () => {
    const pkg = odbPackage('PCK_API', (p) => {
      const login = p.proc(
        'LOGIN',
        { in: { username: odbType.string() }, out: { token: odbType.string() } },
        ({ params, body }) => body.set(params.token, 'issued'),
      )
      defineService(login, {
        auth: 'anonymous',
        method: 'POST',
        path: '/login',
        body: { username: login.parameters.username },
        response: { token: login.parameters.token },
      })
      return { login }
    })

    expect(pkg.application().procedures[0].service?.params?.body?.username.name).toBe('p_username')
  })

  it('requires every parameter to have one direction-compatible binding', () => {
    expect(() =>
      odbPackage('PCK_API', (p) => {
        const login = p.proc(
          'LOGIN',
          { in: { username: odbType.string() }, out: { token: odbType.string() } },
          () => {},
        )
        defineService(login, {
          auth: 'anonymous',
          method: 'POST',
          path: '/login',
          body: { username: login.parameters.username },
        })
      }),
    ).toThrow('parameter p_token is not bound')
  })

  it('accepts complete route, request, and response bindings', () => {
    expect(() =>
      odbPackage('PCK_API', (p) => {
        const getUser = p.proc(
          'GET_USER',
          { in: { userId: odbType.string() }, out: { result: odbType.string() } },
          () => {},
        )
        defineService(getUser, {
          auth: 'anonymous',
          method: 'GET',
          path: '/users/:id',
          uri: { id: getUser.parameters.userId },
          response: { result: getUser.parameters.result },
        })
      }),
    ).not.toThrow()
  })
})

describe('private package members', () => {
  it('emits typed session variables only in the package body', () => {
    const pkg = odbPackage('PCK_CACHE', (p) => {
      const key = p.privateVariable('g_key', odbType.raw(32))
      p.privateVariable('g_uri', odbType.string(2000))
      p.func('KEY_VALUE', odbType.raw(32), (fn) =>
        fn.body((body) => {
          body.set(key, null)
          body.return(key)
        }),
      )
    })
    const sql = pkg.toSQLUp()
    const bodyStart = sql.indexOf('CREATE OR REPLACE PACKAGE BODY')
    expect(sql.slice(0, bodyStart)).not.toContain('g_key')
    expect(sql.slice(bodyStart)).toContain('g_key RAW(32);')
    expect(sql.slice(bodyStart)).toContain('g_uri VARCHAR2(2000);')
    expect(sql).toContain('g_key := NULL;')
    expect(sql).toContain('RETURN g_key;')
    expect(pkg.application().privateVariables).toHaveLength(2)
  })

  it('emits private members in the body and supports local typed calls', () => {
    const pkg = odbPackage('PCK_PRIVATE', (p) => {
      const normalize = p.privateFunc('NORMALIZE', odbType.string(), (fn) => {
        const { value } = fn.parameters({ in: { value: odbType.string() } })
        fn.body((body) => body.return(value))
      })
      p.func('PUBLIC_VALUE', odbType.string(), (fn) => {
        fn.body((body) => body.return(normalize.invoke(odbLiteral('value'))))
      })
    })

    const sql = pkg.toSQLUp()
    expect(sql).not.toContain('FUNCTION NORMALIZE(p_value IN VARCHAR2);')
    expect(sql).toContain('FUNCTION NORMALIZE(p_value IN VARCHAR2) RETURN VARCHAR2 IS')
    expect(sql).toContain("RETURN NORMALIZE('value');")
  })

  it('emits private constants from required escaped substitutions', () => {
    const pkg = odbPackage('PCK_PRIVATE', (p) => {
      const secret = p.privateConstant('c_secret', odbType.string(), 'secret')
      p.func('PUBLIC_VALUE', odbType.string(), (fn) => fn.body((body) => body.return(secret)))
    })

    expect(() => pkg.toSQLUp()).toThrow('missing substitution secret')
    const sql = pkg.toSQLUp({ substitutions: { secret: "don's secret" } })
    expect(sql).toContain("c_secret CONSTANT VARCHAR2(32767) := 'don''s secret';")
    expect(sql).not.toContain('c_secret CONSTANT VARCHAR2(32767);')
    expect(sql).toContain('RETURN c_secret;')
  })
})

describe('function parameters', () => {
  it('derives named IN parameter names and column anchored types', () => {
    const users = odbTable('APP_USERS', (t) => ({ id: t.guid().primaryKey() }))
    const pkg = odbPackage('PCK_USERS', (p) => {
      p.func('GET_USER', odbType.string(), (fn) => {
        const { userId, name } = fn.parameters({
          in: { userId: users.id, name: odbType.string(128) },
        })
        expect(userId.name).toBe('p_user_id')
        expect(name.name).toBe('p_name')
        fn.body((body) => body.return(name))
      })
    })

    expect(pkg.toSQLUp()).toContain(
      'FUNCTION GET_USER(p_user_id IN APP_USERS.id%TYPE, p_name IN VARCHAR2) RETURN VARCHAR2;',
    )
  })

  it('has an explicit escape hatch for database-specific types', () => {
    const pkg = odbPackage('PCK_USERS', (p) => {
      p.func('NORMALIZE', odbType.custom('APP_USER_ID'), (fn) => {
        fn.parameters({ in: { userId: odbType.custom('APP_USER_ID') } })
      })
    })

    expect(pkg.toSQLUp()).toContain(
      'FUNCTION NORMALIZE(p_user_id IN APP_USER_ID) RETURN APP_USER_ID;',
    )
  })
})

describe('ProcedureBody control flow and exceptions', () => {
  const bodyLines = (build: (proc: import('../../src/schema/package.js').Procedure) => void) => {
    const procedure = new Procedure('DO_IT')
    build(procedure)
    return emitApplicationSql({
      kind: 'package',
      name: 'PCK_TEST',
      procedures: [procedure.toNode()],
      functions: [],
    })
  }

  it('renders typed, composable conditions and value expressions', () => {
    const body = new ProcedureBody()
    const { hash, userId, startedAt } = body.variables({
      hash: odbType.string(128),
      userId: odbType.guid(),
      startedAt: odbType.timestamp(),
    })
    const validHash = cond.regexpLike(hash, "^a'b$")

    expect(validHash.toSQL()).toBe("REGEXP_LIKE(l_hash, '^a''b$')")
    expect(validHash.not().or(cond.isNull(userId)).toSQL()).toBe(
      "(NOT (REGEXP_LIKE(l_hash, '^a''b$')) OR l_user_id IS NULL)",
    )
    expect(expr.add(startedAt, expr.interval(60, 'SECOND')).toSQL()).toBe(
      "l_started_at + NUMTODSINTERVAL(60, 'SECOND')",
    )
    expect(expr.jsonObject({ subject: userId, active: true }).toSQL()).toBe(
      "JSON_OBJECT('subject' VALUE l_user_id, 'active' VALUE TRUE RETURNING CLOB)",
    )
    expectTypeOf(validHash).toEqualTypeOf<PlsqlBooleanExpression>()
  })

  it('marks only selected JSON object fields as JSON and preserves scalar escaping', () => {
    const object = expr.jsonObject(
      {
        flag: odbLiteral('true'),
        roles: new Param('p_roles', 'CLOB'),
        name: "O'Brien",
        missing: null,
      },
      'CLOB',
      { formatJson: ['flag', 'roles'] },
    )
    expectTypeOf(object).toEqualTypeOf<PlsqlExpression<'CLOB'>>()
    expect(object.toSQL()).toBe(
      "JSON_OBJECT('flag' VALUE 'true' FORMAT JSON, 'roles' VALUE p_roles FORMAT JSON, 'name' VALUE 'O''Brien', 'missing' VALUE NULL RETURNING CLOB)",
    )
    expect(expr.jsonObject({ flag: false }, 'VARCHAR2', { formatJson: [] }).toSQL()).toBe(
      "JSON_OBJECT('flag' VALUE FALSE RETURNING VARCHAR2)",
    )
    expect(() => expr.jsonObject({ flag: true }, 'CLOB', { formatJson: ['missing'] })).toThrow(
      'unknown FORMAT JSON key: missing',
    )
  })

  it('renders JSON object aggregation with expressions and escaped values', () => {
    const aggregate = expr.jsonObjectAgg(new Param('p_key', 'VARCHAR2'), "O'Brien")
    expectTypeOf(aggregate).toEqualTypeOf<PlsqlExpression<'CLOB'>>()
    expect(aggregate.toSQL()).toBe("JSON_OBJECTAGG(KEY p_key VALUE 'O''Brien' RETURNING CLOB)")
  })

  it('emits an IF/ELSE block with nested statements', () => {
    const sql = bodyLines((proc) => {
      const { result } = proc.parameters({ out: { result: odbType.string() } })
      proc.body((body) => {
        const { status } = body.variables({ status: odbType.integer() })
        body.ifThen(
          cond.eq(status, 200),
          (t) => t.set(result, 'ok'),
          (e) => e.set(result, 'fail'),
        )
      })
    })

    expect(sql).toContain('IF l_status = 200 THEN')
    expect(sql).toContain("      p_result := 'ok';")
    expect(sql).toContain('    ELSE')
    expect(sql).toContain("      p_result := 'fail';")
    expect(sql).toContain('    END IF;')
  })

  it('emits parameter defaults, nested blocks, and query loops', () => {
    const sql = bodyLines((proc) => {
      proc.parameters({
        in: { data: { ...odbType.clob(), default: 'NULL' } },
      })
      proc.body((body) => {
        body.block((inner) => {
          inner.null()
          inner.whenOthers((handler) => handler.null())
        })
        body.forQuery('rec', 'SELECT id FROM dual', (_rec, loop) => loop.null())
      })
    })

    expect(sql).toContain('PROCEDURE DO_IT(p_data IN CLOB DEFAULT NULL) IS')
    expect(sql).toContain('BEGIN')
    expect(sql).toContain('WHEN OTHERS THEN')
    expect(sql).toContain('FOR rec IN (SELECT id FROM dual) LOOP')
  })

  it('emits ELSIF, WHILE, CASE, and local subprograms', () => {
    const sql = bodyLines((proc) => {
      const { result } = proc.parameters({ out: { result: odbType.string() } })
      proc.body((body) => {
        const { count } = body.variables({ count: odbType.integer() })
        const normalize = body.localFunc('NORMALIZE', odbType.string(), (fn) => {
          const { value } = fn.parameters({ in: { value: odbType.string() } })
          fn.body((local) => local.return(value))
        })
        const reset = body.localProc('RESET', (local) =>
          local.body((nested) => nested.set(count, 0)),
        )
        body
          .ifThen(cond.eq(count, 0), (then) => then.set(result, 'empty'))
          .elsif(cond.lt(count, 3), (then) => then.set(result, 'small'))
        body.while(cond.lt(count, 10), (loop) => loop.set(count, 10))
        body.case((cases) =>
          cases
            .when(cond.eq(count, 10), (branch) => branch.set(result, normalize.invoke(result)))
            .else((branch) => branch.call(reset.invoke())),
        )
      })
    })

    expect(sql).toContain('FUNCTION NORMALIZE(p_value IN VARCHAR2) RETURN VARCHAR2 IS')
    expect(sql).toContain('PROCEDURE RESET IS')
    expect(sql).toContain('ELSIF l_count < 3 THEN')
    expect(sql).toContain('WHILE l_count < 10 LOOP')
    expect(sql).toContain('CASE')
    expect(sql).toContain('WHEN l_count = 10 THEN')
    expect(sql).toContain('END CASE;')
    expect(sql).toContain('RESET();')
  })

  describe('typed package declarations', () => {
    it('emits inline constants, subtypes, literal defaults, and initialized record handles', () => {
      const pkg = odbPackage('typed_declarations', (p) => {
        const flag = p.subtype('flag', odbType.integer(), [0, 1])
        const crlf = p.privateConstant('c_crlf', odbType.string(2), {
          value: expr.concat(
            expr.call('VARCHAR2', 'CHR', odbLiteral(13)),
            expr.call('VARCHAR2', 'CHR', odbLiteral(10)),
          ),
        })
        return {
          run: p.proc(
            'run',
            {
              in: {
                enabled: { ...flag, default: odbLiteral(1) },
                name: { ...odbType.string(), default: odbLiteral("a'b") },
              },
            },
            ({ body }) => {
              const { conn, ready, text } = body.variables({
                conn: odbType.custom('UTL_SMTP.CONNECTION'),
                ready: odbType.boolean(),
                text: odbType.string(),
              })
              ready.initialize(false)
              body.set(
                conn.field('private_tcp_con', 'UTL_TCP.CONNECTION'),
                conn.field('private_tcp_con', 'UTL_TCP.CONNECTION'),
              )
              body.set(text, crlf)
            },
          ),
        }
      })
      const sql = pkg.toSQLUp()
      expect(sql).toContain('SUBTYPE flag IS PLS_INTEGER RANGE 0..1;')
      expect(sql).toContain("p_enabled IN flag DEFAULT 1, p_name IN VARCHAR2 DEFAULT 'a''b'")
      expect(sql).toContain('l_ready BOOLEAN := FALSE;')
      expect(sql).toContain('l_conn.private_tcp_con := l_conn.private_tcp_con;')
      expect(pkg.application().privateConstants?.[0].value).toBe('CHR(13) || CHR(10)')
      expect(JSON.stringify(pkg.application())).not.toContain('"kind":"raw"')
    })

    it('emits forward declarations before private and local procedures that call functions', () => {
      const pkg = odbPackage('forward_declarations', (p) => {
        const normalize = p.privateFunc('normalize', odbType.string(), (fn) =>
          fn.body((body) => body.return(odbLiteral('ok'))),
        )
        const consume = p.privateProc('consume', (proc) =>
          proc.body((body) => {
            const { value } = body.variables({ value: odbType.string() })
            body.set(value, normalize.invoke())
          }),
        )
        return {
          run: p.proc('run', {}, ({ body }) => {
            const local = body.localFunc('local_value', odbType.string(), (fn) =>
              fn.body((nested) => nested.return(odbLiteral('ok'))),
            )
            const write = body.localProc('write_value', (proc) =>
              proc.body((nested) => {
                const { value } = nested.variables({ value: odbType.string() })
                nested.set(value, local.invoke())
              }),
            )
            body.call(consume.invoke())
            body.call(write.invoke())
          }),
        }
      })
      const sql = pkg.toSQLUp()
      expect(sql.indexOf('FUNCTION normalize RETURN VARCHAR2;')).toBeLessThan(
        sql.indexOf('PROCEDURE consume IS'),
      )
      expect(sql.indexOf('FUNCTION local_value RETURN VARCHAR2;')).toBeLessThan(
        sql.indexOf('PROCEDURE write_value IS'),
      )
      expect(sql).not.toContain('PROCEDURE run()')
    })

    it('emits custom exception declarations, rollback, and rethrow without raw statements', () => {
      const pkg = odbPackage('typed_exceptions', (p) => ({
        run: p
          .proc('run', {}, ({ body }) => {
            const busy = body.exception('e_busy', -54)
            body.block((lock) => {
              lock.raise(busy)
              lock.when(busy, (handler) => handler.conflict('BUSY'))
            })
            body.whenOthers((handler) => {
              handler.rollback()
              handler.raise()
            })
          })
          .autonomous(),
      }))
      const sql = pkg.toSQLUp()
      expect(sql).toContain('PRAGMA AUTONOMOUS_TRANSACTION;')
      expect(sql).toContain('e_busy EXCEPTION;')
      expect(sql).toContain('PRAGMA EXCEPTION_INIT(e_busy, -54);')
      expect(sql).toContain('WHEN e_busy THEN')
      expect(sql).toContain('RAISE e_busy;')
      expect(sql).toContain("raise_application_error(-20998, 'ODB_ERROR|CONFLICT|BUSY');")
      expect(sql).toMatch(/ROLLBACK;\s+RAISE;/)
      expect(JSON.stringify(pkg.application())).not.toContain('"kind":"raw"')
    })

    it('rejects invalid declaration names, ranges, duplicate exceptions, and error numbers', () => {
      const pkg = odbPackage('invalid_declarations')
      const body = new ProcedureBody()
      expect(() => pkg.subtype('flag;', odbType.integer())).toThrow('invalid subtype name')
      expect(() => pkg.subtype('flag', odbType.integer(), [1, 0])).toThrow('ordered integer bounds')
      expect(() => body.exception('e_busy;', -54)).toThrow('invalid exception name')
      expect(() => body.exception('e_busy', 54)).toThrow('negative Oracle error number')
      body.exception('e_busy', -54)
      expect(() => body.exception('E_BUSY', -54)).toThrow('duplicate exception')
      expect(() => body.raiseApplicationError(-54, odbLiteral('bad'))).toThrow(
        'between -20999 and -20000',
      )
      const { conn } = body.variables({ conn: odbType.custom('UTL_SMTP.CONNECTION') })
      expect(() => conn.field('bad.field', 'VARCHAR2')).toThrow('invalid record field')
    })

    it('bounds and validates structured validation details before generating SQL', () => {
      const body = new ProcedureBody()
      body.invalid('VALUE_INVALID', [
        { field: 'value', code: 'VALIDATION_MIN', params: { min: 60 } },
      ])
      const pkg = odbPackage('test_errors', (p) => ({
        run: p.proc('run', {}, ({ body: target }) =>
          target.invalid('VALUE_INVALID', [
            { field: 'value', code: 'VALIDATION_MIN', params: { min: 60 } },
          ]),
        ),
      }))
      expect(pkg.toSQLUp()).toContain(
        '{"errors":[{"field":"value","code":"VALIDATION_MIN","params":{"min":60}}]}',
      )
      expect(() => body.invalid('BAD', [{ field: 'bad\nfield', code: 'VALIDATION_BAD' }])).toThrow(
        'Invalid field',
      )
      expect(() =>
        body.invalid('BAD', [
          { field: 'value', code: 'VALIDATION_BAD', params: { min: Infinity } },
        ]),
      ).toThrow('finite')
      expect(() =>
        body.invalid('BAD', [
          { field: 'value', code: 'VALIDATION_BAD', params: { text: 'x'.repeat(400) } },
        ]),
      ).toThrow('400 bytes')
      expect(() =>
        body.raiseError('CONFLICT', 'BAD', [{ field: 'value', code: 'VALIDATION_BAD' }]),
      ).toThrow('validation')
    })
  })

  it('derives named input parameter names and column anchored types', () => {
    const users = odbTable('APP_USERS', (t) => ({
      username: t.string('USERNAME').notNull(),
    }))
    const sql = bodyLines((proc) => {
      const { username, retryCount, enabled } = proc.parameters({
        in: {
          username: users.username,
          retryCount: odbType.number(),
          enabled: odbType.boolean(),
        },
      })
      expect(username.name).toBe('p_username')
      expect(retryCount.name).toBe('p_retry_count')
      expect(enabled.name).toBe('p_enabled')
    })

    expect(sql).toContain(
      'PROCEDURE DO_IT(p_username IN APP_USERS.USERNAME%TYPE, p_retry_count IN NUMBER, p_enabled IN BOOLEAN);',
    )
  })

  it('derives local names and types from columns and descriptors', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.guid().primaryKey(),
      tokenVersion: t.number().notNull(),
    }))
    const sql = bodyLines((proc) => {
      proc.body((body) => {
        const { userId, tokenVersion, refreshToken } = body.variables({
          userId: users.id,
          tokenVersion: users.tokenVersion,
          refreshToken: odbType.string(128),
        })
        expect(userId.name).toBe('l_user_id')
        expect(tokenVersion.name).toBe('l_token_version')
        expect(refreshToken.name).toBe('l_refresh_token')
      })
    })

    expect(sql).toContain('    l_user_id APP_USERS.id%TYPE;')
    expect(sql).toContain('    l_token_version APP_USERS.token_version%TYPE;')
    expect(sql).toContain('    l_refresh_token VARCHAR2(128);')
  })

  it('derives IN, OUT, and IN OUT parameters from named definitions', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.guid().primaryKey(),
    }))
    const sql = bodyLines((proc) => {
      const { userId, result, retryCount } = proc.parameters({
        in: { userId: users.id },
        out: { result: odbType.string(200) },
        inOut: { retryCount: odbType.number() },
      })
      expect(userId.name).toBe('p_user_id')
      expect(result.name).toBe('p_result')
      expect(retryCount.name).toBe('p_retry_count')
    })

    expect(sql).toContain(
      'PROCEDURE DO_IT(p_user_id IN APP_USERS.id%TYPE, p_result OUT VARCHAR2, p_retry_count IN OUT NUMBER);',
    )
  })

  it('emits an IF block without an ELSE branch', () => {
    const sql = bodyLines((proc) => {
      proc.body((body) => {
        const { uuid } = body.variables({ uuid: odbType.string() })
        body.ifThen(cond.isNotNull(uuid), (t) => t.auditInfo('logged in'))
      })
    })

    expect(sql).toContain('IF l_uuid IS NOT NULL THEN')
    expect(sql).not.toContain('ELSE')
    expect(sql).toContain('END IF;')
  })

  it('emits a typed FOR range with its implicit index', () => {
    const sql = bodyLines((proc) => {
      proc.body((body) => {
        const { total, limit } = body.variables({
          total: odbType.integer(),
          limit: odbType.integer(),
        })
        body.forRange('attempt', 2, limit, (attempt, loop) => {
          expect(attempt.name).toBe('l_attempt')
          loop.set(total, attempt)
        })
      })
    })

    expect(sql).toContain('FOR l_attempt IN 2..l_limit LOOP')
    expect(sql).toContain('l_total := l_attempt;')
    expect(sql).not.toContain('l_attempt PLS_INTEGER;')
    expect(sql).toContain('END LOOP;')
  })

  it('emits typed procedure-call statements', () => {
    const sql = bodyLines((proc) => {
      proc.body((body) => body.call(new PlsqlStatement('pck_job.run(p_id)')))
    })

    expect(sql).toContain('pck_job.run(p_id);')
  })

  it('rejects range indices that shadow existing, hoisted, or subsequently declared locals', () => {
    const existing = new ProcedureBody()
    existing.variables({ chunk: odbType.string() })
    expect(() => existing.forRange('chunk', 1, 2, () => {})).toThrow(
      'loop index l_chunk conflicts with a local variable',
    )

    const hoisted = new ProcedureBody()
    expect(() =>
      hoisted.forRange('chunk', 1, 2, (_index, loop) =>
        loop.variables({ chunk: odbType.string() }),
      ),
    ).toThrow('loop index l_chunk conflicts with a local variable')

    const later = new ProcedureBody()
    later.block((nested) => nested.forRange('chunk', 1, 2, (_index, loop) => loop.null()))
    later.variables({ chunk: odbType.string() })
    expect(() => later.toNode()).toThrow('loop index l_chunk conflicts with a local variable')
  })

  it('emits an EXCEPTION section with a WHEN OTHERS handler', () => {
    const sql = bodyLines((proc) => {
      const { result } = proc.parameters({ out: { result: odbType.string() } })
      proc.body((body) => body.set(result, 'ok').whenOthers((h) => h.set(result, 'error')))
    })

    expect(sql).toContain('  EXCEPTION')
    expect(sql).toContain('    WHEN OTHERS THEN')
    expect(sql).toContain("      p_result := 'error';")
  })

  it('emits autonomous transaction procedures and commits', () => {
    const sql = bodyLines((proc) => proc.autonomous().body((body) => body.commit()))

    expect(sql).toContain('PRAGMA AUTONOMOUS_TRANSACTION;')
    expect(sql).toContain('COMMIT;')
  })

  it('hoists locals declared inside nested blocks to the enclosing body', () => {
    const sql = bodyLines((proc) => {
      proc.body((body) => {
        const { one } = body.variables({ one: odbType.integer() })
        body.ifThen(cond.eq(one, 1), (t) => {
          const { inner } = t.variables({ inner: odbType.string(10) })
          t.set(inner, 'x')
        })
      })
    })

    expect(sql).toContain('    l_inner VARCHAR2(10);')
    expect(sql).toContain('      l_inner := ')
  })

  it('assigns compatible JavaScript literals with Oracle quoting', () => {
    const sql = bodyLines((proc) => {
      proc.body((body) => {
        const { text, count, enabled } = body.variables({
          text: odbType.string(10),
          count: odbType.integer(),
          enabled: odbType.boolean(),
        })
        body.set(text, "Ada's version")
        body.set(count, 2)
        body.set(enabled, true)
        body.set(text, null)

        // @ts-expect-error string literals cannot be assigned to integer targets
        body.set(count, 'two')
        // @ts-expect-error number literals cannot be assigned to boolean targets
        body.set(enabled, 1)
      })
    })

    expect(sql).toContain("l_text := 'Ada''s version';")
    expect(sql).toContain('l_count := 2;')
    expect(sql).toContain('l_enabled := TRUE;')
    expect(sql).toContain('l_text := NULL;')
  })

  it('emits a typed insert and preserves body chaining', () => {
    const users = odbTable('APP_USERS', (t) => ({
      username: t.string('USERNAME').notNull(),
      fullname: t.string('FULLNAME').notNull(),
      attempts: t.number('ATTEMPTS').notNull(),
    }))

    const sql = bodyLines((proc) => {
      const { username } = proc.parameters({ in: { username: users.username } })
      proc.body((body) =>
        body
          .insertInto(users, { username, fullname: 'Bootstrap Admin', attempts: 0 })
          .auditInfo('User created', { 'user.name': username }),
      )
    })

    expect(sql).toContain(
      "INSERT INTO APP_USERS (USERNAME, FULLNAME, ATTEMPTS) VALUES (p_username, 'Bootstrap Admin', 0);",
    )
    expect(sql).toContain(
      `odb_audit.info('User created', odb_audit.attributes('user.name', p_username));`,
    )
  })

  it('emits SELECT INTO for multiple query targets', () => {
    const users = odbTable('APP_USERS', (t) => ({
      id: t.number('ID').notNull(),
      username: t.string('USERNAME').notNull(),
    }))
    const sql = bodyLines((proc) => {
      const { userId, username } = proc.parameters({
        out: { userId: odbType.number(), username: odbType.string() },
      })
      proc.body((body) =>
        body.query(
          odbQuery().selectFrom(users).select([users.id, users.username]).into(userId, username),
        ),
      )
    })

    expect(sql).toContain('SELECT ID, USERNAME INTO p_user_id, p_username FROM APP_USERS;')
  })
})
