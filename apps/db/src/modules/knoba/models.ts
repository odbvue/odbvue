import {
  cond,
  defineService,
  odbAIModels,
  aiModelCatalog,
  odbDbmsCrypto,
  odbDbmsLock,
  odbDbmsLob,
  odbDbmsOutput,
  odbDbmsVector,
  odbDbmsVectorChain,
  odbJson,
  odbLiteral,
  odbOracle,
  odbPackage,
  odbQuery,
  resultField,
  odbSettings,
  odbTable,
  odbType,
  odbUtlHttp,
  odbUtlRaw,
  plsqlExpr,
  settingsStore,
  validateModelInstallRequest,
  type Package,
  type PlsqlRenderable,
  type PlsqlStatement,
  type ProcedureBody,
} from '@odbvue/odb'
import {
  knbModelCatalog,
  knbVocabularyStage,
  knbModelInstalls,
  knbJobs,
  miningModelObjects,
} from './schema.js'
import type { registerIndexActions } from './indexing.js'
import { registerChunkingHelpers } from './chunking.js'
import type { KnobaProcedure } from './services.js'

export const knbCatalogSetup: Package<Record<never, never>> & {
  configure: (
    id: PlsqlRenderable,
    modelName: PlsqlRenderable,
    label: PlsqlRenderable,
    languages: PlsqlRenderable,
    dimensions: PlsqlRenderable,
    sizeMb: PlsqlRenderable,
    license: PlsqlRenderable,
    entryName: PlsqlRenderable,
    passagePrefix: PlsqlRenderable,
    queryPrefix: PlsqlRenderable,
    uri: PlsqlRenderable,
    distanceMetric: PlsqlRenderable,
    maxInputBytes: PlsqlRenderable,
    vocabularyName: PlsqlRenderable,
    maxInputTokens: PlsqlRenderable,
  ) => PlsqlStatement
  createVocabulary: (
    vocabularyName: PlsqlRenderable,
    format: PlsqlRenderable,
    cased: PlsqlRenderable,
  ) => PlsqlStatement
  installVocabulary: (catalogId: PlsqlRenderable) => PlsqlStatement
} = odbPackage('knb_catalog_setup', (pkg) => {
  const configure = pkg.proc(
    'configure',
    {
      in: {
        id: odbType.string(64),
        modelName: odbType.string(123),
        label: odbType.string(128),
        languages: odbType.string(128),
        dimensions: odbType.integer(),
        sizeMb: odbType.number(),
        license: odbType.string(64),
        entryName: odbType.string(255),
        passagePrefix: odbType.string(64),
        queryPrefix: odbType.string(64),
        uri: odbType.string(2000),
        distanceMetric: odbType.string(16),
        maxInputBytes: odbType.number(),
        vocabularyName: odbType.string(128),
        maxInputTokens: odbType.number(),
      },
    },
    ({ params, body }) => {
      const {
        id,
        modelName,
        label,
        languages,
        dimensions,
        sizeMb,
        license,
        entryName,
        passagePrefix,
        queryPrefix,
        uri,
        distanceMetric,
        maxInputBytes,
        vocabularyName,
        maxInputTokens,
      } = params
      const { settingId, oldName, oldDimensions, oldPassage, oldQuery, existing, active } =
        body.variables({
          settingId: odbType.string(128),
          oldName: odbType.string(123),
          oldDimensions: odbType.integer(),
          oldPassage: odbType.string(64),
          oldQuery: odbType.string(64),
          existing: odbType.integer(),
          active: odbType.integer(),
        })
      validateModelInstallRequest(body, modelName, uri, 'zip')
      body.ifThen(
        cond.or([
          cond.isNull(id),
          cond.not(cond.regexpLike(id, '^[a-z0-9]+(-[a-z0-9]+)*$', 'c')),
          cond.isNull(label),
          cond.isNull(languages),
          cond.isNull(license),
          cond.isNull(dimensions),
          cond.lt(dimensions, 1),
          cond.gt(dimensions, 65535),
          cond.isNull(distanceMetric),
          cond.not(cond.regexpLike(distanceMetric, '^(COSINE|EUCLIDEAN|DOT)$', 'c')),
          cond.and([
            cond.isNotNull(maxInputBytes),
            cond.or([
              cond.lt(maxInputBytes, 1),
              cond.gt(maxInputBytes, 4000),
              cond.ne(maxInputBytes, odbOracle.trunc(maxInputBytes)),
            ]),
          ]),
          cond.or([
            cond.and([cond.isNull(vocabularyName), cond.isNotNull(maxInputTokens)]),
            cond.and([cond.isNotNull(vocabularyName), cond.isNull(maxInputTokens)]),
          ]),
          cond.and([
            cond.isNotNull(vocabularyName),
            cond.not(cond.regexpLike(vocabularyName, '^KNB_V_[A-F0-9]{32}$', 'c')),
          ]),
          cond.and([
            cond.isNotNull(maxInputTokens),
            cond.or([
              cond.lt(maxInputTokens, 42),
              cond.gt(maxInputTokens, 1000),
              cond.ne(maxInputTokens, odbOracle.trunc(maxInputTokens)),
            ]),
          ]),
          cond.isNull(sizeMb),
          cond.lte(sizeMb, 0),
          cond.isNull(entryName),
          cond.not(cond.regexpLike(entryName, '^[A-Za-z0-9_.-]+[.]onnx$', 'i')),
          cond.regexpLike(passagePrefix, '[[:cntrl:]]'),
          cond.regexpLike(queryPrefix, '[[:cntrl:]]'),
        ]),
        (invalid) => invalid.invalid('KNOBA_CATALOG_CONFIG_INVALID'),
      )
      body.set(
        settingId,
        plsqlExpr.concat(
          'KNOBA_MODEL_',
          odbOracle.upper(odbOracle.replace(id, odbLiteral('-'), odbLiteral('_'))),
        ),
      )
      body.set(existing, 1)
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select([
              knbModelCatalog.modelName,
              knbModelCatalog.dimensions,
              knbModelCatalog.passagePrefix,
              knbModelCatalog.queryPrefix,
            ])
            .into(oldName, oldDimensions, oldPassage, oldQuery)
            .where(cond.eq(knbModelCatalog.id, id))
            .forUpdate(),
        )
        lookup.when('NO_DATA_FOUND', (missing) => missing.set(existing, 0))
      })
      body.ifThen(
        cond.and([
          cond.eq(existing, 1),
          cond.or([
            cond.ne(oldName, odbOracle.upper(modelName)),
            cond.ne(oldDimensions, dimensions),
            cond.ne(
              odbOracle.nvl(oldPassage, odbOracle.chr(1)),
              odbOracle.nvl(passagePrefix, odbOracle.chr(1)),
            ),
            cond.ne(
              odbOracle.nvl(oldQuery, odbOracle.chr(1)),
              odbOracle.nvl(queryPrefix, odbOracle.chr(1)),
            ),
          ]),
        ]),
        (conflict) => conflict.conflict('KNOBA_CATALOG_IDENTITY_IMMUTABLE'),
      )
      body.query(
        odbQuery()
          .selectFrom(knbModelInstalls)
          .select(odbOracle.count())
          .into(active)
          .where(cond.eq(knbModelInstalls.modelName, odbOracle.upper(modelName)))
          .where(
            cond.or([
              cond.eq(knbModelInstalls.status, 'QUEUED'),
              cond.eq(knbModelInstalls.status, 'RUNNING'),
            ]),
          ),
      )
      body.ifThen(cond.gt(active, 0), (busy) => busy.conflict('KNOBA_MODEL_INSTALL_ACTIVE'))
      body.ifThen(
        cond.eq(existing, 0),
        (insert) =>
          insert.insertInto(knbModelCatalog, {
            id,
            modelName: odbOracle.upper(modelName),
            label,
            languages,
            dimensions,
            distanceMetric,
            maxInputBytes,
            vocabularyName,
            maxInputTokens,
            sizeMb,
            license,
            settingId,
            entryName,
            passagePrefix,
            queryPrefix,
          }),
        (update) =>
          update.query(
            odbQuery()
              .updateTable(knbModelCatalog)
              .set({
                label,
                languages,
                sizeMb,
                license,
                entryName,
                distanceMetric,
                maxInputBytes,
              })
              .where(cond.eq(knbModelCatalog.id, id)),
          ),
      )
      body.call(odbSettings.write(settingId, uri, odbLiteral('{"secret":"Y","type":"string"}')))
    },
  )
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
  return { configure, createVocabulary, installVocabulary }
})

