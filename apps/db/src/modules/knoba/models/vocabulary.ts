import {
  cond,
  odbDbmsCrypto,
  odbDbmsLob,
  odbDbmsVectorChain,
  odbJson,
  odbLiteral,
  odbOracle,
  odbPackage,
  odbQuery,
  odbSettings,
  odbTable,
  odbType,
  odbUtlHttp,
  odbUtlRaw,
  plsqlExpr,
  settingsStore,
  type Package,
  type PlsqlRenderable,
  type PlsqlStatement,
  type ProcedureBody,
} from '@odbvue/odb'
import { knbModelCatalog, knbVocabularyStage } from '../schema.js'

export const knbCatalogSetup: Package<Record<never, never>> & {
  createVocabulary: (
    vocabularyName: PlsqlRenderable,
    format: PlsqlRenderable,
    cased: PlsqlRenderable,
  ) => PlsqlStatement
  installVocabulary: (catalogId: PlsqlRenderable) => PlsqlStatement
} = odbPackage('knb_catalog_setup', (pkg) => {
  const createVocabulary = pkg.proc(
    'create_vocabulary',
    {
      in: {
        vocabularyName: odbType.string(128),
        format: odbType.string(4),
        cased: odbType.number(),
      },
    },
    ({ params: { vocabularyName, format, cased }, body }) => {
      body.ifThen(
        cond.or([
          cond.isNull(vocabularyName),
          cond.not(cond.regexpLike(vocabularyName, '^KNB_V_[A-F0-9]{32}$', 'c')),
          cond.isNull(format),
          cond.not(cond.regexpLike(format, '^(xlm|bert)$', 'c')),
          cond.isNull(cased),
          cond.and([cond.ne(cased, 0), cond.ne(cased, 1)]),
        ]),
        (invalid) => invalid.invalid('KNOBA_VOCABULARY_CONFIG_INVALID'),
      )
      const owner = odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('CURRENT_USER'))
      const options = {
        tableName: plsqlExpr.concat(owner, '.KNB_VOCABULARY_STAGE'),
        columnName: odbLiteral('TOKEN'),
        vocabularyName: plsqlExpr.concat(owner, '.', vocabularyName),
        format,
      }
      body.ifThen(
        cond.eq(cased, 1),
        (sensitive) =>
          sensitive.call(odbDbmsVectorChain.createVocabulary({ ...options, cased: true })),
        (insensitive) =>
          insensitive.call(odbDbmsVectorChain.createVocabulary({ ...options, cased: false })),
      )
    },
  )
  const installVocabulary = pkg.proc(
    'install_vocabulary',
    { in: { catalogId: odbType.string(64) } },
    ({ params: { catalogId }, body }) => {
      const {
        settingId,
        config,
        meta,
        object,
        url,
        currentUrl,
        location,
        sha,
        format,
        cased,
        maxTokens,
        name,
        count,
        distinctCount,
        request,
        response,
        context,
        open,
        timeout,
        timeoutChanged,
        attempts,
        finished,
        piece,
        bytes,
        blob,
        text,
        dest,
        src,
        lang,
        warning,
        model,
        vocabulary,
        entry,
        token,
        position,
        end,
      } = body.variables({
        settingId: odbType.string(128),
        config: odbSettings.types.value,
        meta: odbSettings.types.meta,
        object: odbJson.object,
        url: odbType.string(2000),
        currentUrl: odbType.string(4000),
        location: odbType.string(4000),
        sha: odbType.string(64),
        format: odbType.string(4),
        cased: odbType.number(),
        maxTokens: odbType.number(),
        name: odbType.string(128),
        count: odbType.integer(),
        distinctCount: odbType.integer(),
        request: odbUtlHttp.request,
        response: odbUtlHttp.response,
        context: odbUtlHttp.context,
        open: odbType.boolean(),
        timeout: odbType.integer(),
        timeoutChanged: odbType.boolean(),
        attempts: odbType.integer(),
        finished: odbType.boolean(),
        piece: odbType.raw(8192),
        bytes: odbType.integer(),
        blob: odbType.blob(),
        text: odbType.clob(),
        dest: odbType.integer(),
        src: odbType.integer(),
        lang: odbType.integer(),
        warning: odbType.integer(),
        model: odbJson.object,
        vocabulary: odbJson.array,
        entry: odbJson.array,
        token: odbType.string(4000),
        position: odbType.integer(),
        end: odbType.integer(),
      })
      const fail = (target: ProcedureBody) =>
        target.raiseApplicationError(-20001, odbLiteral('Tokenizer installation failed'))
      const addToken = (target: ProcedureBody) => {
        target.ifThen(
          cond.or([
            cond.isNull(token),
            cond.gt(odbOracle.lengthb(token), 4000),
            cond.gt(odbOracle.instr(token, odbOracle.chr(0)), 0),
            cond.gt(odbOracle.instr(token, odbOracle.chr(10)), 0),
            cond.gt(odbOracle.instr(token, odbOracle.chr(13)), 0),
          ]),
          fail,
        )
        target.insertInto(knbVocabularyStage, { token })
        target.set(count, plsqlExpr.add(count, 1))
        target.ifThen(cond.gt(count, 500000), fail)
      }
      body.set(open, false)
      body.set(timeoutChanged, false)
      body.set(
        settingId,
        plsqlExpr.concat(
          'KNOBA_VOCAB_',
          odbOracle.upper(odbOracle.replace(catalogId, odbLiteral('-'), odbLiteral('_'))),
        ),
      )
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(settingsStore.id, settingId)),
      )
      body.ifThen(cond.eq(count, 0), (missing) => missing.return())
      body.call(odbSettings.read(settingId, config, meta))
      body.set(object, odbJson.parse(config))
      body.call(odbJson.onError(object, odbLiteral(1)))
      body.set(url, odbJson.getString(object, odbLiteral('url')))
      body.set(sha, odbOracle.upper(odbJson.getString(object, odbLiteral('sha256'))))
      body.set(format, odbJson.getString(object, odbLiteral('format')))
      body.set(maxTokens, odbJson.getNumber(object, odbLiteral('maxInputTokens')))
      body.ifThen(cond.ne(odbJson.isBoolean(odbJson.get(object, odbLiteral('cased'))), true), fail)
      body.set(cased, 0)
      body.ifThen(cond.eq(odbJson.getBoolean(object, odbLiteral('cased')), true), (yes) =>
        yes.set(cased, 1),
      )
      body.ifThen(
        cond.or([
          cond.isNull(url),
          cond.not(cond.regexpLike(url, '^https://[a-z0-9][a-z0-9.-]*/[^[:space:]#]*$', 'i')),
          cond.isNull(sha),
          cond.not(cond.regexpLike(sha, '^[A-F0-9]{64}$', 'c')),
          cond.isNull(format),
          cond.not(cond.regexpLike(format, '^(xlm|bert)$', 'c')),
          cond.isNull(maxTokens),
          cond.lt(maxTokens, 42),
          cond.gt(maxTokens, 1000),
          cond.ne(maxTokens, odbOracle.trunc(maxTokens)),
        ]),
        fail,
      )
      body.set(name, plsqlExpr.concat('KNB_V_', odbOracle.substr(sha, 1, 30)))
      body.ifThen(
        cond.eq(format, 'xlm'),
        (yes) => yes.set(name, plsqlExpr.concat(name, '1')),
        (no) => no.set(name, plsqlExpr.concat(name, '0')),
      )
      body.set(name, plsqlExpr.concat(name, odbOracle.toChar(cased)))
      const existing = odbTable('all_vector_vocab', (table) => ({
        vocabOwner: table.string(128),
        vocabName: table.string(128),
      }))
      body.query(
        odbQuery()
          .selectFrom(existing)
          .select(odbOracle.count())
          .into(count)
          .where(
            cond.eq(
              existing.vocabOwner,
              odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('CURRENT_USER')),
            ),
          )
          .where(cond.eq(existing.vocabName, name)),
      )
      body.ifThen(cond.eq(count, 0), (download) => {
        download.set(currentUrl, url)
        download.set(attempts, 0)
        download.set(finished, false)
        download.set(bytes, 0)
        download.call(odbDbmsLob.createTemporary(blob, true, odbDbmsLob.CALL))
        download.set(context, odbUtlHttp.createRequestContext(false))
        download.call(odbUtlHttp.getTransferTimeout(timeout))
        download.call(odbUtlHttp.setTransferTimeout(odbLiteral(60)))
        download.set(timeoutChanged, true)
        download.while(cond.and([cond.eq(finished, false), cond.lt(attempts, 4)]), (loop) => {
          loop.set(attempts, plsqlExpr.add(attempts, 1))
          loop.set(
            request,
            odbUtlHttp.beginRequest(currentUrl, odbLiteral('GET'), odbLiteral('HTTP/1.1'), context),
          )
          loop.call(odbUtlHttp.setFollowRedirect(request, odbLiteral(0)))
          loop.set(response, odbUtlHttp.getResponse(request))
          loop.set(open, true)
          loop.ifThen(
            cond.eq(response.field('status_code', 'NUMBER'), 200),
            (ok) => {
              ok.block((read) => {
                read.while(cond.eq(odbLiteral(1), 1), (part) => {
                  part.call(odbUtlHttp.readRaw(response, piece, odbLiteral(8192)))
                  part.set(bytes, plsqlExpr.add(bytes, odbUtlRaw.length(piece)))
                  part.ifThen(cond.gt(bytes, 33554432), fail)
                  part.call(odbDbmsLob.writeAppend(blob, odbUtlRaw.length(piece), piece))
                })
                read.when(odbUtlHttp.END_OF_BODY, (done) => done.null())
              })
              ok.set(finished, true)
            },
            (redirect) => {
              redirect.ifThen(
                cond.or([
                  cond.not(cond.regexpLike(url, '^https://huggingface[.]co/', 'i')),
                  cond.not(
                    cond.or([
                      cond.eq(response.field('status_code', 'NUMBER'), 301),
                      cond.eq(response.field('status_code', 'NUMBER'), 302),
                      cond.eq(response.field('status_code', 'NUMBER'), 303),
                      cond.eq(response.field('status_code', 'NUMBER'), 307),
                      cond.eq(response.field('status_code', 'NUMBER'), 308),
                    ]),
                  ),
                ]),
                fail,
              )
              redirect.call(odbUtlHttp.getHeaderByName(response, odbLiteral('Location'), location))
              redirect.ifThen(
                cond.regexpLike(location, '^/[^/]', 'c'),
                (relative) =>
                  relative.set(currentUrl, plsqlExpr.concat('https://huggingface.co', location)),
                (absolute) => {
                  absolute.ifThen(
                    cond.not(
                      cond.regexpLike(
                        location,
                        '^https://(huggingface[.]co|us[.]aws[.]cdn[.]hf[.]co)/[^[:space:]#]*$',
                        'i',
                      ),
                    ),
                    fail,
                  )
                  absolute.set(currentUrl, location)
                },
              )
            },
          )
          loop.call(odbUtlHttp.endResponse(response))
          loop.set(open, false)
        })
        download.ifThen(cond.eq(finished, false), fail)
        download.call(odbUtlHttp.setTransferTimeout(timeout))
        download.set(timeoutChanged, false)
        download.call(odbUtlHttp.destroyRequestContext(context))
        download.set(context, null)
        download.ifThen(
          cond.or([
            cond.eq(bytes, 0),
            cond.ne(odbOracle.rawToHex(odbDbmsCrypto.hash(blob, odbDbmsCrypto.HASH_SH256)), sha),
          ]),
          fail,
        )
        download.set(dest, 1)
        download.set(src, 1)
        download.set(lang, 0)
        download.call(odbDbmsLob.createTemporary(text, true, odbDbmsLob.CALL))
        download.call(
          odbDbmsLob.convertToClob(
            text,
            blob,
            odbDbmsLob.LOBMAXSIZE,
            dest,
            src,
            odbOracle.nlsCharsetId(odbLiteral('AL32UTF8')),
            lang,
            warning,
          ),
        )
        download.ifThen(cond.ne(warning, 0), fail)
        download.call(odbDbmsLob.freeTemporary(blob))
        download.set(blob, null)
        download.query(odbQuery().deleteFrom(knbVocabularyStage))
        download.set(count, 0)
        download.ifThen(
          cond.eq(format, 'xlm'),
          (xlm) => {
            xlm.set(model, odbJson.parse(text))
            xlm.call(odbJson.onError(model, odbLiteral(1)))
            xlm.set(model, odbJson.asObject(odbJson.get(model, odbLiteral('model'))))
            xlm.call(odbJson.onError(model, odbLiteral(1)))
            xlm.ifThen(cond.ne(odbJson.getString(model, odbLiteral('type')), 'Unigram'), fail)
            xlm.set(vocabulary, odbJson.getArray(model, odbLiteral('vocab')))
            xlm.ifThen(
              cond.or([
                cond.eq(odbJson.getSize(vocabulary), 0),
                cond.gt(odbJson.getSize(vocabulary), 500000),
              ]),
              fail,
            )
            xlm.forRange(
              'vocabulary_index',
              0,
              plsqlExpr.subtract(odbJson.getSize(vocabulary), 1),
              (i, each) => {
                each.set(entry, odbJson.asArray(odbJson.get(vocabulary, i)))
                each.set(token, odbJson.getString(entry, odbLiteral(0)))
                addToken(each)
              },
            )
          },
          (bert) => {
            bert.set(position, 1)
            bert.while(cond.lte(position, odbDbmsLob.getLength(text)), (line) => {
              line.set(
                end,
                plsqlExpr.cast<'PLS_INTEGER'>(odbDbmsLob.instr(text, odbOracle.chr(10), position)),
              )
              line.ifThen(cond.eq(end, 0), (last) =>
                last.set(
                  end,
                  plsqlExpr.cast<'PLS_INTEGER'>(plsqlExpr.add(odbDbmsLob.getLength(text), 1)),
                ),
              )
              line.ifThen(cond.gt(plsqlExpr.subtract(end, position), 4001), fail)
              line.set(token, odbDbmsLob.substr(text, plsqlExpr.subtract(end, position), position))
              line.ifThen(cond.eq(odbOracle.substr(token, -1), odbOracle.chr(13)), (cr) =>
                cr.set(
                  token,
                  odbOracle.substr(token, 1, plsqlExpr.subtract(odbOracle.length(token), 1)),
                ),
              )
              addToken(line)
              line.set(position, plsqlExpr.add(end, 1))
            })
          },
        )
        download.query(
          odbQuery()
            .selectFrom(knbVocabularyStage)
            .select(odbOracle.countDistinct(knbVocabularyStage.token))
            .into(distinctCount),
        )
        download.ifThen(cond.or([cond.eq(count, 0), cond.ne(count, distinctCount)]), fail)
        download.call(createVocabulary.invoke(name, format, cased))
        download.query(odbQuery().deleteFrom(knbVocabularyStage))
        download.call(odbDbmsLob.freeTemporary(text))
        download.set(text, null)
      })
      body.query(
        odbQuery()
          .updateTable(knbModelCatalog)
          .set({ vocabularyName: name, maxInputTokens: maxTokens })
          .where(cond.eq(knbModelCatalog.id, catalogId)),
      )
      body.whenOthers((handler) => {
        for (const [condition, statement] of [
          [cond.eq(open, true), odbUtlHttp.endResponse(response)],
          [cond.isNotNull(context), odbUtlHttp.destroyRequestContext(context)],
          [cond.eq(timeoutChanged, true), odbUtlHttp.setTransferTimeout(timeout)],
          [cond.eq(odbDbmsLob.isTemporary(blob), 1), odbDbmsLob.freeTemporary(blob)],
          [cond.eq(odbDbmsLob.isTemporary(text), 1), odbDbmsLob.freeTemporary(text)],
        ] as const) {
          handler.ifThen(condition, (then) =>
            then.block((cleanup) => {
              cleanup.call(statement)
              cleanup.whenOthers((ignored) => ignored.null())
            }),
          )
        }
        handler.raise()
      })
    },
  )
  return { createVocabulary, installVocabulary }
})
