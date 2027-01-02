import {
  cond,
  CURSOR_PAGE_DEFAULTS,
  defineService,
  odbAudit,
  odbJson,
  odbLiteral,
  odbOracle,
  odbQuery,
  odbType,
  type Package,
  type ProcedureBody,
} from '@odbvue/odb'
import type { registerModelHelpers } from './models.js'
import { knbSearchResults } from './schema.js'
import {
  buildTextQuery,
  prepareQueryEmbedding,
  readSearchSettings,
} from './retrieval/preparation.js'
import {
  buildDocumentResults,
  buildHybridRanking,
  buildTextCandidates,
  buildVectorCandidates,
} from './retrieval/queries.js'

export function registerRetrieval(
  pkg: Pick<Package, 'proc'>,
  helpers: ReturnType<typeof registerModelHelpers>,
) {
  const search = pkg.proc(
    'search',
    {
      in: {
        actorId: odbType.guid(),
        search: odbType.string(4000),
        collectionId: odbType.guid(),
        documentId: odbType.guid(),
        after: odbType.json(),
        limit: odbType.integer(),
      },
      out: { items: odbType.resultset(), rankingMethod: odbType.string(16) },
    },
    ({
      params: {
        actorId,
        search: searchText,
        collectionId,
        documentId,
        after,
        limit,
        items,
        rankingMethod,
      },
      body,
    }) => {
      const { resultCount, auditAttributes } = body.variables({
        resultCount: odbType.integer(),
        auditAttributes: odbJson.object,
      })
      body.ifThen(cond.isNull(odbOracle.trim(searchText)), (invalid) =>
        invalid.invalid('KNOBA_SEARCH_INVALID'),
      )
      const { retrievalLimit, perDocument, mode, vectorLimit, textLimit, rrfK } =
        readSearchSettings(body, rankingMethod)
      const textSearch = buildTextQuery(body, { searchText, mode })
      const queryEmbedding = prepareQueryEmbedding(body, helpers, { searchText, mode })

      const access = { actorId, collectionId, mode }
      const selected = buildDocumentResults({
        ranking: buildHybridRanking({
          actorId,
          collectionId,
          rrfK,
          vectorCandidatesQuery: buildVectorCandidates({
            ...access,
            ...queryEmbedding,
            limit: vectorLimit,
          }),
          textCandidatesQuery: buildTextCandidates({ ...access, ...textSearch, limit: textLimit }),
        }),
        documentId,
        perDocument,
        limit: retrievalLimit,
      })
      const page = knbSearchResults
      const pageColumns = [
        page.id,
        page.documentId,
        page.collectionId,
        page.collectionName,
        page.chunkIndex,
        page.sourceOffset,
        page.sourceLength,
        page.content,
        page.fileName,
        page.mimeType,
        page.fileSize,
        page.distance,
        page.score,
        page.position,
      ]
      body.query(odbQuery().deleteFrom(knbSearchResults))
      body.query(
        odbQuery()
          .insertInto(knbSearchResults)
          .fromSelect(
            [
              'id',
              'documentId',
              'collectionId',
              'collectionName',
              'chunkIndex',
              'sourceOffset',
              'sourceLength',
              'content',
              'fileName',
              'mimeType',
              'fileSize',
              'distance',
              'score',
              'position',
            ],
            odbQuery()
              .selectFromSubquery(page, selected)
              .select(pageColumns)
              .orderBy(page.score, 'desc')
              .orderBy(page.id, 'asc')
              .paginate({ cursor: after, limit }),
          ),
      )
      // The stored page holds one extra row when another page follows.
      body.set(resultCount, odbOracle.rowCount())
      body.ifThen(
        cond.gt(resultCount, odbOracle.nvl(limit, odbLiteral(CURSOR_PAGE_DEFAULTS.defaultLimit))),
        (extra) =>
          extra.set(
            resultCount,
            odbOracle.nvl(limit, odbLiteral(CURSOR_PAGE_DEFAULTS.defaultLimit)),
          ),
      )
      body.openFor(
        items,
        odbQuery()
          .selectFrom(page)
          .select(pageColumns)
          .orderBy(page.score, 'desc')
          .orderBy(page.id, 'asc')
          .paginate({ cursor: after, limit }),
      )
      const auditSearch = (target: ProcedureBody, outcome: 'success' | 'failure') => {
        target.set(auditAttributes, odbJson.newObject())
        for (const [key, value] of Object.entries({
          'user.id': actorId,
          'event.name': odbLiteral('knoba.search'),
          'event.outcome': odbLiteral(outcome),
          'search.query': searchText,
          'search.mode': mode,
          'search.collection.id': collectionId,
          'search.document.id': documentId,
          'search.result_count': resultCount,
          'search.ranking_method': rankingMethod,
        })) {
          target.call(odbJson.put(auditAttributes, odbLiteral(key), value))
        }
        target.call(
          odbAudit[outcome === 'success' ? 'info' : 'error'](
            odbLiteral('Knoba search'),
            odbJson.toClob(auditAttributes),
          ),
        )
      }
      auditSearch(body, 'success')
      body.whenOthers((failed) => {
        auditSearch(failed, 'failure')
        failed.raise()
      })
    },
  )
  defineService(search, {
    auth: {
      match: 'any',
      roles: ['knowledge-search', 'knowledge-read-all', 'knowledge-admin', 'admin'],
    },
    method: 'POST',
    path: '/search',
    module: 'knoba',
    basePath: '/knoba',
    context: { userId: search.parameters.actorId },
    body: {
      search: search.parameters.search,
      collectionId: search.parameters.collectionId,
      documentId: search.parameters.documentId,
    },
    query: { cursor: search.parameters.after, limit: search.parameters.limit },
    response: { items: search.parameters.items, rankingMethod: search.parameters.rankingMethod },
  })
}
