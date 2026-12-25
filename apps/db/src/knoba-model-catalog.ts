import {
  cond,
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
  sizeMb: table.number().notNull(),
  license: table.string(64).notNull(),
  settingId: table.string(128).notNull(),
  entryName: table.string(255).notNull(),
  passagePrefix: table.string(64),
  queryPrefix: table.string(64),
})).unique('knb_model_catalog_uq_name', (columns) => [columns.modelName])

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
              .set({ label, languages, sizeMb, license, entryName })
              .where(cond.eq(knbModelCatalog.id, id)),
          ),
      )
      body.call(odbSettings.write(settingId, uri, odbLiteral('{"secret":"Y","type":"string"}')))
    },
  )
  return { configure }
})
