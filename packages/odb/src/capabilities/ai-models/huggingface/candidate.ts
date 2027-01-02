import { cond, odbLiteral, plsqlExpr } from '../../../schema/attribute.js'
import { odbType, type PackageImpl, type Procedure } from '../../../schema/package.js'
import { odbDbmsLob, odbJson, odbOracle } from '../../../oracle/index.js'
import { repositoryPattern, artifactPattern } from './patterns.js'

export function defineHuggingFaceCandidate(pkg: PackageImpl, request: Procedure) {
  return pkg.privateProc('huggingface_candidate', (proc) => {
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
}
