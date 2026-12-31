import { computed, ref } from 'vue'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvFormSelectionField } from '@/components/api'

export function useCollectionFilter() {
  const http = useHttp()
  const ui = useUi()
  const items = ref(new Map<string, { title: string; value: string }>())
  const field = computed<OvFormSelectionField>(() => ({
    type: 'autocomplete',
    name: 'collectionId',
    label: 'knoba.filterCollection',
    placeholder: 'knoba.allCollections',
    clearable: true,
    minSearchLength: 1,
    items: [...items.value.values()],
    async fetchItems(search) {
      const result = await ui.action('knoba.collections', async () => {
        const { data, error } = await http.get<
          components['schemas']['KnobaListCollectionsResponse']
        >('/knoba/collections', {
          query: { search: search.trim(), limit: 25, activeOnly: 1 },
        })
        if (error || !data) throw error ?? new Error('knoba.collectionsError')
        return data.items.map(({ id, collectionName }) => ({
          title: collectionName,
          value: id,
        }))
      })
      if (!result.ok || !result.data) return []
      items.value = new Map([
        ...items.value,
        ...result.data.map((item) => [item.value, item] as const),
      ])
      return result.data
    },
  }))
  return field
}
