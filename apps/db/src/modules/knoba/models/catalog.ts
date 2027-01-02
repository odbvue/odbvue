import {
  cond,
  odbAIModels,
  aiModelCatalog,
  aiHuggingFaceModels,
  aiHuggingFaceState,
  odbDbmsCrypto,
  odbDbmsLob,
  odbJson,
  odbLiteral,
  odbOracle,
  odbQuery,
  odbSettings,
  odbTable,
  odbType,
  odbUtlI18n,
  plsqlExpr,
  resultField,
  type Package,
  type ProcedureDefinition,
} from '@odbvue/odb'
import { knbModelCatalog, knbModelInstalls, knbJobs } from '../schema.js'
import type { KnobaProcedure } from '../services.js'

export function registerModelCatalog(pkg: Pick<Package, 'proc'>): {
  listModels: ProcedureDefinition<{
    in: { after: ReturnType<typeof odbType.json>; limit: ReturnType<typeof odbType.integer> }
    out: {
      items: ReturnType<typeof odbType.resultset>
      activeModel: ReturnType<typeof odbType.string>
    }
  }>
  searchHuggingFace: ProcedureDefinition<{
    in: {
      search: ReturnType<typeof odbType.string>
      after: ReturnType<typeof odbType.json>
      limit: ReturnType<typeof odbType.integer>
    }
    out: {
      items: ReturnType<typeof odbType.resultset>
      refreshedAt: ReturnType<typeof odbType.string>
    }
  }>
} {
  const listModels = pkg.proc(
    'list_models',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset(), activeModel: odbType.string(128) },
    },
    ({ params: { after, limit, items, activeModel }, body }) => {
      odbSettings.readStoredString(body, {
        id: 'KNOBA_ACTIVE_MODEL',
        into: activeModel,
        length: 128,
      })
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
  return { listModels, searchHuggingFace }
}

export function registerHuggingFaceInstall(
  pkg: Pick<Package, 'proc'>,
  queueModelInstall: KnobaProcedure,
): ProcedureDefinition<{
  in: {
    repository: ReturnType<typeof odbType.string>
    revision: ReturnType<typeof odbType.string>
    path: ReturnType<typeof odbType.string>
    reindexAfterInstall: ReturnType<typeof odbType.boolean>
  }
}> {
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
  return installHuggingFace
}
