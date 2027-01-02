import { cond, odbLiteral, plsqlExpr } from '../../../schema/attribute.js'
import { odbType, type PackageImpl, type Procedure } from '../../../schema/package.js'
import { odbDbmsLob, odbJson, odbOracle } from '../../../oracle/index.js'
import { repositoryPattern } from './patterns.js'

export function defineHuggingFaceCollection(pkg: PackageImpl, request: Procedure) {
  return pkg.privateProc('huggingface_collection', (proc) => {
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
}
