<template>
  <v-ov-table :options="options" @fetch="fetchEndpoints" />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const options = computed<OvTableOptions>(() => ({
  key: 'id',
  stateKey: 'admin.storage.endpoints',
  search: { placeholder: 'admin.searchStorageEndpoints' },
  columns: [
    {
      name: 'name',
      label: 'admin.storageEndpointName',
      format: [{ rules: { type: 'equals', params: 'DB' }, text: t('admin.storageDatabase') }],
    },
    { name: 'backend', label: 'admin.storageBackend' },
    { name: 'fileCount', label: 'admin.storageFileCount' },
    { name: 'totalBytes', label: 'admin.storageTotalBytes', format: { bytes: true } },
    { name: 'endpoint', label: 'admin.storageEndpointUrl', maxLength: 20 },
    { name: 'bucket', label: 'admin.storageBucket' },
    { name: 'region', label: 'admin.storageRegion' },
    { name: 'prefix', label: 'admin.storagePrefix' },
  ],
}))

async function fetchEndpoints({ cursor, limit, search, signal, complete }: OvTableFetchRequest) {
  if (signal.aborted) return complete()
  const result = await ui.action('admin.storage.endpoints', async () => {
    const { data, error } = await http.get<
      components['schemas']['AdminListStorageEndpointsResponse']
    >('/admin/storage/endpoints', {
      query: { cursor, limit, search: search?.trim() || undefined },
      signal,
    })
    if (signal.aborted) return
    if (error || !data) throw new Error('admin.loadStorageEndpointsError')
    return data
  })
  if (signal.aborted || !result.ok || !result.data) return complete()
  complete(result.data)
}
</script>
