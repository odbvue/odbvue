import {
  cond,
  defineService,
  odbAIModels,
  aiModelCatalog,
  aiHuggingFaceModels,
  aiHuggingFaceState,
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
  odbUtlI18n,
  odbUtlRaw,
  plsqlExpr,
  settingsStore,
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
  const { modelTokenizer, tokenBudget } = registerChunkingHelpers(pkg)
  const modelInputLimit = pkg.proc(
    'model_input_limit',
    { in: { modelName: odbType.string(128) }, out: { maxBytes: odbType.number() } },
    ({ params: { modelName, maxBytes }, body }) => {
      const { configured, values, vocabularyName, maxInputTokens, sourceKind } = body.variables({
        configured: odbType.clob(),
        values: odbJson.object,
        vocabularyName: odbType.string(128),
        maxInputTokens: odbType.number(),
        sourceKind: odbType.string(16),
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
        (catalog) => {
          catalog.block((lookup) => {
            lookup.query(
              odbQuery()
                .selectFrom(knbModelCatalog)
                .select([knbModelCatalog.maxInputBytes, knbModelCatalog.sourceKind])
                .into(maxBytes, sourceKind)
                .where(cond.eq(knbModelCatalog.modelName, modelName)),
            )
            lookup.when('NO_DATA_FOUND', (missing) => missing.set(maxBytes, null))
          })
          catalog.ifThen(cond.isNull(maxBytes), (fallback) => {
            fallback.call(modelTokenizer.invoke(modelName, vocabularyName, maxInputTokens))
            fallback.ifThen(
              cond.and([
                cond.isNull(vocabularyName),
                cond.ne(odbOracle.nvl(sourceKind, odbLiteral('OCI')), 'HUGGINGFACE'),
              ]),
              (missing) =>
                missing.raiseApplicationError(
                  -20001,
                  plsqlExpr.concat(
                    'Configure a matching vocabulary and token budget or an explicit input byte limit for model ',
                    modelName,
                    '.',
                  ),
                ),
            )
            fallback.ifThen(
              cond.eq(odbJson.has(values, odbLiteral('*')), true),
              (configuredDefault) =>
                configuredDefault.set(maxBytes, odbJson.getNumber(values, odbLiteral('*'))),
              (defaultLimit) => defaultLimit.set(maxBytes, 512),
            )
          })
        },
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
              'Invalid input byte limit for model ',
              modelName,
              ' (KNOBA_MODEL_MAX_INPUT_BYTES overrides, catalog limit, and default must be integers 1-4000).',
            ),
          ),
      )
    },
  )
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
  const { incompleteModelInstall, modelInputLimit, modelPrefixes, validateEmbedding } = helpers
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

  const searchHuggingFace = pkg.proc(
    'search_huggingface',
    {
      in: { search: odbType.string(255), after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset(), refreshedAt: odbType.string(40) },
    },
    ({ params: { search, after, limit, items, refreshedAt }, body }) => {
      const { sources, meta, cachedSources } = body.variables({
        sources: odbSettings.types.value,
        meta: odbSettings.types.meta,
        cachedSources: odbType.string(2000),
      })
      body.call(odbSettings.read(odbLiteral('KNOBA_HUGGINGFACE_REPOSITORIES'), sources, meta))
      body.query(
        odbQuery()
          .selectFrom(aiHuggingFaceState)
          .select([
            aiHuggingFaceState.repositories,
            odbOracle.toChar(
              aiHuggingFaceState.refreshedAt,
              odbLiteral('YYYY-MM-DD"T"HH24:MI:SS"Z"'),
            ),
          ])
          .into(cachedSources, refreshedAt)
          .where(cond.eq(aiHuggingFaceState.id, 'catalog')),
      )
      body.ifThen(
        cond.or([
          cond.isNull(sources),
          cond.eq(sources, '[]'),
          cond.isNull(cachedSources),
          cond.isNull(refreshedAt),
          cond.ne(cachedSources, sources),
        ]),
        (missing) =>
          missing.raiseApplicationError(
            -20001,
            odbLiteral('Configure and refresh Hugging Face collections with ov ss'),
          ),
      )
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(aiHuggingFaceModels)
          .select([
            aiHuggingFaceModels.id,
            aiHuggingFaceModels.repository,
            aiHuggingFaceModels.revision,
            aiHuggingFaceModels.modelPath,
            aiHuggingFaceModels.label,
            aiHuggingFaceModels.languages,
            aiHuggingFaceModels.license,
            aiHuggingFaceModels.dimensions,
            aiHuggingFaceModels.modelSizeBytes,
            aiHuggingFaceModels.modelSha256,
            aiHuggingFaceModels.distanceMetric,
            aiHuggingFaceModels.upstreamRepository,
            aiHuggingFaceModels.upstreamRevision,
          ])
          .selectAs(
            aiHuggingFaceModels.repository,
            resultField('modelRepository', 'string', { nullable: false }),
          )
          .selectAs(
            aiHuggingFaceModels.revision,
            resultField('modelRevision', 'string', { nullable: false }),
          )
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(aiHuggingFaceModels.label), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(aiHuggingFaceModels.modelPath), term), 0),
              cond.gt(
                odbOracle.instr(odbOracle.lower(aiHuggingFaceModels.upstreamRepository), term),
                0,
              ),
            ]),
          )
          .orderBy(aiHuggingFaceModels.id)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(searchHuggingFace, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/models/huggingface',
    module: 'knoba',
    basePath: '/knoba',
    query: {
      search: searchHuggingFace.parameters.search,
      cursor: searchHuggingFace.parameters.after,
      limit: searchHuggingFace.parameters.limit,
    },
    response: {
      items: searchHuggingFace.parameters.items,
      refreshedAt: searchHuggingFace.parameters.refreshedAt,
    },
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

  const queueModelInstall = pkg.proc(
    'queue_model_install',
    { in: { catalogId: odbType.string(64), reindexAfterInstall: odbType.boolean() } },
    ({ params: { catalogId, reindexAfterInstall }, body }) => {
      const { name, reindexRequested, existingStatus, count } = body.variables({
        name: odbType.string(123),
        reindexRequested: odbType.string(1),
        existingStatus: odbType.string(16),
        count: odbType.integer(),
      })
      body.set(reindexRequested, odbLiteral('N'))
      body.ifThen(cond.eq(reindexAfterInstall, true), (requested) =>
        requested.set(reindexRequested, odbLiteral('Y')),
      )
      body.block((find) => {
        find.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select(knbModelCatalog.modelName)
            .into(name)
            .where(cond.eq(knbModelCatalog.id, catalogId))
            .where(cond.eq(knbModelCatalog.sourceKind, 'HUGGINGFACE'))
            .forUpdate(),
        )
        find.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_MODEL_UNAVAILABLE'))
      })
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
              reindexAfterInstall: reindexRequested,
              status: 'QUEUED',
            }),
          (retry) =>
            retry.query(
              odbQuery()
                .updateTable(knbModelInstalls)
                .set({
                  reindexAfterInstall: reindexRequested,
                  status: 'QUEUED',
                  error: null,
                  updatedAt: odbOracle.utcNow(),
                })
                .where(cond.eq(knbModelInstalls.modelName, name)),
            ),
        )
        queue.when('DUP_VAL_ON_INDEX', (busy) => busy.conflict('KNOBA_MODEL_INSTALL_ACTIVE'))
      })
    },
  )

  const installHuggingFace = pkg.proc(
    'install_huggingface',
    {
      in: {
        repository: odbType.string(255),
        revision: odbType.string(40),
        path: odbType.string(255),
        reindexAfterInstall: odbType.boolean(),
      },
    },
    ({ params: { repository, revision, path, reindexAfterInstall }, body }) => {
      const {
        manifest,
        valid,
        data,
        provenance,
        provenanceModel,
        existing,
        id,
        modelName,
        sources,
        sourcesMeta,
        sourceList,
        allowed,
        label,
        languages,
        license,
        distanceMetric,
        sizeMb,
        passagePrefix,
        queryPrefix,
      } = body.variables({
        manifest: odbType.clob(),
        valid: odbType.boolean(),
        data: odbJson.object,
        provenance: odbJson.object,
        provenanceModel: odbJson.object,
        existing: odbType.clob(),
        id: odbType.string(64),
        modelName: odbType.string(123),
        sources: odbType.clob(),
        sourcesMeta: odbSettings.types.meta,
        sourceList: odbJson.array,
        allowed: odbType.boolean(),
        label: odbType.string(128),
        languages: odbType.string(128),
        license: odbType.string(64),
        distanceMetric: odbType.string(16),
        sizeMb: odbType.number(),
        passagePrefix: odbType.string(64),
        queryPrefix: odbType.string(64),
      })
      body.call(
        odbSettings.read(odbLiteral('KNOBA_HUGGINGFACE_REPOSITORIES'), sources, sourcesMeta),
      )
      body.set(sourceList, odbJson.parseArray(sources))
      body.set(allowed, false)
      body.forRange(
        'source_index',
        0,
        plsqlExpr.subtract(odbJson.getSize(sourceList), 1),
        (i, each) =>
          each.ifThen(cond.eq(odbJson.getString(sourceList, i), repository), (match) =>
            match.set(allowed, true),
          ),
      )
      body.ifThen(cond.ne(allowed, true), (invalid) =>
        invalid.invalid('KNOBA_HUGGINGFACE_UNSUPPORTED'),
      )
      body.call(odbAIModels.resolveHuggingFace(repository, revision, path, manifest, valid))
      body.ifThen(cond.ne(valid, true), (invalid) =>
        invalid.invalid('KNOBA_HUGGINGFACE_UNSUPPORTED'),
      )
      body.set(data, odbJson.parse(manifest))
      body.set(label, odbJson.getString(data, odbLiteral('label')))
      body.set(languages, odbJson.getString(data, odbLiteral('languages')))
      body.set(license, odbJson.getString(data, odbLiteral('license')))
      body.set(distanceMetric, odbJson.getString(data, odbLiteral('distanceMetric')))
      body.set(
        sizeMb,
        plsqlExpr.divide(odbJson.getNumber(data, odbLiteral('modelSizeBytes')), 1048576),
      )
      body.set(passagePrefix, odbJson.getString(data, odbLiteral('passagePrefix')))
      body.set(queryPrefix, odbJson.getString(data, odbLiteral('queryPrefix')))
      body.set(
        id,
        plsqlExpr.concat(
          'hf-',
          odbOracle.lower(
            odbOracle.substr(
              odbOracle.rawToHex(
                odbDbmsCrypto.hash(
                  odbUtlI18n.stringToRaw(
                    plsqlExpr.concat(repository, '@', revision, '/', path),
                    odbLiteral('AL32UTF8'),
                  ),
                  odbDbmsCrypto.HASH_SH256,
                ),
              ),
              1,
              32,
            ),
          ),
        ),
      )
      body.set(modelName, plsqlExpr.concat('HF_', odbOracle.upper(odbOracle.substr(id, 4))))
      body.set(existing, null)
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select(knbModelCatalog.sourceMetadata)
            .into(existing)
            .where(cond.eq(knbModelCatalog.id, id))
            .forUpdate(),
        )
        lookup.when('NO_DATA_FOUND', (missing) => missing.set(existing, null))
      })
      body.ifThen(
        cond.isNotNull(existing),
        (known) => {
          known.set(provenance, odbJson.parse(existing))
          known.set(
            provenanceModel,
            odbJson.asObject(odbJson.get(provenance, odbLiteral('manifest'))),
          )
          known.ifThen(
            cond.or([
              cond.ne(odbJson.getString(provenance, odbLiteral('repository')), repository),
              cond.ne(odbJson.getString(provenance, odbLiteral('revision')), revision),
              cond.ne(odbJson.getString(provenanceModel, odbLiteral('modelPath')), path),
            ]),
            (collision) => collision.conflict('KNOBA_MODEL_SOURCE_CONFLICT'),
          )
        },
        (create) => {
          create.insertInto(knbModelCatalog, {
            id,
            modelName,
            label,
            languages,
            dimensions: null,
            maxInputBytes: null,
            distanceMetric,
            sizeMb,
            license,
            passagePrefix,
            queryPrefix,
            sourceKind: 'HUGGINGFACE',
            sourceMetadata: plsqlExpr.jsonObject({ repository, revision, manifest }, 'CLOB', {
              formatJson: ['manifest'],
            }),
          })
        },
      )
      body.call(queueModelInstall.invoke(id, reindexAfterInstall))
      body.ifThen(cond.eq(odbDbmsLob.isTemporary(manifest), 1), (temporary) =>
        temporary.call(odbDbmsLob.freeTemporary(manifest)),
      )
      body.when('DUP_VAL_ON_INDEX', (busy) => {
        busy.ifThen(cond.eq(odbDbmsLob.isTemporary(manifest), 1), (temporary) =>
          temporary.call(odbDbmsLob.freeTemporary(manifest)),
        )
        busy.conflict('KNOBA_MODEL_INSTALL_ACTIVE')
      })
      body.whenOthers((failed) => {
        failed.ifThen(cond.eq(odbDbmsLob.isTemporary(manifest), 1), (temporary) =>
          temporary.call(odbDbmsLob.freeTemporary(manifest)),
        )
        failed.raise()
      })
    },
  )
  defineService(installHuggingFace, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'POST',
    path: '/models/huggingface',
    module: 'knoba',
    basePath: '/knoba',
    body: {
      repository: installHuggingFace.parameters.repository,
      revision: installHuggingFace.parameters.revision,
      path: installHuggingFace.parameters.path,
      reindexAfterInstall: installHuggingFace.parameters.reindexAfterInstall,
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
      embedding,
      embeddingArray,
      actualDimensions,
      error,
      output,
      failureCount,
      count,
      createdModel,
      jobId,
      sourceMetadata,
      sourceDocument,
      huggingFaceMetadata,
      resolvedRevision,
      artifactSize,
      artifactSha256,
      vocabularyRevision,
      vocabularySize,
      vocabularySha256,
      vocabularyVerified,
      huggingFaceDimensions,
      maxInputBytes,
      passagePrefix,
      queryPrefix,
      probeDimensions,
      probeValue,
      probeSum,
    } = body.variables({
      handle: odbType.string(128),
      lockResult: odbType.number(),
      lockHeld: odbType.boolean(),
      embedding: odbType.clob(),
      embeddingArray: odbJson.array,
      actualDimensions: odbType.number(),
      error: odbType.string(2000),
      output: odbType.string(4000),
      failureCount: odbType.integer(),
      count: odbType.integer(),
      createdModel: odbType.boolean(),
      jobId: odbType.guid(),
      sourceMetadata: odbJson.object,
      sourceDocument: odbJson.object,
      huggingFaceMetadata: odbType.clob(),
      resolvedRevision: odbType.string(40),
      artifactSize: odbType.number(),
      artifactSha256: odbType.string(64),
      vocabularyRevision: odbType.string(40),
      vocabularySize: odbType.number(),
      vocabularySha256: odbType.string(64),
      vocabularyVerified: odbType.boolean(),
      huggingFaceDimensions: odbType.integer(),
      maxInputBytes: odbType.number(),
      passagePrefix: odbType.string(64),
      queryPrefix: odbType.string(64),
      probeDimensions: odbType.number(),
      probeValue: odbJson.element,
      probeSum: odbType.number(),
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
          catalog.id,
          catalog.dimensions,
          catalog.sourceKind,
          catalog.sourceMetadata,
        ])
        .where(cond.eq(pending.status, 'QUEUED'))
        .orderBy(pending.createdAt)
        .orderBy(pending.modelName),
      (installation, loop) => {
        const name = installation.column('model_name')
        const expectedDimensions = installation.column('dimensions')
        const installationError = odbLiteral(
          'Installation failed. Check the model, database grants and network access.',
        )
        loop.set(embedding, null)
        loop.set(embeddingArray, null)
        loop.set(actualDimensions, null)
        loop.set(huggingFaceMetadata, null)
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
            load.ifThen(
              cond.eq(installation.column('source_kind'), 'HUGGINGFACE'),
              (huggingFace) => {
                huggingFace.set(
                  sourceMetadata,
                  odbJson.parse(installation.column('source_metadata')),
                )
                huggingFace.set(
                  sourceDocument,
                  odbJson.asObject(odbJson.get(sourceMetadata, odbLiteral('manifest'))),
                )
                const str = (key: string) => odbJson.getString(sourceDocument, odbLiteral(key))
                huggingFace.call(
                  odbAIModels.installHuggingFaceFrom(
                    name,
                    str('modelRepository'),
                    str('modelRevision'),
                    str('modelPath'),
                    str('vocabularyRepository'),
                    str('vocabularyRevision'),
                    str('vocabularyPath'),
                    str('vocabularySha256'),
                    huggingFaceMetadata,
                    resolvedRevision,
                    artifactSize,
                    artifactSha256,
                    vocabularyRevision,
                    vocabularySize,
                    vocabularySha256,
                    vocabularyVerified,
                    huggingFaceDimensions,
                  ),
                )
                huggingFace.set(createdModel, true)
                huggingFace.ifThen(
                  cond.or([
                    cond.ne(resolvedRevision, str('modelRevision')),
                    cond.and([
                      cond.isNotNull(str('modelSha256')),
                      cond.ne(artifactSha256, str('modelSha256')),
                    ]),
                    cond.ne(
                      artifactSize,
                      odbJson.getNumber(sourceDocument, odbLiteral('modelSizeBytes')),
                    ),
                    cond.and([
                      cond.isNotNull(str('vocabularyRepository')),
                      cond.or([
                        cond.ne(vocabularyRevision, str('vocabularyRevision')),
                        cond.ne(vocabularySha256, str('vocabularySha256')),
                        cond.ne(vocabularyVerified, true),
                      ]),
                    ]),
                    cond.and([
                      cond.isNotNull(expectedDimensions),
                      cond.ne(huggingFaceDimensions, expectedDimensions),
                    ]),
                  ]),
                  (invalid) => {
                    invalid.set(
                      error,
                      odbLiteral('Installed model does not match its source metadata.'),
                    )
                    invalid.raiseApplicationError(-20001, error)
                  },
                )
                huggingFace.ifThen(
                  cond.eq(odbDbmsLob.isTemporary(huggingFaceMetadata), 1),
                  (temporaryLob) =>
                    temporaryLob.call(odbDbmsLob.freeTemporary(huggingFaceMetadata)),
                )
                huggingFace.set(huggingFaceMetadata, null)
                huggingFace.call(
                  odbJson.put(sourceDocument, odbLiteral('modelSha256'), artifactSha256),
                )
                huggingFace.call(
                  odbJson.put(sourceMetadata, odbLiteral('manifest'), sourceDocument),
                )
                huggingFace.set(huggingFaceMetadata, odbJson.toClob(sourceMetadata))
                huggingFace.query(
                  odbQuery()
                    .updateTable(knbModelCatalog)
                    .set({ sourceMetadata: huggingFaceMetadata })
                    .where(cond.eq(knbModelCatalog.id, installation.column('id'))),
                )
                huggingFace.call(odbDbmsLob.freeTemporary(huggingFaceMetadata))
                huggingFace.set(huggingFaceMetadata, null)
              },
              (invalid) =>
                invalid.raiseApplicationError(-20001, odbLiteral('Unsupported model source')),
            )
          })
          work.ifThen(
            cond.and([
              cond.gt(count, 0),
              cond.eq(installation.column('source_kind'), 'HUGGINGFACE'),
            ]),
            (retained) => {
              retained.set(
                error,
                odbLiteral(
                  'Cannot verify an existing Hugging Face model; remove it before retrying.',
                ),
              )
              retained.raiseApplicationError(-20001, error)
            },
          )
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
          work.ifThen(cond.eq(installation.column('source_kind'), 'HUGGINGFACE'), (probe) => {
            probe.call(modelInputLimit.invoke(name, maxInputBytes))
            probe.call(modelPrefixes.invoke(name, passagePrefix, queryPrefix))
            for (const [prefix, sample] of [
              [passagePrefix, 'sample '],
              [queryPrefix, '0123456789'],
            ] as const) {
              probe.ifThen(
                cond.gte(odbOracle.nvl(odbOracle.lengthb(prefix), odbLiteral(0)), maxInputBytes),
                (invalid) =>
                  invalid.raiseApplicationError(
                    -20001,
                    odbLiteral('Model prefix exceeds the input limit'),
                  ),
              )
              probe.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporaryLob) =>
                temporaryLob.call(odbDbmsLob.freeTemporary(embedding)),
              )
              probe.set(embedding, null)
              probe.set(error, odbLiteral('Installed model failed an input-limit embedding probe.'))
              probe.call(
                odbAIModels.embed(
                  name,
                  plsqlExpr.concat(
                    prefix,
                    odbOracle.rpad(
                      odbLiteral(sample),
                      plsqlExpr.subtract(
                        maxInputBytes,
                        odbOracle.nvl(odbOracle.lengthb(prefix), odbLiteral(0)),
                      ),
                      odbLiteral(sample),
                    ),
                  ),
                  embedding,
                ),
              )
              probe.call(
                validateEmbedding.invoke(name, embedding, actualDimensions, probeDimensions),
              )
              probe.set(embeddingArray, odbJson.parseArray(embedding))
              probe.set(probeSum, 0)
              probe.forRange(
                'probe_index',
                0,
                plsqlExpr.subtract(probeDimensions, 1),
                (i, element) => {
                  element.set(probeValue, odbJson.get(embeddingArray, i))
                  element.ifThen(cond.ne(odbJson.isNumber(probeValue), true), (invalid) =>
                    invalid.raiseApplicationError(
                      -20001,
                      odbLiteral('Model returned a non-numeric embedding'),
                    ),
                  )
                  element.set(
                    probeSum,
                    plsqlExpr.add(
                      probeSum,
                      plsqlExpr.multiply(
                        odbJson.getNumber(embeddingArray, i),
                        odbJson.getNumber(embeddingArray, i),
                      ),
                    ),
                  )
                },
              )
              probe.ifThen(cond.lte(probeSum, 0), (invalid) =>
                invalid.raiseApplicationError(
                  -20001,
                  odbLiteral('Model returned an all-zero embedding'),
                ),
              )
            }
            probe.query(
              odbQuery()
                .updateTable(knbModelCatalog)
                .set({ dimensions: actualDimensions })
                .where(cond.eq(knbModelCatalog.id, installation.column('id'))),
            )
          })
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
            failed.ifThen(cond.eq(odbDbmsLob.isTemporary(huggingFaceMetadata), 1), (temporaryLob) =>
              temporaryLob.call(odbDbmsLob.freeTemporary(huggingFaceMetadata)),
            )
            failed.set(huggingFaceMetadata, null)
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