export function registerModelHelpers(pkg: Pick<Package, 'proc'>): {
  incompleteModelInstall: (model: typeof aiModelCatalog.modelName) => ReturnType<typeof cond.exists>
  modelPrefixes: KnobaProcedure
  validateEmbedding: KnobaProcedure
  modelInputLimit: KnobaProcedure
  modelTokenizer: KnobaProcedure
  tokenBudget: KnobaProcedure
  modelObject: KnobaProcedure
  requireInstalledModel: KnobaProcedure
} {
  const incompleteModelInstall = (
    model: typeof aiModelCatalog.modelName,
  ): ReturnType<typeof cond.exists> => {
    const installation = knbModelInstalls.as('pending_install')
    return cond.exists(
      odbQuery()
        .selectFrom(installation)
        .select(installation.modelName)
        .where(cond.eq(installation.modelName, model))
        .where(cond.ne(installation.status, 'INSTALLED')),
    )
  }
  const modelPrefixes = pkg.proc(
    'model_prefixes',
    {
      in: { modelName: odbType.string(128) },
      out: { passage: odbType.string(64), query: odbType.string(64) },
    },
    ({ params: { modelName, passage, query }, body }) => {
      const { configured, values, prefixes } = body.variables({
        configured: odbType.clob(),
        values: odbJson.object,
        prefixes: odbJson.object,
      })
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select([knbModelCatalog.passagePrefix, knbModelCatalog.queryPrefix])
            .into(passage, query)
            .where(cond.eq(knbModelCatalog.modelName, modelName)),
        )
        lookup.when('NO_DATA_FOUND', (missing) => missing.set(passage, null).set(query, null))
      })
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(settingsStore.value)
          .into(configured)
          .where(cond.eq(settingsStore.id, 'KNOBA_MODEL_PREFIXES')),
      )
      body.set(values, odbJson.parse(configured))
      body.call(odbJson.onError(values, odbLiteral(1)))
      body.ifThen(cond.eq(odbJson.has(values, modelName), true), (override) => {
        override.set(prefixes, odbJson.asObject(odbJson.get(values, modelName)))
        override.ifThen(cond.isNull(prefixes), (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid model prefix metadata')),
        )
        override.call(odbJson.onError(prefixes, odbLiteral(1)))
        override.set(passage, odbJson.getString(prefixes, odbLiteral('passage')))
        override.set(query, odbJson.getString(prefixes, odbLiteral('query')))
        override.ifThen(
          cond.or([cond.regexpLike(passage, '[[:cntrl:]]'), cond.regexpLike(query, '[[:cntrl:]]')]),
          (invalid) =>
            invalid.raiseApplicationError(-20001, odbLiteral('Invalid model prefix metadata')),
        )
      })
    },
  )
  const validateEmbedding = pkg.proc(
    'validate_embedding',
    {
      in: {
        modelName: odbType.string(128),
        embedding: odbType.clob(),
        expected: odbType.number(),
      },
      out: { dimensions: odbType.number() },
    },
    ({ params: { modelName, embedding, expected, dimensions }, body }) => {
      const { array, catalogDimensions } = body.variables({
        array: odbJson.array,
        catalogDimensions: odbType.number(),
      })
      body.ifThen(cond.isNull(embedding), (invalid) =>
        invalid.raiseApplicationError(-20001, odbLiteral('Model returned an empty embedding')),
      )
      body.set(array, odbJson.parseArray(embedding))
      body.set(dimensions, odbJson.getSize(array))
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select(knbModelCatalog.dimensions)
            .into(catalogDimensions)
            .where(cond.eq(knbModelCatalog.modelName, modelName)),
        )
        lookup.when('NO_DATA_FOUND', (missing) => {
          missing.block((custom) => {
            custom.query(
              odbQuery()
                .selectFrom(knbModelInstalls)
                .select(knbModelInstalls.dimensions)
                .into(catalogDimensions)
                .where(cond.eq(knbModelInstalls.modelName, modelName))
                .where(cond.eq(knbModelInstalls.status, 'INSTALLED')),
            )
            custom.when('NO_DATA_FOUND', (unknown) => unknown.set(catalogDimensions, null))
          })
        })
      })
      body.ifThen(
        cond.or([
          cond.lte(dimensions, 0),
          cond.and([cond.isNotNull(catalogDimensions), cond.ne(dimensions, catalogDimensions)]),
          cond.and([cond.isNotNull(expected), cond.ne(dimensions, expected)]),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Embedding dimensions mismatch')),
      )
    },
  )
  const modelInputLimit = pkg.proc(
    'model_input_limit',
    { in: { modelName: odbType.string(128) }, out: { maxBytes: odbType.number() } },
    ({ params: { modelName, maxBytes }, body }) => {
      const { configured, values } = body.variables({
        configured: odbType.clob(),
        values: odbJson.object,
      })
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(settingsStore.value)
          .into(configured)
          .where(cond.eq(settingsStore.id, 'KNOBA_MODEL_MAX_INPUT_BYTES')),
      )
      body.set(values, odbJson.parse(configured))
      body.call(odbJson.onError(values, odbLiteral(1)))
      body.set(maxBytes, null)
      body.ifThen(
        cond.eq(odbJson.has(values, modelName), true),
        (override) => override.set(maxBytes, odbJson.getNumber(values, modelName)),
        (catalog) =>
          catalog.block((lookup) => {
            lookup.query(
              odbQuery()
                .selectFrom(knbModelCatalog)
                .select(knbModelCatalog.maxInputBytes)
                .into(maxBytes)
                .where(cond.eq(knbModelCatalog.modelName, modelName)),
            )
            lookup.when('NO_DATA_FOUND', (missing) => missing.set(maxBytes, null))
          }),
      )
      body.ifThen(
        cond.or([
          cond.isNull(maxBytes),
          cond.lt(maxBytes, 1),
          cond.gt(maxBytes, 4000),
          cond.ne(maxBytes, odbOracle.trunc(maxBytes)),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(
            -20001,
            plsqlExpr.concat(
              'Configure max_input_bytes or KNOBA_MODEL_MAX_INPUT_BYTES for model ',
              modelName,
              ' (integer 1-4000).',
            ),
          ),
      )
    },
  )
  const { modelTokenizer, tokenBudget } = registerChunkingHelpers(pkg)
  const modelObject = pkg.proc(
    'model_object',
    { in: { modelName: odbType.string(128) }, out: { objectId: odbType.number() } },
    ({ params: { modelName, objectId }, body }) => {
      body.query(
        odbQuery()
          .selectFrom(miningModelObjects)
          .select(miningModelObjects.objectId)
          .into(objectId)
          .where(cond.eq(miningModelObjects.objectName, modelName))
          .where(cond.eq(miningModelObjects.objectType, 'MINING MODEL')),
      )
      body.when('NO_DATA_FOUND', (missing) =>
        missing.raiseApplicationError(-20001, odbLiteral('Installed model identity not found')),
      )
    },
  )
  const requireInstalledModel = pkg.proc(
    'require_installed_model',
    { in: { modelName: odbType.string(128) } },
    ({ params: { modelName }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.ifThen(cond.isNull(modelName), (missing) =>
        missing.raiseApplicationError(
          -20001,
          odbLiteral(
            'No indexing model is configured. Install and select an active model before indexing.',
          ),
        ),
      )
      body.query(
        odbQuery()
          .selectFrom(aiModelCatalog)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(aiModelCatalog.modelName, modelName))
          .where(cond.eq(aiModelCatalog.algorithm, 'ONNX'))
          .where(
            cond.not(incompleteModelInstall(aiModelCatalog.as('user_mining_models').modelName)),
          ),
      )
      body.ifThen(cond.ne(count, 1), (missing) =>
        missing.raiseApplicationError(
          -20001,
          odbLiteral(
            'Indexing model is not installed or its installation is incomplete. Install and select a model before retrying.',
          ),
        ),
      )
    },
  )
  return {
    incompleteModelInstall,
    modelPrefixes,
    validateEmbedding,
    modelInputLimit,
    modelTokenizer,
    tokenBudget,
    modelObject,
    requireInstalledModel,
  }
}

