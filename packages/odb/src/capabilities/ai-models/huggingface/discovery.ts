import { cond, odbLiteral, plsqlExpr } from '../../../schema/attribute.js'
import { odbType, type PackageImpl, type Procedure } from '../../../schema/package.js'
import { odbDbmsLob, odbJson, odbOracle } from '../../../oracle/index.js'
import { odbQuery } from '../../../query/index.js'
import { aiHuggingFaceModels, aiHuggingFaceState } from '../tables.js'
import { defineHuggingFaceCollection } from './collection.js'
import { defineHuggingFaceCandidate } from './candidate.js'

export function defineHuggingFaceDiscovery(pkg: PackageImpl, request: Procedure) {
  const collection = defineHuggingFaceCollection(pkg, request)
  const candidate = defineHuggingFaceCandidate(pkg, request)
  const resolve = pkg.proc(
    'resolve_huggingface',
    {
      in: {
        repository: odbType.string(255),
        revision: odbType.string(40),
        path: odbType.string(255),
      },
      out: { manifest: odbType.clob(), valid: odbType.boolean() },
    },
    ({ params: { repository, revision, path, manifest, valid }, body }) => {
      const { resolved, files, entries, indexed, row, accepted, entry, entryPath } = body.variables(
        {
          resolved: odbType.string(40),
          files: odbJson.array,
          entries: odbJson.array,
          indexed: odbType.boolean(),
          row: odbJson.object,
          accepted: odbType.boolean(),
          entry: odbJson.object,
          entryPath: odbType.string(1000),
        },
      )
      body.set(valid, false)
      body.set(manifest, null)
      body.ifThen(cond.isNull(revision), (invalid) =>
        invalid.invalid('AI_HUGGINGFACE_REQUEST_INVALID'),
      )
      body.call(collection.invoke(repository, revision, resolved, files, entries, indexed))
      body.forRange(
        'entry_index',
        0,
        plsqlExpr.subtract(odbJson.getSize(entries), 1),
        (i, each) => {
          each.set(entry, odbJson.asObject(odbJson.get(entries, i)))
          each.ifThen(
            cond.eq(indexed, true),
            (index) =>
              index.set(
                entryPath,
                plsqlExpr.concat(
                  'models/',
                  odbJson.getString(entry, odbLiteral('folder')),
                  '/',
                  odbJson.getString(entry, odbLiteral('onnx_file')),
                ),
              ),
            (file) => file.set(entryPath, odbJson.getString(entry, odbLiteral('rfilename'))),
          )
          each.ifThen(cond.eq(entryPath, path), (matchingPath) => {
            matchingPath.call(
              candidate.invoke(repository, resolved, files, entry, indexed, row, accepted),
            )
            matchingPath.ifThen(cond.eq(accepted, true), (match) => {
              match.set(manifest, odbJson.toClob(row))
              match.set(valid, true)
              match.return()
            })
          })
        },
      )
    },
  )

  const search = pkg.proc(
    'search_huggingface',
    {
      in: {
        repositories: odbType.clob(),
        search: odbType.string(255),
        cursor: odbType.string(3000),
        limit: odbType.integer(),
      },
      out: { page: odbType.json() },
    },
    ({ params: { repositories, search: term, cursor, limit, page }, body }) => {
      const {
        sources,
        sourceIndex,
        entryIndex,
        cursorRevision,
        resolved,
        repository,
        files,
        entries,
        indexed,
        row,
        accepted,
        rows,
        result,
        pageLimit,
        entry,
        entryText,
      } = body.variables({
        sources: odbJson.array,
        sourceIndex: odbType.integer(),
        entryIndex: odbType.integer(),
        cursorRevision: odbType.string(40),
        resolved: odbType.string(40),
        repository: odbType.string(255),
        files: odbJson.array,
        entries: odbJson.array,
        indexed: odbType.boolean(),
        row: odbJson.object,
        accepted: odbType.boolean(),
        rows: odbJson.array,
        result: odbJson.object,
        pageLimit: odbType.integer(),
        entry: odbJson.object,
        entryText: odbType.string(2000),
      })
      body.set(pageLimit, plsqlExpr.cast<'PLS_INTEGER'>(odbOracle.nvl(limit, odbLiteral(5))))
      body.ifThen(
        cond.or([
          cond.lt(pageLimit, 1),
          cond.gt(pageLimit, 25),
          cond.and([
            cond.isNotNull(cursor),
            cond.not(cond.regexpLike(cursor, '^[0-9]{1,2}:[0-9]{1,5}:[0-9a-f]{40}$', 'c')),
          ]),
        ]),
        (invalid) => invalid.invalid('AI_HUGGINGFACE_CURSOR_INVALID'),
      )
      body.set(sources, odbJson.parseArray(repositories))
      body.ifThen(
        cond.or([cond.lt(odbJson.getSize(sources), 1), cond.gt(odbJson.getSize(sources), 20)]),
        (invalid) =>
          invalid.raiseApplicationError(
            -20001,
            odbLiteral('Configure Hugging Face collections with ov ss'),
          ),
      )
      body.set(sourceIndex, 0)
      body.set(entryIndex, 0)
      body.set(cursorRevision, null)
      body.ifThen(cond.isNotNull(cursor), (resume) => {
        resume.set(
          sourceIndex,
          plsqlExpr.cast<'PLS_INTEGER'>(
            odbOracle.toNumber(odbOracle.regexpSubstr(cursor, odbLiteral('^[0-9]+'))),
          ),
        )
        resume.set(
          entryIndex,
          plsqlExpr.cast<'PLS_INTEGER'>(
            odbOracle.toNumber(
              odbOracle.regexpSubstr(cursor, odbLiteral('[0-9]+'), { position: 1, occurrence: 2 }),
            ),
          ),
        )
        resume.set(cursorRevision, odbOracle.regexpSubstr(cursor, odbLiteral('[0-9a-f]{40}$')))
        resume.ifThen(cond.gte(sourceIndex, odbJson.getSize(sources)), (invalid) =>
          invalid.invalid('AI_HUGGINGFACE_CURSOR_INVALID'),
        )
      })
      body.set(rows, odbJson.newArray())
      body.while(
        cond.and([
          cond.lt(sourceIndex, odbJson.getSize(sources)),
          cond.lt(odbJson.getSize(rows), pageLimit),
        ]),
        (source) => {
          source.set(repository, odbJson.getString(sources, sourceIndex))
          source.call(
            collection.invoke(repository, odbOracle.null(), resolved, files, entries, indexed),
          )
          source.ifThen(
            cond.and([cond.isNotNull(cursorRevision), cond.ne(cursorRevision, resolved)]),
            (changed) =>
              changed.raiseApplicationError(
                -20001,
                odbLiteral('Hugging Face collection changed; restart search'),
              ),
          )
          source.ifThen(cond.gt(entryIndex, odbJson.getSize(entries)), (invalid) =>
            invalid.invalid('AI_HUGGINGFACE_CURSOR_INVALID'),
          )
          source.set(cursorRevision, null)
          source.while(
            cond.and([
              cond.lt(entryIndex, odbJson.getSize(entries)),
              cond.lt(odbJson.getSize(rows), pageLimit),
            ]),
            (item) => {
              item.set(entry, odbJson.asObject(odbJson.get(entries, entryIndex)))
              item.set(entryText, odbJson.getString(entry, odbLiteral('rfilename')))
              item.ifThen(cond.eq(indexed, true), (index) =>
                index.set(
                  entryText,
                  plsqlExpr.concat(
                    odbJson.getString(entry, odbLiteral('title')),
                    ' ',
                    odbJson.getString(entry, odbLiteral('folder')),
                    ' ',
                    odbJson.getString(entry, odbLiteral('onnx_file')),
                    ' ',
                    odbJson.getString(entry, odbLiteral('upstream_repo')),
                  ),
                ),
              )
              item.set(accepted, false)
              item.ifThen(
                cond.or([
                  cond.isNull(term),
                  cond.gt(odbOracle.instr(odbOracle.lower(entryText), odbOracle.lower(term)), 0),
                ]),
                (matching) =>
                  matching.call(
                    candidate.invoke(repository, resolved, files, entry, indexed, row, accepted),
                  ),
              )
              item.set(entryIndex, plsqlExpr.add(entryIndex, 1))
              item.ifThen(cond.eq(accepted, true), (match) => match.call(odbJson.append(rows, row)))
            },
          )
          source.ifThen(
            cond.and([
              cond.gte(entryIndex, odbJson.getSize(entries)),
              cond.lt(odbJson.getSize(rows), pageLimit),
            ]),
            (next) => {
              next.set(sourceIndex, plsqlExpr.add(sourceIndex, 1))
              next.set(entryIndex, 0)
            },
          )
        },
      )
      body.set(result, odbJson.newObject())
      body.call(odbJson.put(result, odbLiteral('items'), rows))
      body.ifThen(cond.lt(sourceIndex, odbJson.getSize(sources)), (more) => {
        more.call(
          odbJson.put(
            result,
            odbLiteral('nextCursor'),
            plsqlExpr.concat(sourceIndex, ':', entryIndex, ':', resolved),
          ),
        )
      })
      body.set(page, odbJson.toClob(result))
    },
  )
  const refresh = pkg.proc(
    'refresh_huggingface',
    { in: { repositories: odbType.string(2000) } },
    ({ params: { repositories }, body }) => {
      const {
        locked,
        page,
        document,
        items,
        row,
        cursor,
        nextCursor,
        more,
        id,
        repository,
        revision,
        modelPath,
        label,
        languages,
        license,
        dimensions,
        size,
        sha,
        distanceMetric,
        upstreamRepository,
        upstreamRevision,
      } = body.variables({
        locked: odbType.string(16),
        page: odbType.clob(),
        document: odbJson.object,
        items: odbJson.array,
        row: odbJson.object,
        cursor: odbType.string(3000),
        nextCursor: odbType.string(3000),
        more: odbType.boolean(),
        id: odbType.string(600),
        repository: odbType.string(255),
        revision: odbType.string(40),
        modelPath: odbType.string(255),
        label: odbType.string(128),
        languages: odbType.string(128),
        license: odbType.string(64),
        dimensions: odbType.number(),
        size: odbType.number(),
        sha: odbType.string(64),
        distanceMetric: odbType.string(16),
        upstreamRepository: odbType.string(255),
        upstreamRevision: odbType.string(40),
      })
      body.savepoint('ai_huggingface_refresh')
      body.query(
        odbQuery()
          .selectFrom(aiHuggingFaceState)
          .select(aiHuggingFaceState.id)
          .into(locked)
          .where(cond.eq(aiHuggingFaceState.id, 'catalog'))
          .forUpdate(),
      )
      body.query(odbQuery().deleteFrom(aiHuggingFaceModels))
      body.set(cursor, null)
      body.set(page, null)
      body.set(more, true)
      body.while(cond.eq(more, true), (batch) => {
        batch.call(search.invoke(repositories, odbOracle.null(), cursor, odbLiteral(25), page))
        batch.set(document, odbJson.parse(page))
        batch.set(items, odbJson.getArray(document, odbLiteral('items')))
        batch.forRange(
          'item_index',
          0,
          plsqlExpr.subtract(odbJson.getSize(items), 1),
          (i, each) => {
            each.set(row, odbJson.asObject(odbJson.get(items, i)))
            for (const [target, key] of [
              [id, 'id'],
              [repository, 'repository'],
              [revision, 'revision'],
              [modelPath, 'modelPath'],
              [label, 'label'],
              [languages, 'languages'],
              [license, 'license'],
              [sha, 'modelSha256'],
              [distanceMetric, 'distanceMetric'],
              [upstreamRepository, 'upstreamRepository'],
              [upstreamRevision, 'upstreamRevision'],
            ] as const) {
              each.set(target, odbJson.getString(row, odbLiteral(key)))
            }
            each.set(dimensions, odbJson.getNumber(row, odbLiteral('dimensions')))
            each.set(size, odbJson.getNumber(row, odbLiteral('modelSizeBytes')))
            each.insertInto(aiHuggingFaceModels, {
              id,
              repository,
              revision,
              modelPath,
              label,
              languages,
              license,
              dimensions,
              modelSizeBytes: size,
              modelSha256: sha,
              distanceMetric,
              upstreamRepository,
              upstreamRevision,
            })
          },
        )
        batch.set(nextCursor, null)
        batch.ifThen(cond.eq(odbJson.has(document, odbLiteral('nextCursor')), true), (hasNext) =>
          hasNext.set(nextCursor, odbJson.getString(document, odbLiteral('nextCursor'))),
        )
        batch.ifThen(
          cond.or([cond.isNull(nextCursor), cond.eq(nextCursor, cursor)]),
          (finished) =>
            finished.ifThen(
              cond.isNull(nextCursor),
              (last) => last.set(more, false),
              (invalid) =>
                invalid.raiseApplicationError(-20001, odbLiteral('Invalid catalog cursor')),
            ),
          (next) => next.set(cursor, nextCursor),
        )
        batch.ifThen(cond.eq(odbDbmsLob.isTemporary(page), 1), (temporary) =>
          temporary.call(odbDbmsLob.freeTemporary(page)),
        )
        batch.set(page, null)
      })
      body.query(
        odbQuery()
          .updateTable(aiHuggingFaceState)
          .set({ repositories, refreshedAt: odbOracle.utcNow() })
          .where(cond.eq(aiHuggingFaceState.id, 'catalog')),
      )
      body.whenOthers((failed) => {
        failed.rollback('ai_huggingface_refresh')
        failed.ifThen(cond.eq(odbDbmsLob.isTemporary(page), 1), (temporary) =>
          temporary.call(odbDbmsLob.freeTemporary(page)),
        )
        failed.raise()
      })
    },
  )
  return { resolve, search, refresh }
}
