import { cond, odbLiteral, plsqlExpr } from '../../schema/attribute.js'
import { odbType, type PackageImpl, type Procedure } from '../../schema/package.js'
import { odbDbmsLob, odbJson, odbOracle } from '../../oracle/index.js'
import { odbQuery } from '../../query/index.js'
import { aiHuggingFaceModels, aiHuggingFaceState } from './tables.js'

const repositoryPattern = '^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$'
const artifactPattern = '^([A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+[.]onnx$'

export function defineHuggingFaceDiscovery(pkg: PackageImpl, request: Procedure) {
  const collection = pkg.privateProc('huggingface_collection', (proc) => {
    const { repository, revision, resolved, files, entries, indexed } = proc.parameters({
      in: { repository: odbType.string(255), revision: odbType.string(40) },
      out: {
        resolved: odbType.string(40),
        files: odbJson.array,
        entries: odbJson.array,
        indexed: odbType.boolean(),
      },
    })
    proc.body((body) => {
      const { url, text, link, status, data, item, hasIndex } = body.variables({
        url: odbType.string(4000),
        text: odbType.clob(),
        link: odbType.string(4000),
        status: odbType.integer(),
        data: odbJson.object,
        item: odbJson.object,
        hasIndex: odbType.boolean(),
      })
      body.ifThen(
        cond.or([
          cond.isNull(repository),
          cond.not(cond.regexpLike(repository, repositoryPattern, 'c')),
          cond.regexpLike(repository, '[.][.]', 'c'),
          cond.and([
            cond.isNotNull(revision),
            cond.not(cond.regexpLike(revision, '^[0-9a-f]{40}$', 'c')),
          ]),
        ]),
        (invalid) => invalid.invalid('AI_HUGGINGFACE_REQUEST_INVALID'),
      )
      body.set(
        url,
        plsqlExpr.concat(
          'https://huggingface.co/api/models/',
          repository,
          '/revision/',
          odbOracle.nvl(revision, odbLiteral('main')),
          '?blobs=true',
        ),
      )
      body.call(request.invoke(url, text, link, status))
      body.ifThen(cond.ne(status, 200), (failed) =>
        failed.raiseApplicationError(-20001, odbLiteral('Hugging Face collection request failed')),
      )
      body.set(data, odbJson.parse(text))
      body.call(odbJson.onError(data, odbLiteral(1)))
      body.set(resolved, odbJson.getString(data, odbLiteral('sha')))
      body.ifThen(
        cond.or([
          cond.ne(odbJson.getString(data, odbLiteral('id')), repository),
          cond.isNull(resolved),
          cond.not(cond.regexpLike(resolved, '^[0-9a-f]{40}$', 'c')),
          cond.and([cond.isNotNull(revision), cond.ne(resolved, revision)]),
          cond.ne(odbJson.getBoolean(data, odbLiteral('private')), false),
          cond.ne(odbJson.isBoolean(odbJson.get(data, odbLiteral('gated'))), true),
          cond.ne(odbJson.getBoolean(data, odbLiteral('gated')), false),
          cond.eq(odbJson.getBoolean(data, odbLiteral('disabled')), true),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid Hugging Face collection')),
      )
      body.set(files, odbJson.getArray(data, odbLiteral('siblings')))
      body.set(hasIndex, false)
      body.forRange('file_index', 0, plsqlExpr.subtract(odbJson.getSize(files), 1), (i, each) => {
        each.set(item, odbJson.asObject(odbJson.get(files, i)))
        each.ifThen(
          cond.eq(odbJson.getString(item, odbLiteral('rfilename')), 'models/models.json'),
          (found) => found.set(hasIndex, true),
        )
      })
      body.call(odbDbmsLob.freeTemporary(text))
      body.set(text, null)
      body.set(indexed, hasIndex)
      body.ifThen(
        cond.eq(hasIndex, true),
        (withIndex) => {
          withIndex.set(
            url,
            plsqlExpr.concat(
              'https://huggingface.co/',
              repository,
              '/raw/',
              resolved,
              '/models/models.json',
            ),
          )
          withIndex.call(request.invoke(url, text, link, status))
          withIndex.ifThen(cond.ne(status, 200), (failed) =>
            failed.raiseApplicationError(
              -20001,
              odbLiteral('Hugging Face collection index failed'),
            ),
          )
          withIndex.set(data, odbJson.parse(text))
          withIndex.set(entries, odbJson.getArray(data, odbLiteral('models')))
          withIndex.ifThen(cond.isNull(entries), (invalid) =>
            invalid.raiseApplicationError(
              -20001,
              odbLiteral('Invalid Hugging Face collection index'),
            ),
          )
          withIndex.call(odbDbmsLob.freeTemporary(text))
          withIndex.set(text, null)
        },
        (withoutIndex) => withoutIndex.set(entries, files),
      )
      body.whenOthers((failed) => {
        failed.ifThen(cond.eq(odbDbmsLob.isTemporary(text), 1), (temporary) =>
          temporary.call(odbDbmsLob.freeTemporary(text)),
        )
        failed.raise()
      })
    })
  })

  const candidate = pkg.privateProc('huggingface_candidate', (proc) => {
    const { repository, revision, files, entry, indexed, row, valid } = proc.parameters({
      in: {
        repository: odbType.string(255),
        revision: odbType.string(40),
        files: odbJson.array,
        entry: odbJson.object,
        indexed: odbType.boolean(),
      },
      out: { row: odbJson.object, valid: odbType.boolean() },
    })
    proc.body((body) => {
      const {
        path,
        upstream,
        upstreamRevision,
        requestedUpstreamRevision,
        label,
        license,
        languages,
        metadataValue,
        dimensions,
        size,
        sha,
        filename,
        url,
        text,
        link,
        status,
        data,
        card,
        sibling,
        lfs,
        found,
        hasLfs,
      } = body.variables({
        path: odbType.string(1000),
        upstream: odbType.string(255),
        upstreamRevision: odbType.string(40),
        requestedUpstreamRevision: odbType.string(40),
        label: odbType.string(255),
        license: odbType.string(64),
        languages: odbType.string(128),
        metadataValue: odbType.string(4000),
        dimensions: odbType.number(),
        size: odbType.number(),
        sha: odbType.string(64),
        filename: odbType.string(1000),
        url: odbType.string(4000),
        text: odbType.clob(),
        link: odbType.string(4000),
        status: odbType.integer(),
        data: odbJson.object,
        card: odbJson.object,
        sibling: odbJson.object,
        lfs: odbJson.object,
        found: odbType.boolean(),
        hasLfs: odbType.boolean(),
      })
      body.set(valid, false)
      body.set(row, null)
      body.ifThen(
        cond.eq(indexed, true),
        (fromIndex) => {
          fromIndex.set(
            path,
            plsqlExpr.concat(
              'models/',
              odbJson.getString(entry, odbLiteral('folder')),
              '/',
              odbJson.getString(entry, odbLiteral('onnx_file')),
            ),
          )
          fromIndex.set(upstream, odbJson.getString(entry, odbLiteral('upstream_repo')))
          fromIndex.set(
            upstreamRevision,
            odbJson.getString(entry, odbLiteral('upstream_card_revision')),
          )
          fromIndex.set(label, odbJson.getString(entry, odbLiteral('title')))
          fromIndex.set(metadataValue, odbJson.getString(entry, odbLiteral('upstream_license')))
          fromIndex.ifThen(cond.lte(odbOracle.length(metadataValue), 64), (available) =>
            available.set(license, metadataValue),
          )
          fromIndex.set(dimensions, odbJson.getNumber(entry, odbLiteral('embedding_dimensions')))
        },
        (fromFiles) => {
          fromFiles.set(path, odbJson.getString(entry, odbLiteral('rfilename')))
          fromFiles.ifThen(
            cond.or([
              cond.isNull(path),
              cond.not(
                cond.regexpLike(path, '^models/[A-Za-z0-9.-]+_[A-Za-z0-9_.-]+[.]onnx$', 'i'),
              ),
            ]),
            (unsupported) => unsupported.return(),
          )
          fromFiles.set(filename, odbOracle.substr(path, 8))
          fromFiles.set(
            upstream,
            odbOracle.regexpReplace(
              odbOracle.regexpReplace(
                filename,
                odbLiteral('[.]onnx$'),
                odbLiteral(''),
                1,
                1,
                odbLiteral('i'),
              ),
              odbLiteral('_'),
              odbLiteral('/'),
              1,
              1,
            ),
          )
          fromFiles.set(label, upstream)
          fromFiles.set(upstreamRevision, null)
          fromFiles.set(dimensions, null)
          fromFiles.set(license, null)
        },
      )
      body.ifThen(
        cond.or([
          cond.isNull(path),
          cond.gt(odbOracle.length(path), 255),
          cond.not(cond.regexpLike(path, artifactPattern, 'i')),
          cond.regexpLike(path, '(^|/)[.][.](/|$)', 'c'),
          cond.isNull(upstream),
          cond.not(cond.regexpLike(upstream, repositoryPattern, 'c')),
          cond.regexpLike(upstream, '[.][.]', 'c'),
          cond.isNull(label),
          cond.gt(odbOracle.length(label), 128),
          cond.and([
            cond.isNotNull(upstreamRevision),
            cond.not(cond.regexpLike(upstreamRevision, '^[0-9a-f]{40}$', 'c')),
          ]),
          cond.and([
            cond.isNotNull(dimensions),
            cond.or([
              cond.lt(dimensions, 2),
              cond.gt(dimensions, 65535),
              cond.ne(dimensions, odbOracle.trunc(dimensions)),
            ]),
          ]),
        ]),
        (unsupported) => unsupported.return(),
      )
      body.set(found, false)
      body.set(hasLfs, false)
      body.forRange('file_index', 0, plsqlExpr.subtract(odbJson.getSize(files), 1), (i, each) => {
        each.set(sibling, odbJson.asObject(odbJson.get(files, i)))
        each.ifThen(cond.eq(odbJson.getString(sibling, odbLiteral('rfilename')), path), (match) => {
          match.set(found, true)
          match.set(size, odbJson.getNumber(sibling, odbLiteral('size')))
          match.ifThen(cond.eq(odbJson.has(sibling, odbLiteral('lfs')), true), (large) => {
            large.set(hasLfs, true)
            large.set(lfs, odbJson.asObject(odbJson.get(sibling, odbLiteral('lfs'))))
            large.set(sha, odbJson.getString(lfs, odbLiteral('sha256')))
          })
        })
      })
      body.ifThen(
        cond.or([
          cond.eq(found, false),
          cond.isNull(size),
          cond.lte(size, 0),
          cond.gt(size, 1610612736),
          cond.and([cond.eq(hasLfs, true), cond.isNull(sha)]),
          cond.and([cond.isNotNull(sha), cond.not(cond.regexpLike(sha, '^[0-9a-f]{64}$', 'c'))]),
        ]),
        (unsupported) => unsupported.return(),
      )
      body.set(requestedUpstreamRevision, upstreamRevision)
      body.set(
        url,
        plsqlExpr.concat(
          'https://huggingface.co/api/models/',
          upstream,
          '/revision/',
          odbOracle.nvl(upstreamRevision, odbLiteral('main')),
        ),
      )
      body.call(request.invoke(url, text, link, status))
      body.ifThen(
        cond.or([
          cond.eq(status, 301),
          cond.eq(status, 302),
          cond.eq(status, 307),
          cond.eq(status, 308),
          cond.eq(status, 401),
          cond.eq(status, 403),
          cond.eq(status, 404),
        ]),
        (unsupported) => unsupported.return(),
      )
      body.ifThen(cond.ne(status, 200), (failed) =>
        failed.raiseApplicationError(-20001, odbLiteral('Hugging Face upstream metadata failed')),
      )
      body.set(data, odbJson.parse(text))
      body.set(upstreamRevision, odbJson.getString(data, odbLiteral('sha')))
      body.ifThen(
        cond.or([
          cond.ne(odbJson.getString(data, odbLiteral('id')), upstream),
          cond.isNull(upstreamRevision),
          cond.not(cond.regexpLike(upstreamRevision, '^[0-9a-f]{40}$', 'c')),
          cond.and([
            cond.isNotNull(requestedUpstreamRevision),
            cond.ne(requestedUpstreamRevision, upstreamRevision),
          ]),
          cond.isNull(odbJson.getString(data, odbLiteral('pipeline_tag'))),
          cond.ne(odbJson.getString(data, odbLiteral('pipeline_tag')), 'sentence-similarity'),
          cond.eq(odbJson.getBoolean(data, odbLiteral('private')), true),
          cond.eq(odbJson.getBoolean(data, odbLiteral('disabled')), true),
          cond.eq(odbJson.isString(odbJson.get(data, odbLiteral('gated'))), true),
          cond.and([
            cond.eq(odbJson.isBoolean(odbJson.get(data, odbLiteral('gated'))), true),
            cond.eq(odbJson.getBoolean(data, odbLiteral('gated')), true),
          ]),
        ]),
        (unsupported) => {
          unsupported.call(odbDbmsLob.freeTemporary(text))
          unsupported.set(text, null)
          unsupported.return()
        },
      )
      body.set(languages, null)
      body.ifThen(
        cond.and([
          cond.eq(odbJson.has(data, odbLiteral('cardData')), true),
          cond.eq(odbJson.isObject(odbJson.get(data, odbLiteral('cardData'))), true),
        ]),
        (withCard) => {
          withCard.set(card, odbJson.asObject(odbJson.get(data, odbLiteral('cardData'))))
          for (const [key, target, limit] of [
            ['language', languages, 128],
            ['license', license, 64],
          ] as const) {
            withCard.ifThen(
              cond.and([
                cond.isNull(target),
                cond.eq(odbJson.has(card, odbLiteral(key)), true),
                cond.eq(odbJson.isString(odbJson.get(card, odbLiteral(key))), true),
              ]),
              (present) => {
                present.set(metadataValue, odbJson.getString(card, odbLiteral(key)))
                present.ifThen(cond.lte(odbOracle.length(metadataValue), limit), (bounded) =>
                  bounded.set(target, metadataValue),
                )
              },
            )
          }
        },
      )
      body.call(odbDbmsLob.freeTemporary(text))
      body.set(text, null)
      body.set(
        url,
        plsqlExpr.concat(
          'https://huggingface.co/',
          upstream,
          '/raw/',
          upstreamRevision,
          '/README.md',
        ),
      )
      body.call(request.invoke(url, text, link, status))
      body.ifThen(cond.eq(status, 404), (missing) => missing.return())
      body.ifThen(cond.ne(status, 200), (failed) =>
        failed.raiseApplicationError(-20001, odbLiteral('Hugging Face model card request failed')),
      )
      body.ifThen(
        cond.or([
          cond.eq(odbDbmsLob.getLength(text), 0),
          cond.regexpLike(text, '(query:|passage:|prefix|prompt|instruction)', 'i'),
          cond.not(
            cond.regexpLike(text, '[.]encode[[:space:]]*[(][[:space:]]*(sentences|texts)', 'i'),
          ),
        ]),
        (unsupported) => {
          unsupported.call(odbDbmsLob.freeTemporary(text))
          unsupported.set(text, null)
          unsupported.return()
        },
      )
      body.call(odbDbmsLob.freeTemporary(text))
      body.set(text, null)
      body.set(row, odbJson.newObject())
      for (const [key, value] of [
        ['id', plsqlExpr.concat(repository, '@', revision, '/', path)],
        ['repository', repository],
        ['revision', revision],
        ['label', label],
        ['languages', odbOracle.nvl(languages, odbLiteral('UNSPECIFIED'))],
        ['license', odbOracle.nvl(license, odbLiteral('UNSPECIFIED'))],
        ['distanceMetric', odbLiteral('COSINE')],
        ['modelRepository', repository],
        ['modelRevision', revision],
        ['modelPath', path],
        ['upstreamRepository', upstream],
        ['upstreamRevision', upstreamRevision],
      ] as const) {
        body.call(odbJson.put(row, odbLiteral(key), value))
      }
      body.call(odbJson.put(row, odbLiteral('modelSizeBytes'), size))
      body.ifThen(cond.isNotNull(dimensions), (present) =>
        present.call(odbJson.put(row, odbLiteral('dimensions'), dimensions)),
      )
      body.ifThen(cond.isNotNull(sha), (present) =>
        present.call(odbJson.put(row, odbLiteral('modelSha256'), sha)),
      )
      body.set(valid, true)
      body.whenOthers((failed) => {
        failed.ifThen(cond.eq(odbDbmsLob.isTemporary(text), 1), (temporary) =>
          temporary.call(odbDbmsLob.freeTemporary(text)),
        )
        failed.raise()
      })
    })
  })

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
