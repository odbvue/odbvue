import {
  cond,
  odbDbmsVectorChain,
  odbLiteral,
  odbOracle,
  odbPackage,
  odbQuery,
  odbSettings,
  odbTable,
  odbType,
  plsqlExpr,
  validateModelInstallRequest,
  type Package,
  type PlsqlRenderable,
  type PlsqlStatement,
} from '@odbvue/odb'

export const knbModelCatalog = odbTable('knb_model_catalog', (table) => ({
  id: table.string(64).primaryKey(),
  modelName: table.string(123).notNull(),
  label: table.string(128).notNull(),
  languages: table.string(128).notNull(),
  dimensions: table.number().precision(10).notNull(),
  maxInputBytes: table.number().precision(10),
  vocabularyName: table.string(128),
  maxInputTokens: table.number().precision(10),
  distanceMetric: table.string(16).notNull().default('COSINE'),
  sizeMb: table.number().notNull(),
  license: table.string(64).notNull(),
  settingId: table.string(128).notNull(),
  entryName: table.string(255).notNull(),
  passagePrefix: table.string(64),
  queryPrefix: table.string(64),
})).unique('knb_model_catalog_uq_name', (columns) => [columns.modelName])

export const knbVocabularyStage = odbTable('knb_vocabulary_stage', (table) => ({
  token: table.string(4000).notNull(),
})).globalTemporary('preserve')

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
      const { settingId, oldName, oldDimensions, oldPassage, oldQuery, existing } = body.variables({
        settingId: odbType.string(128),
        oldName: odbType.string(123),
        oldDimensions: odbType.integer(),
        oldPassage: odbType.string(64),
        oldQuery: odbType.string(64),
        existing: odbType.integer(),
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
                vocabularyName,
                maxInputTokens,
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
  return { configure, createVocabulary }
})
