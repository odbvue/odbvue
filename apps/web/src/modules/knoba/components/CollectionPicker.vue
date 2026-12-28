<template>
  <div>
    <div class="d-flex align-center ga-2">
      <span>
        {{ label }}:
        {{
          modelValue?.collectionName ??
          t(placeholder ?? (allowAll ? 'knoba.allCollections' : 'knoba.chooseCollection'))
        }}
      </span>
      <v-btn :disabled="disabled" size="small" @click="open = true">
        {{ t('knoba.selectCollection') }}
      </v-btn>
      <v-btn v-if="allowAll && modelValue" :disabled="disabled" size="small" @click="clear">
        {{ t(placeholder ?? 'knoba.allCollections') }}
      </v-btn>
    </div>
    <v-ov-dialog v-model="open" :title="t('knoba.selectCollection')" closeable scrollable>
      <template #content>
        <v-ov-table v-if="open" :options="options" @fetch="fetchCollections" @action="select" />
      </template>
    </v-ov-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

type CollectionChoice = { id: string; collectionName: string }

defineProps<{
  modelValue?: CollectionChoice
  label: string
  allowAll?: boolean
  disabled?: boolean
  placeholder?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: CollectionChoice | undefined] }>()
const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const open = ref(false)
const options: OvTableOptions = {
  key: 'id',
  search: { placeholder: 'knoba.searchCollections' },
  columns: [
    { name: 'collectionName', label: 'knoba.collectionName' },
    { name: 'description', label: 'knoba.collectionDescription' },
    {
      name: 'actions',
      label: 'knoba.actions',
      align: 'right',
      actions: [
        {
          name: 'knoba.selectCollection',
          title: 'knoba.selectCollection',
          format: { icon: '$mdiCheck' },
        },
      ],
    },
  ],
}

async function fetchCollections({ cursor, limit, search, signal, complete }: OvTableFetchRequest) {
  const result = await ui.action('knoba.collections', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaListCollectionsResponse']>(
      '/knoba/collections',
      { query: { cursor, limit, search, activeOnly: 1 }, signal },
    )
    if (signal.aborted) return
    if (error || !data) throw error ?? new Error('knoba.collectionsError')
    return data
  })
  complete(result.ok ? result.data : undefined)
}

function select(action: string, _rows: unknown, row?: unknown) {
  if (action !== 'knoba.selectCollection') return
  if (
    !row ||
    typeof row !== 'object' ||
    !('id' in row) ||
    typeof row.id !== 'string' ||
    !('collectionName' in row) ||
    typeof row.collectionName !== 'string'
  ) {
    ui.error('knoba.collectionsError')
    return
  }
  open.value = false
  emit('update:modelValue', { id: row.id, collectionName: row.collectionName })
}

function clear() {
  emit('update:modelValue', undefined)
}
</script>
