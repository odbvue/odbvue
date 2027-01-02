import { computed, onScopeDispose, ref, watch } from 'vue'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest } from '@/components/api'

type SearchQuery = { search: string; collectionId?: string }

export function useKnobaSearch(options: { onQueryChange: () => void; onSettled: () => void }) {
  const http = useHttp()
  const ui = useUi()

  // The submitted query; the displayed one lags behind until its results arrive.
  const activeSearch = ref<SearchQuery>()
  const resultsSearch = ref<SearchQuery>()
  const searchKey = ref(0)
  const searching = ref(false)
  const emptyResults = ref(false)
  let searchRequest = 0

  const rankingMethod = ref('')
  const passages = ref<components['schemas']['KnobaSearchItemsItem'][]>([])
  const showPassages = ref(false)
  const loadingPassages = ref(false)
  let passageController: AbortController | undefined

  const highlightedPassages = computed(() => {
    const terms =
      rankingMethod.value === 'SEMANTIC_RANK'
        ? []
        : (resultsSearch.value?.search.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) ?? [])
    const pattern = terms.length
      ? new RegExp(
          `(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`,
          'giu',
        )
      : undefined
    return passages.value.map((passage) => ({
      ...passage,
      // Splitting on a captured group puts the matches at odd indexes.
      parts: (pattern ? passage.content.split(pattern) : [passage.content]).map((text, index) => ({
        text,
        match: index % 2 === 1,
      })),
    }))
  })

  function queryChanged() {
    showPassages.value = false
    options.onQueryChange()
  }

  function search(text: string, collectionId?: string) {
    const term = text.trim()
    if (!term) return
    queryChanged()
    emptyResults.value = false
    resultsSearch.value = undefined
    activeSearch.value = { search: term, collectionId }
    searchKey.value++
  }

  function setCollection(collectionId?: string) {
    if (!activeSearch.value || activeSearch.value.collectionId === collectionId) return false
    queryChanged()
    activeSearch.value = { ...activeSearch.value, collectionId }
    return true
  }

  async function fetchResults({ cursor, limit, signal, complete }: OvTableFetchRequest) {
    const query = activeSearch.value
    if (!query) return complete()
    const current = ++searchRequest
    searching.value = true
    try {
      const result = await ui.action('knoba.search', async () => {
        const { data, error } = await http.post<components['schemas']['KnobaSearchResponse']>(
          '/knoba/search',
          query,
          { query: { cursor, limit }, signal },
        )
        if (signal.aborted) return
        if (error || !data) throw error ?? new Error('knoba.searchError')
        return data
      })
      if (signal.aborted || current !== searchRequest) return
      if (result.ok && result.data) {
        resultsSearch.value = query
        rankingMethod.value = result.data.rankingMethod ?? ''
        if (!cursor) emptyResults.value = result.data.items.length === 0
        complete(result.data)
      } else {
        complete()
      }
    } finally {
      if (current === searchRequest) {
        searching.value = false
        if (!signal.aborted) options.onSettled()
      }
    }
  }

  async function loadPassages(documentId: string) {
    const query = resultsSearch.value
    if (!query) return
    passageController?.abort()
    passageController = new AbortController()
    const { signal } = passageController
    passages.value = []
    loadingPassages.value = true
    showPassages.value = true
    const result = await ui.action('knoba.matchingPassages', async () => {
      const { data, error } = await http.post<components['schemas']['KnobaSearchResponse']>(
        '/knoba/search',
        { ...query, documentId },
        { query: { limit: 100 }, signal },
      )
      if (signal.aborted) return
      if (error || !data) throw error ?? new Error('knoba.searchError')
      return data
    })
    if (signal.aborted) return
    loadingPassages.value = false
    if (result.ok && result.data) {
      rankingMethod.value = result.data.rankingMethod ?? ''
      passages.value = result.data.items
    } else {
      showPassages.value = false
    }
  }

  function cancelPassages() {
    passageController?.abort()
    loadingPassages.value = false
  }

  watch(
    showPassages,
    (open) => {
      if (!open) cancelPassages()
    },
    { flush: 'sync' },
  )
  onScopeDispose(cancelPassages)

  return {
    activeSearch,
    searchKey,
    searching,
    emptyResults,
    search,
    setCollection,
    fetchResults,
    showPassages,
    loadingPassages,
    highlightedPassages,
    loadPassages,
  }
}
