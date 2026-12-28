import {
  cond,
  odbDbmsVectorChain,
  odbLiteral,
  odbOracle,
  odbQuery,
  odbType,
  plsqlExpr,
  type Package,
} from '@odbvue/odb'
import { knbModelCatalog } from './schema.js'
import type { KnobaProcedure } from './services.js'

export function registerChunkingHelpers(pkg: Pick<Package, 'proc'>): {
  modelTokenizer: KnobaProcedure
  tokenBudget: KnobaProcedure
} {
  const modelTokenizer = pkg.proc(
    'model_tokenizer',
    {
      in: { modelName: odbType.string(128) },
      out: { vocabularyName: odbType.string(128), maxTokens: odbType.number() },
    },
    ({ params: { modelName, vocabularyName, maxTokens }, body }) => {
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select([knbModelCatalog.vocabularyName, knbModelCatalog.maxInputTokens])
            .into(vocabularyName, maxTokens)
            .where(cond.eq(knbModelCatalog.modelName, modelName)),
        )
        lookup.when('NO_DATA_FOUND', (missing) =>
          missing.set(vocabularyName, null).set(maxTokens, null),
        )
      })
      body.ifThen(
        cond.or([
          cond.and([cond.isNull(vocabularyName), cond.isNotNull(maxTokens)]),
          cond.and([cond.isNotNull(vocabularyName), cond.isNull(maxTokens)]),
          cond.and([
            cond.isNotNull(maxTokens),
            cond.or([
              cond.lt(maxTokens, 42),
              cond.gt(maxTokens, 1000),
              cond.ne(maxTokens, odbOracle.trunc(maxTokens)),
            ]),
          ]),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid model tokenizer metadata')),
      )
    },
  )
  const tokenBudget = pkg.proc(
    'token_budget',
    {
      in: {
        text: odbType.string(4000),
        vocabularyName: odbType.string(128),
        maxTokens: odbType.number(),
      },
      out: { fits: odbType.boolean() },
    },
    ({ params: { text, vocabularyName, maxTokens, fits }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.set(count, 0)
      const source = odbDbmsVectorChain.chunks(text, {
        by: odbLiteral('vocabulary'),
        vocabulary: vocabularyName,
        max: maxTokens,
        overlap: odbLiteral(0),
        split: odbLiteral('none'),
        normalize: odbLiteral('none'),
        limit: odbLiteral(4000),
      })
      body.ifThen(cond.isNotNull(text), (nonempty) =>
        nonempty.forQuery(
          'token_chunk',
          odbQuery().selectFrom(source).select('column_value'),
          (_row, chunk) => chunk.set(count, plsqlExpr.add(count, 1)),
        ),
      )
      body.set(fits, cond.lte(count, 1))
    },
  )
  return { modelTokenizer, tokenBudget }
}
