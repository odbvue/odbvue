<template>
  <div>
    <v-ov-table
      :options="options"
      :title="userId !== undefined ? undefined : 'admin.storage'"
      :description="userId !== undefined ? undefined : 'admin.storageDescription'"
      @fetch="fetchFiles"
      @action="onAction"
    />
    <v-ov-dialog
      v-model="detailsOpen"
      :title="file?.fileName || t('admin.storageDetails')"
      :closeable="true"
      scrollable
    >
      <template #content>
        <v-ov-json :data="file" :loading="loadingDetails" :error="detailsError" />
      </template>
    </v-ov-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

const props = defineProps<{ userId?: string; stateKey?: string }>()

const http = useHttp()
const ui = useUi()
const { t } = useI18n()
const detailsOpen = ref(false)
const selectedId = ref<string>()
const file = ref<components['schemas']['AdminGetStorageResponse']>()
const loadingDetails = ref(false)
const detailsError = ref<string>()

function onAction(action: string, _values: unknown, row?: unknown) {
  if (action !== 'admin.storageDetails') return
  if (!row || typeof row !== 'object' || !('id' in row) || typeof row.id !== 'string' || !row.id)
    return ui.error('admin.loadStorageError')
  selectedId.value = row.id
  detailsOpen.value = true
}

watch(
  () => (detailsOpen.value ? selectedId.value : undefined),
  async (id, _old, onCleanup) => {
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    file.value = undefined
    detailsError.value = undefined
    loadingDetails.value = !!id
    if (!id) return
    try {
      const { data, error, status } = await http.get<
        components['schemas']['AdminGetStorageResponse']
      >(`/admin/storage/${encodeURIComponent(id)}`, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (error || !data)
        throw new Error(status === 404 ? 'admin.storageNotFound' : 'admin.loadStorageDetailsError')
      file.value = data
    } catch (error) {
      if (controller.signal.aborted) return
      detailsError.value =
        error instanceof Error && error.message === 'admin.storageNotFound'
          ? 'admin.storageNotFound'
          : 'admin.loadStorageDetailsError'
    } finally {
      if (!controller.signal.aborted) loadingDetails.value = false
    }
  },
)

const options = computed<OvTableOptions>(() => ({
  key: 'id',
  stateKey: props.stateKey ?? 'admin.storage',
  search: {
    placeholder: t(props.userId === undefined ? 'admin.searchStorage' : 'admin.searchUserStorage'),
  },
  columns: [
    ...(props.userId === undefined
      ? [
          {
            name: 'ownerId',
            label: 'admin.storageOwnerId',
            maxLength: 12,
            format: { to: '/admin/users/{{value}}' },
          },
        ]
      : []),
    { name: 'fileName', label: 'admin.storageFileName', maxLength: 30 },
    { name: 'fileSize', label: 'admin.storageFileSize' },
    {
      name: 'status',
      label: 'admin.status',
      format: [
        {
          rules: { type: 'equals', params: 'ACTIVE' },
          text: t('admin.storageActive'),
          color: 'success',
        },
        {
          rules: { type: 'equals', params: 'MIGRATING' },
          text: t('admin.storageMigrating'),
          color: 'info',
        },
        {
          rules: { type: 'equals', params: 'ERROR' },
          text: t('admin.storageError'),
          color: 'error',
        },
        {
          rules: { type: 'equals', params: 'DELETING' },
          text: t('admin.storageDeleting'),
          color: 'warning',
        },
      ],
    },
    {
      name: 'actions',
      label: 'admin.details',
      actions: [
        {
          name: 'admin.storageDetails',
          title: 'admin.storageDetails',
          key: 'id',
          format: { icon: '$mdiMagnify' },
        },
      ],
    },
  ],
}))

async function fetchFiles({ cursor, limit, search, signal, complete }: OvTableFetchRequest) {
  if (signal.aborted) return complete()
  if (props.userId !== undefined && !props.userId.trim()) {
    ui.error('admin.loadStorageError')
    return complete()
  }
  const result = await ui.action('admin.storage.list', async () => {
    const { data, error } = await http.get<
      | components['schemas']['AdminListStorageResponse']
      | components['schemas']['AdminListUserStorageResponse']
    >(
      props.userId !== undefined
        ? `/admin/users/${encodeURIComponent(props.userId)}/storage`
        : '/admin/storage',
      {
        query: {
          cursor,
          limit,
          search: search?.trim() || undefined,
          ...(props.userId === undefined ? { ownerId: undefined } : {}),
        },
        signal,
      },
    )
    if (signal.aborted) return
    if (error || !data) throw new Error('admin.loadStorageError')
    return data
  })
  if (signal.aborted || !result.ok || !result.data) return complete()
  complete(result.data)
}
</script>