export function registerModelServices(
  pkg: Pick<Package, 'proc'>,
  helpers: ReturnType<typeof registerModelHelpers>,
  indexing: ReturnType<typeof registerIndexActions>,
) {
  const { incompleteModelInstall } = helpers
  const { reindex } = indexing
  const listModels = pkg.proc(
    'list_models',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset(), activeModel: odbType.string(128) },
    },
    ({ params: { after, limit, items, activeModel }, body }) => {
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
          .into(activeModel)
          .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL')),
      )
      const models = aiModelCatalog.as('m')
      const installs = knbModelInstalls.as('i')
      const jobs = knbJobs.as('j')
      const newer = knbJobs.as('newer')
      const name = odbOracle.caseWhen(
        cond.isNotNull(models.modelName),
        models.modelName,
        installs.modelName,
        'VARCHAR2',
      )
      const rows = odbTable('model_rows', (table) => ({
        modelName: table.string(128).primaryKey(),
        status: table.string(32).notNull(),
        error: table.string(2000),
      }))
      const modelStatus = odbOracle.caseWhen(
        cond.eq(installs.status, 'QUEUED'),
        odbLiteral('INSTALL_QUEUED'),
        odbOracle.caseWhen(
          cond.eq(installs.status, 'RUNNING'),
          odbLiteral('INSTALL_RUNNING'),
          odbOracle.caseWhen(
            cond.or([cond.eq(installs.status, 'FAILED'), cond.isNull(models.modelName)]),
            odbLiteral('INSTALL_FAILED'),
            odbOracle.caseWhen(
              cond.or([cond.eq(installs.reindexAfterInstall, 'Y'), cond.eq(jobs.status, 'QUEUED')]),
              odbLiteral('REINDEX_QUEUED'),
              odbOracle.caseWhen(
                cond.eq(jobs.status, 'RUNNING'),
                odbLiteral('REINDEX_RUNNING'),
                odbOracle.caseWhen(
                  cond.eq(jobs.status, 'COMPLETE'),
                  odbLiteral('REINDEX_COMPLETE'),
                  odbOracle.caseWhen(
                    cond.or([cond.eq(jobs.status, 'FAILED'), cond.eq(jobs.status, 'CANCELLED')]),
                    odbLiteral('REINDEX_FAILED'),
                    odbLiteral('INSTALLED'),
                    'VARCHAR2',
                  ),
                  'VARCHAR2',
                ),
                'VARCHAR2',
              ),
              'VARCHAR2',
            ),
            'VARCHAR2',
          ),
          'VARCHAR2',
        ),
        'VARCHAR2',
      )
      const source = odbQuery()
        .selectFrom(models)
        .fullJoin(
          installs,
          cond.and([
            cond.eq(models.modelName, installs.modelName),
            cond.eq(models.algorithm, 'ONNX'),
          ]),
        )
        .leftJoin(jobs, cond.and([cond.eq(jobs.modelName, name), cond.eq(jobs.jobType, 'REINDEX')]))
        .leftJoin(
          newer,
          cond.and([
            cond.eq(newer.modelName, jobs.modelName),
            cond.eq(newer.jobType, 'REINDEX'),
            cond.or([
              cond.gt(newer.createdAt, jobs.createdAt),
              cond.and([cond.eq(newer.createdAt, jobs.createdAt), cond.gt(newer.id, jobs.id)]),
            ]),
          ]),
        )
        .selectAs(name, resultField('modelName', 'string', { nullable: false }))
        .selectAs(modelStatus, resultField('status', 'string', { nullable: false }))
        .selectAs(
          odbOracle.caseWhen(
            cond.isNotNull(installs.error),
            installs.error,
            jobs.error,
            'VARCHAR2',
          ),
          resultField('error', 'string'),
        )
        .where(cond.or([cond.isNull(models.modelName), cond.eq(models.algorithm, 'ONNX')]))
        .where(cond.isNull(newer.id))
      body.openFor(
        items,
        odbQuery()
          .selectFromSubquery(rows, source)
          .select([rows.modelName, rows.status, rows.error])
          .orderBy(rows.modelName)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listModels, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/models',
    module: 'knoba',
    basePath: '/knoba',
    query: { cursor: listModels.parameters.after, limit: listModels.parameters.limit },
    response: {
      items: listModels.parameters.items,
      activeModel: listModels.parameters.activeModel,
    },
  })

  const listModelCatalog = pkg.proc(
    'list_model_catalog',
    {
      in: { after: odbType.json(), limit: odbType.integer(), search: odbType.string(255) },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, search, items }, body }) => {
      const catalog = knbModelCatalog.as('knb_model_catalog')
      const settings = settingsStore.as('settings')
      const installations = knbModelInstalls.as('installation')
      const installedModels = aiModelCatalog.as('model')
      const running = cond.exists(
        odbQuery()
          .selectFrom(installations)
          .select(installations.modelName)
          .where(cond.eq(installations.modelName, catalog.modelName))
          .where(
            cond.or([
              cond.eq(installations.status, 'QUEUED'),
              cond.eq(installations.status, 'RUNNING'),
            ]),
          ),
      )
      const installed = cond.exists(
        odbQuery()
          .selectFrom(installedModels)
          .select(installedModels.modelName)
          .where(cond.eq(installedModels.modelName, catalog.modelName)),
      )
      const failed = cond.exists(
        odbQuery()
          .selectFrom(installations)
          .select(installations.modelName)
          .where(cond.eq(installations.modelName, catalog.modelName))
          .where(cond.eq(installations.status, 'FAILED')),
      )
      const configured = cond.exists(
        odbQuery()
          .selectFrom(settings)
          .select(settings.id)
          .where(cond.eq(settings.id, catalog.settingId))
          .where(cond.isNotNull(settings.value)),
      )
      body.openFor(
        items,
        odbQuery()
          .selectFrom(knbModelCatalog)
          .select([
            knbModelCatalog.id,
            knbModelCatalog.modelName,
            knbModelCatalog.label,
            knbModelCatalog.languages,
            knbModelCatalog.dimensions,
            knbModelCatalog.sizeMb,
            knbModelCatalog.license,
          ])
          .selectAs(
            odbOracle.caseWhen(
              running,
              odbLiteral('INSTALLING'),
              odbOracle.caseWhen(
                failed,
                odbLiteral('FAILED'),
                odbOracle.caseWhen(
                  installed,
                  odbLiteral('INSTALLED'),
                  odbOracle.caseWhen(
                    configured,
                    odbLiteral('AVAILABLE'),
                    odbLiteral('UNAVAILABLE'),
                    'VARCHAR2',
                  ),
                  'VARCHAR2',
                ),
                'VARCHAR2',
              ),
              'VARCHAR2',
            ),
            resultField('availability', 'string', { nullable: false }),
          )
          .where(
            cond.or([cond.isNull(search), cond.regexpLike(knbModelCatalog.label, search, 'i')]),
          )
          .orderBy(knbModelCatalog.id)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listModelCatalog, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/models/catalog',
    module: 'knoba',
    basePath: '/knoba',
    query: {
      cursor: listModelCatalog.parameters.after,
      limit: listModelCatalog.parameters.limit,
      search: listModelCatalog.parameters.search,
    },
    response: { items: listModelCatalog.parameters.items },
  })

  const listModelInstalls = pkg.proc(
    'list_model_installs',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(knbModelInstalls)
          .select([
            knbModelInstalls.modelName,
            knbModelInstalls.status,
            knbModelInstalls.error,
            knbModelInstalls.updatedAt,
          ])
          .orderBy(knbModelInstalls.modelName)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listModelInstalls, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/models/installs',
    module: 'knoba',
    basePath: '/knoba',
    query: {
      cursor: listModelInstalls.parameters.after,
      limit: listModelInstalls.parameters.limit,
    },
    response: { items: listModelInstalls.parameters.items },
  })

  const installModel = pkg.proc(
    'install_model',
    {
      in: {
        catalogId: odbType.string(64),
        modelName: odbType.string(123),
        uri: odbType.string(2000),
        reindexAfterInstall: odbType.boolean(),
      },
    },
    ({ params: { catalogId, modelName, uri, reindexAfterInstall }, body }) => {
      const {
        name,
        settingId,
        entryName,
        temporarySource,
        reindexRequested,
        existingStatus,
        count,
      } = body.variables({
        name: odbType.string(123),
        settingId: odbType.string(128),
        entryName: odbType.string(255),
        temporarySource: odbType.string(1),
        reindexRequested: odbType.string(1),
        existingStatus: odbType.string(16),
        count: odbType.integer(),
      })
      body.set(reindexRequested, odbLiteral('N'))
      body.ifThen(cond.eq(reindexAfterInstall, true), (requested) =>
        requested.set(reindexRequested, odbLiteral('Y')),
      )
      body.ifThen(
        cond.isNotNull(catalogId),
        (catalog) => {
          catalog.ifThen(cond.or([cond.isNotNull(modelName), cond.isNotNull(uri)]), (invalid) =>
            invalid.invalid('KNOBA_MODEL_SOURCE_INVALID'),
          )
          catalog.block((find) => {
            const modelCatalog = knbModelCatalog.as('catalog')
            const sourceSettings = settingsStore.as('settings')
            find.query(
              odbQuery()
                .selectFrom(modelCatalog)
                .join(sourceSettings, cond.eq(sourceSettings.id, modelCatalog.settingId))
                .select([modelCatalog.modelName, modelCatalog.settingId, modelCatalog.entryName])
                .into(name, settingId, entryName)
                .where(cond.eq(modelCatalog.id, catalogId))
                .where(cond.isNotNull(sourceSettings.value))
                .forUpdate(),
            )
            find.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_MODEL_UNAVAILABLE'))
          })
          catalog.set(temporarySource, odbLiteral('N'))
        },
        (custom) => {
          validateModelInstallRequest(custom, modelName, uri, 'onnx')
          custom.set(name, odbOracle.upper(modelName))
          custom.set(
            settingId,
            plsqlExpr.concat(
              'KNOBA_INSTALL_',
              odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())),
            ),
          )
          custom.set(temporarySource, odbLiteral('Y'))
        },
      )
      body.block((queue) => {
        queue.block((existing) => {
          existing.query(
            odbQuery()
              .selectFrom(knbModelInstalls)
              .select(knbModelInstalls.status)
              .into(existingStatus)
              .where(cond.eq(knbModelInstalls.modelName, name))
              .forUpdate(),
          )
          existing.when('NO_DATA_FOUND', (missing) => missing.set(existingStatus, null))
        })
        queue.ifThen(
          cond.or([cond.eq(existingStatus, 'QUEUED'), cond.eq(existingStatus, 'RUNNING')]),
          (busy) => busy.conflict('KNOBA_MODEL_INSTALL_ACTIVE'),
        )
        queue.query(
          odbQuery()
            .selectFrom(aiModelCatalog)
            .select(odbOracle.count())
            .into(count)
            .where(cond.eq(aiModelCatalog.modelName, name)),
        )
        queue.ifThen(cond.gt(count, 0), (exists) => {
          exists.query(
            odbQuery()
              .selectFrom(aiModelCatalog)
              .select(odbOracle.count())
              .into(count)
              .where(cond.eq(aiModelCatalog.modelName, name))
              .where(cond.eq(aiModelCatalog.algorithm, 'ONNX')),
          )
          exists.ifThen(
            cond.or([
              cond.isNull(existingStatus),
              cond.ne(existingStatus, 'FAILED'),
              cond.eq(count, 0),
            ]),
            (conflict) => conflict.conflict('KNOBA_MODEL_ALREADY_INSTALLED'),
          )
        })
        queue.ifThen(
          cond.isNull(existingStatus),
          (first) =>
            first.insertInto(knbModelInstalls, {
              modelName: name,
              settingId,
              entryName,
              temporarySource,
              reindexAfterInstall: reindexRequested,
              status: 'QUEUED',
            }),
          (retry) =>
            retry.query(
              odbQuery()
                .updateTable(knbModelInstalls)
                .set({
                  settingId,
                  entryName,
                  temporarySource,
                  reindexAfterInstall: reindexRequested,
                  status: 'QUEUED',
                  error: null,
                  updatedAt: odbOracle.utcNow(),
                })
                .where(cond.eq(knbModelInstalls.modelName, name)),
            ),
        )
        queue.ifThen(cond.eq(temporarySource, 'Y'), (custom) =>
          custom.call(
            odbSettings.write(settingId, uri, odbLiteral('{"secret":"Y","type":"string"}')),
          ),
        )
        queue.when('DUP_VAL_ON_INDEX', (busy) => busy.conflict('KNOBA_MODEL_INSTALL_ACTIVE'))
      })
    },
  )
  defineService(installModel, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'POST',
    path: '/models',
    module: 'knoba',
    basePath: '/knoba',
    body: {
      catalogId: installModel.parameters.catalogId,
      modelName: installModel.parameters.modelName,
      uri: installModel.parameters.uri,
      reindexAfterInstall: installModel.parameters.reindexAfterInstall,
    },
  })

  const selectModel = pkg.proc(
    'select_model',
    {
      in: { modelName: odbType.string(128) },
      out: { jobId: odbType.guid() },
    },
    ({ params: { modelName, jobId }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.call(reindex.invoke(jobId, count))
      body.query(
        odbQuery()
          .selectFrom(aiModelCatalog)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(aiModelCatalog.modelName, odbOracle.upper(modelName)))
          .where(cond.eq(aiModelCatalog.algorithm, 'ONNX'))
          .where(
            cond.not(incompleteModelInstall(aiModelCatalog.as('user_mining_models').modelName)),
          ),
      )
      body.ifThen(cond.ne(count, 1), (missing) =>
        missing.raiseApplicationError(-20001, odbLiteral('Installed ONNX model not found')),
      )
      body.query(
        odbQuery()
          .updateTable(knbJobs)
          .set({ modelName: odbOracle.upper(modelName) })
          .where(cond.eq(knbJobs.id, jobId)),
      )
      body.call(
        odbSettings.updateValue(odbLiteral('KNOBA_ACTIVE_MODEL'), odbOracle.upper(modelName)),
      )
    },
  )
  defineService(selectModel, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'PUT',
    path: '/models/active',
    module: 'knoba',
    basePath: '/knoba',
    body: { modelName: selectModel.parameters.modelName },
    response: { jobId: selectModel.parameters.jobId },
  })

  pkg.proc('install_model_job', {}, ({ body }) => {
    const {
      handle,
      lockResult,
      lockHeld,
      uri,
      meta,
      embedding,
      embeddingArray,
      actualDimensions,
      error,
      output,
      failureCount,
      count,
      createdModel,
      jobId,
    } = body.variables({
      handle: odbType.string(128),
      lockResult: odbType.number(),
      lockHeld: odbType.boolean(),
      uri: odbSettings.types.value,
      meta: odbSettings.types.meta,
      embedding: odbType.clob(),
      embeddingArray: odbJson.array,
      actualDimensions: odbType.number(),
      error: odbType.string(2000),
      output: odbType.string(4000),
      failureCount: odbType.integer(),
      count: odbType.integer(),
      createdModel: odbType.boolean(),
      jobId: odbType.guid(),
    })
    body.set(lockHeld, false)
    body.set(failureCount, 0)
    body.set(output, null)
    body.call(
      odbDbmsLock.allocate(
        plsqlExpr.concat(
          'KNOBA_MODEL_INSTALL_',
          odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('CURRENT_SCHEMA')),
        ),
        handle,
      ),
    )
    body.set(lockResult, odbDbmsLock.request(handle))
    body.ifThen(cond.eq(lockResult, 1), (busy) => busy.return())
    body.ifThen(cond.ne(lockResult, 0), (failed) =>
      failed.raiseApplicationError(
        -20001,
        odbLiteral('Unable to acquire the model installation lock'),
      ),
    )
    body.set(lockHeld, true)
    body.query(
      odbQuery()
        .updateTable(knbModelInstalls)
        .set({ status: 'QUEUED', updatedAt: odbOracle.utcNow() })
        .where(cond.eq(knbModelInstalls.status, 'RUNNING')),
    )
    body.commit()
    const pending = knbModelInstalls.as('pending')
    const catalog = knbModelCatalog.as('catalog')
    body.forQuery(
      'installation',
      odbQuery()
        .selectFrom(pending)
        .leftJoin(catalog, cond.eq(catalog.modelName, pending.modelName))
        .select([
          pending.modelName,
          pending.settingId,
          pending.entryName,
          pending.temporarySource,
          catalog.id,
          catalog.dimensions,
        ])
        .where(cond.eq(pending.status, 'QUEUED'))
        .orderBy(pending.createdAt)
        .orderBy(pending.modelName),
      (installation, loop) => {
        const name = installation.column('model_name')
        const source = installation.column('setting_id')
        const entry = installation.column('entry_name')
        const temporary = installation.column('temporary_source')
        const expectedDimensions = installation.column('dimensions')
        const installationError = odbLiteral(
          'Installation failed. Check the model, database grants and network access.',
        )
        loop.set(uri, null)
        loop.set(meta, null)
        loop.set(embedding, null)
        loop.set(embeddingArray, null)
        loop.set(actualDimensions, null)
        loop.set(createdModel, false)
        loop.set(error, installationError)
        loop.query(
          odbQuery()
            .updateTable(knbModelInstalls)
            .set({ status: 'RUNNING', error: null, updatedAt: odbOracle.utcNow() })
            .where(cond.eq(knbModelInstalls.modelName, name)),
        )
        loop.commit()
        loop.block((work) => {
          work.query(
            odbQuery()
              .selectFrom(aiModelCatalog)
              .select(odbOracle.count())
              .into(count)
              .where(cond.eq(aiModelCatalog.modelName, name))
              .where(cond.eq(aiModelCatalog.algorithm, 'ONNX')),
          )
          work.ifThen(cond.eq(count, 0), (load) => {
            load.call(odbSettings.read(source, uri, meta))
            load.ifThen(
              cond.isNull(entry),
              (onnx) => onnx.call(odbAIModels.install(name, uri)),
              (zip) => zip.call(odbAIModels.installZip(name, uri, entry)),
            )
            load.set(createdModel, true)
          })
          work.set(error, odbLiteral('Installed model could not generate a test embedding.'))
          work.call(odbAIModels.embed(name, odbLiteral('model installation test'), embedding))
          work.ifThen(cond.isNull(embedding), (invalid) => {
            invalid.set(error, odbLiteral('Installed model returned no embedding.'))
            invalid.raiseApplicationError(-20001, error)
          })
          work.set(error, odbLiteral('Installed model returned a malformed embedding.'))
          work.set(embeddingArray, odbJson.parseArray(embedding))
          work.set(actualDimensions, odbJson.getSize(embeddingArray))
          work.ifThen(cond.lte(actualDimensions, 0), (invalid) => {
            invalid.set(error, odbLiteral('Installed model returned an empty embedding.'))
            invalid.raiseApplicationError(-20001, error)
          })
          work.ifThen(
            cond.and([
              cond.isNotNull(expectedDimensions),
              cond.ne(actualDimensions, expectedDimensions),
            ]),
            (invalid) => {
              invalid.set(
                error,
                plsqlExpr.concat(
                  'Embedding dimensions mismatch. Expected ',
                  odbOracle.toChar(expectedDimensions),
                  '; received ',
                  odbOracle.toChar(actualDimensions),
                  '.',
                ),
              )
              invalid.raiseApplicationError(-20001, error)
            },
          )
          work.ifThen(cond.isNotNull(installation.column('id')), (catalogModel) => {
            catalogModel.set(
              error,
              odbLiteral(
                'Tokenizer installation failed. Check its URL, checksum and network access.',
              ),
            )
            catalogModel.call(knbCatalogSetup.installVocabulary(installation.column('id')))
          })
          work.set(error, installationError)
          work.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporaryLob) =>
            temporaryLob.call(odbDbmsLob.freeTemporary(embedding)),
          )
          work.set(embedding, null)
          work.ifThen(cond.eq(temporary, 'Y'), (custom) => custom.call(odbSettings.remove(source)))
          work.query(
            odbQuery()
              .updateTable(knbModelInstalls)
              .set({
                status: 'INSTALLED',
                dimensions: actualDimensions,
                error: null,
                updatedAt: odbOracle.utcNow(),
              })
              .where(cond.eq(knbModelInstalls.modelName, name)),
          )
          work.commit()
          work.whenOthers((failed) => {
            failed.rollback()
            failed.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporaryLob) =>
              temporaryLob.call(odbDbmsLob.freeTemporary(embedding)),
            )
            failed.set(embedding, null)
            failed.ifThen(cond.eq(createdModel, true), (owned) =>
              owned.block((cleanup) => {
                cleanup.query(
                  odbQuery()
                    .selectFrom(aiModelCatalog)
                    .select(odbOracle.count())
                    .into(count)
                    .where(cond.eq(aiModelCatalog.modelName, name))
                    .where(cond.eq(aiModelCatalog.algorithm, 'ONNX')),
                )
                cleanup.ifThen(cond.gt(count, 0), (present) =>
                  present.call(odbDbmsVector.dropModel(name)),
                )
                cleanup.whenOthers((removeFailed) =>
                  removeFailed.set(
                    error,
                    odbOracle.substr(
                      plsqlExpr.concat(
                        error,
                        ' Database model cleanup failed; retry will revalidate the retained model.',
                      ),
                      1,
                      2000,
                    ),
                  ),
                )
              }),
            )
            failed.ifThen(cond.eq(temporary, 'Y'), (custom) =>
              custom.call(odbSettings.remove(source)),
            )
            failed.query(
              odbQuery()
                .updateTable(knbModelInstalls)
                .set({
                  status: 'FAILED',
                  error,
                  updatedAt: odbOracle.utcNow(),
                })
                .where(cond.eq(knbModelInstalls.modelName, name)),
            )
            failed.commit()
            failed.set(failureCount, plsqlExpr.add(failureCount, 1))
            failed.set(
              output,
              odbOracle.substrb(
                plsqlExpr.concat(output, name, ': ', error, odbOracle.chr(10)),
                -4000,
              ),
            )
          })
        })
      },
    )
    const ready = knbModelInstalls.as('ready')
    body.forQuery(
      'requested',
      odbQuery()
        .selectFrom(ready)
        .select([ready.modelName])
        .where(cond.eq(ready.status, 'INSTALLED'))
        .where(cond.eq(ready.reindexAfterInstall, 'Y'))
        .orderBy(ready.createdAt)
        .orderBy(ready.modelName),
      (requested, loop) => {
        const name = requested.column('model_name')
        loop.block((request) => {
          request.call(selectModel.invoke(name, jobId))
          request.query(
            odbQuery()
              .updateTable(knbModelInstalls)
              .set({ reindexAfterInstall: 'N', error: null, updatedAt: odbOracle.utcNow() })
              .where(cond.eq(knbModelInstalls.modelName, name)),
          )
          request.commit()
          request.whenOthers((failed) => {
            failed.rollback()
            failed.ifThen(
              cond.or([
                cond.gt(
                  odbOracle.instr(
                    odbOracle.sqlerrm(),
                    odbLiteral('ODB_ERROR|CONFLICT|KNOBA_INDEXING_BUSY'),
                  ),
                  0,
                ),
                cond.gt(
                  odbOracle.instr(
                    odbOracle.sqlerrm(),
                    odbLiteral('ODB_ERROR|CONFLICT|KNOBA_REINDEX_ACTIVE'),
                  ),
                  0,
                ),
              ]),
              (busy) => busy.set(jobId, null),
              (unexpected) => {
                unexpected.query(
                  odbQuery()
                    .updateTable(knbModelInstalls)
                    .set({
                      reindexAfterInstall: 'N',
                      error: 'Automatic reindex could not be started. Use Reindex to try again.',
                      updatedAt: odbOracle.utcNow(),
                    })
                    .where(cond.eq(knbModelInstalls.modelName, name)),
                )
                unexpected.commit()
                unexpected.raise()
              },
            )
          })
        })
      },
    )
    body.set(lockResult, odbDbmsLock.release(handle))
    body.ifThen(cond.ne(lockResult, 0), (failed) =>
      failed.raiseApplicationError(
        -20001,
        odbLiteral('Unable to release the model installation lock'),
      ),
    )
    body.set(lockHeld, false)
    body.ifThen(cond.gt(failureCount, 0), (failed) => {
      failed.call(odbDbmsOutput.putLine(output))
      failed.raiseApplicationError(
        -20001,
        plsqlExpr.concat(
          odbOracle.toChar(failureCount),
          ' model installation(s) failed. See installation statuses and job output.',
        ),
      )
    })
    body.whenOthers((failed) => {
      failed.rollback()
      failed.ifThen(cond.eq(lockHeld, true), (locked) => {
        locked.set(lockResult, odbDbmsLock.release(handle))
        locked.ifThen(cond.ne(lockResult, 0), (releaseFailed) =>
          releaseFailed.call(
            odbDbmsOutput.putLine(odbLiteral('Unable to release the model installation lock')),
          ),
        )
      })
      failed.raise()
    })
  })
}
