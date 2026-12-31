<template>
  <v-ov-table
    ref="modelsTable"
    :options="modelOptions"
    @fetch="fetchModels"
    @action="modelAction"
  />
  <v-ov-dialog v-model="showCatalog" :title="t('knoba.modelCatalog')" closeable scrollable>
    <template #content>
      <p>{{ t('knoba.huggingFaceHint') }}</p>
      <p v-if="refreshedAt">{{ t('knoba.catalogRefreshed', { time: refreshedAt }) }}</p>
      <v-ov-table
        v-if="showCatalog"
        :options="huggingFaceOptions"
        @fetch="fetchHuggingFace"
        @action="huggingFaceAction"
      />
    </template>
  </v-ov-dialog>
  <v-ov-dialog
    v-model="confirmInstallReindex"
    :title="t('knoba.installAndReindex')"
    :content="t('knoba.confirmInstallReindex', { model: pendingInstall?.modelName })"
    :actions="['knoba.cancel', 'knoba.installAndReindex']"
    action-cancel="knoba.cancel"
    action-submit="knoba.installAndReindex"
    @submit="installAndReindex"
  />
  <v-ov-dialog
    v-model="showModelError"
    :title="t('knoba.errorDetails')"
    :content="modelError"
    closeable
  />
  <v-ov-dialog
    v-model="confirmReindex"
    :title="t('knoba.startReindex')"
    :content="t('knoba.confirmReindex', { model: selectedModel })"
    :actions="['knoba.cancel', 'knoba.startReindex']"
    action-cancel="knoba.cancel"
    action-submit="knoba.startReindex"
    @submit="reindex"
  />
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

const props = defineProps<{
  status?: components['schemas']['KnobaReadStatusResponse']
  statusLoading: boolean
}>()
const emit = defineEmits<{ refreshStatus: [] }>()
const { t, locale } = useI18n()
const http = useHttp()
const ui = useUi()
const modelsTable = useTemplateRef('modelsTable')
const showCatalog = ref(false)
const refreshedAt = ref('')
const installing = ref(false)
const activeModel = ref<string | null>(null)
const selectedModel = ref('')
const showModelError = ref(false)
const modelError = ref('')
const confirmReindex = ref(false)
const confirmInstallReindex = ref(false)
const pendingInstall = ref<{
  modelName: string
  body: { repository: string; revision: string; path: string }
}>()
const working = ref(false)
const busy = computed(
  () =>
    working.value ||
    props.statusLoading ||
    !props.status ||
    !!props.status.reindexing ||
    props.status.indexingCount > 0,
)

watch(confirmInstallReindex, (open) => {
  if (!open) pendingInstall.value = undefined
})

const modelOptions = computed<OvTableOptions>(() => ({
  key: 'modelName',
  canRefresh: true,
  actions: [
    { name: 'knoba.installModel', format: { text: 'knoba.installModel', prependIcon: '$mdiPlus' } },
  ],
  columns: [
    { name: 'modelName', label: 'knoba.modelName' },
    {
      name: 'activeModel',
      key: 'modelName',
      label: 'knoba.activeModel',
      format: [
        ...(activeModel.value
          ? [
              {
                rules: { type: 'equals' as const, params: activeModel.value },
                text: t('knoba.activeModel'),
              },
            ]
          : []),
        { text: '' },
      ],
    },
    {
      name: 'status',
      label: 'knoba.status',
      format: [
        { rules: { type: 'equals', params: 'INSTALL_QUEUED' }, text: t('knoba.installQueued') },
        { rules: { type: 'equals', params: 'INSTALL_RUNNING' }, text: t('knoba.installRunning') },
        { rules: { type: 'equals', params: 'INSTALLED' }, text: t('knoba.installComplete') },
        { rules: { type: 'equals', params: 'INSTALL_FAILED' }, text: t('knoba.installFailed') },
        { rules: { type: 'equals', params: 'REINDEX_QUEUED' }, text: t('knoba.reindexQueued') },
        { rules: { type: 'equals', params: 'REINDEX_RUNNING' }, text: t('knoba.reindexRunning') },
        { rules: { type: 'equals', params: 'REINDEX_COMPLETE' }, text: t('knoba.reindexComplete') },
        { rules: { type: 'equals', params: 'REINDEX_FAILED' }, text: t('knoba.reindexFailed') },
      ],
      actions: [
        {
          name: 'knoba.errorDetails',
          title: 'knoba.errorDetails',
          key: 'error',
          format: [
            {
              rules: { type: 'required', params: true },
              icon: '$mdiAlert',
              size: 'x-small',
              color: 'warning',
            },
            { hidden: true },
          ],
        },
      ],
    },
    {
      name: 'actions',
      label: 'knoba.actions',
      align: 'right',
      actions: [
        {
          name: 'knoba.startReindex',
          title: 'knoba.startReindex',
          key: 'status',
          format: busy.value
            ? [{ hidden: true }]
            : [
                { rules: { type: 'equals', params: 'INSTALLED' }, icon: '$mdiRedo' },
                { rules: { type: 'equals', params: 'REINDEX_COMPLETE' }, icon: '$mdiRedo' },
                { rules: { type: 'equals', params: 'REINDEX_FAILED' }, icon: '$mdiRedo' },
                { hidden: true },
              ],
        },
      ],
    },
  ],
}))

const huggingFaceOptions = computed<OvTableOptions>(() => ({
  key: 'id',
  search: { placeholder: 'knoba.searchModels' },
  expand: {
    cols: 2,
    items: [
      { name: 'repository', label: t('knoba.repository') },
      { name: 'revision', label: t('knoba.revision') },
      { name: 'languages', label: t('knoba.languages') },
      { name: 'dimensions', label: t('knoba.dimensions') },
      { name: 'modelSizeBytes', label: t('knoba.modelSizeBytes') },
      {
        name: 'maxInputBytes',
        label: t('knoba.maxInputBytes'),
        format: [
          { rules: { type: 'required', params: true } },
          { text: t('knoba.modelInputDefault') },
        ],
      },
      { name: 'license', label: t('knoba.license') },
      { name: 'distanceMetric', label: t('knoba.distanceMetric') },
      { name: 'modelRepository', label: t('knoba.modelRepository') },
      { name: 'modelRevision', label: t('knoba.modelRevision') },
      { name: 'modelPath', label: t('knoba.modelPath') },
      { name: 'modelSha256', label: t('knoba.modelSha256') },
    ],
  },
  columns: [
    { name: 'label', label: 'knoba.modelName' },
    { name: 'repository', label: 'knoba.repository' },
    {
      name: 'actions',
      label: 'knoba.actions',
      align: 'right',
      actions: [
        {
          name: 'knoba.viewModel',
          title: 'knoba.viewModel',
          format: { icon: '$mdiOpenInNew' },
        },
        {
          name: 'knoba.installModel',
          title: 'knoba.installModel',
          format: { icon: '$mdiDownload' },
        },
        {
          name: 'knoba.installAndReindex',
          title: 'knoba.installAndReindex',
          format: { icon: '$mdiDatabaseRefresh' },
        },
      ],
    },
  ],
}))

type HuggingFacePage = {
  items: Record<string, unknown>[]
  nextCursor?: string
  refreshedAt: string
}

function isHuggingFacePage(value: unknown): value is HuggingFacePage {
  if (!value || typeof value !== 'object' || !('items' in value) || !Array.isArray(value.items)) {
    return false
  }
  if (
    !value.items.every(
      (item: unknown) =>
        !!item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        'id' in item &&
        typeof item.id === 'string' &&
        'revision' in item &&
        typeof item.revision === 'string' &&
        'repository' in item &&
        typeof item.repository === 'string' &&
        'modelPath' in item &&
        typeof item.modelPath === 'string',
    )
  ) {
    return false
  }
  return (
    (!('nextCursor' in value) || typeof value.nextCursor === 'string') &&
    'refreshedAt' in value &&
    typeof value.refreshedAt === 'string' &&
    Number.isFinite(Date.parse(value.refreshedAt))
  )
}

async function fetchHuggingFace({ cursor, limit, search, signal, complete }: OvTableFetchRequest) {
  const result = await ui.action('knoba.models', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaSearchHuggingfaceResponse']>(
      '/knoba/models/huggingface',
      { query: { cursor, limit, search }, signal },
    )
    if (signal.aborted) return
    if (error || !isHuggingFacePage(data)) throw error ?? new Error('knoba.modelsError')
    refreshedAt.value =
      new Date(data.refreshedAt).toLocaleString(locale.value, { timeZone: 'UTC' }) + ' UTC'
    return data
  })
  complete(result.ok ? result.data : undefined)
}

function huggingFaceAction(action: string, _rows: unknown, row?: unknown) {
  if (
    (action !== 'knoba.installModel' &&
      action !== 'knoba.installAndReindex' &&
      action !== 'knoba.viewModel') ||
    !row ||
    typeof row !== 'object' ||
    !('repository' in row) ||
    typeof row.repository !== 'string' ||
    !('modelPath' in row) ||
    typeof row.modelPath !== 'string' ||
    !('revision' in row) ||
    typeof row.revision !== 'string'
  )
    return
  if (action === 'knoba.viewModel') {
    window.open(
      `https://huggingface.co/${row.repository}/blob/${row.revision}/${row.modelPath}`,
      '_blank',
      'noopener,noreferrer',
    )
    return
  }
  const body = { repository: row.repository, revision: row.revision, path: row.modelPath }
  if (action === 'knoba.installAndReindex') {
    pendingInstall.value = { modelName: row.modelPath, body }
    confirmInstallReindex.value = true
  } else {
    void requestInstall(body)
  }
}

async function fetchModels({ cursor, limit, signal, complete }: OvTableFetchRequest) {
  const result = await ui.action('knoba.models', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaListModelsResponse']>(
      '/knoba/models',
      { query: { cursor, limit }, signal },
    )
    if (signal.aborted) return
    if (error || !data) throw error ?? new Error('knoba.modelsError')
    return data
  })
  if (result.ok && result.data) activeModel.value = result.data.activeModel
  complete(result.ok ? result.data : undefined)
  if (!signal.aborted) emit('refreshStatus')
}

function modelAction(action: string, _rows: unknown, row?: unknown) {
  if (action === 'knoba.installModel') {
    refreshedAt.value = ''
    showCatalog.value = true
    return
  }
  if (action === 'knoba.errorDetails') {
    if (row && typeof row === 'object' && 'error' in row && typeof row.error === 'string') {
      modelError.value = row.error
      showModelError.value = true
    }
    return
  }
  if (action !== 'knoba.startReindex' || busy.value) return
  if (
    row &&
    typeof row === 'object' &&
    'modelName' in row &&
    typeof row.modelName === 'string' &&
    'status' in row &&
    (row.status === 'INSTALLED' ||
      row.status === 'REINDEX_COMPLETE' ||
      row.status === 'REINDEX_FAILED')
  ) {
    selectedModel.value = row.modelName
    confirmReindex.value = true
  } else {
    ui.error('knoba.modelSelectError')
  }
}

async function reindex() {
  if (busy.value) return
  working.value = true
  try {
    const result = await ui.action('knoba.reindex', async () => {
      const { error } = await http.put('/knoba/models/active', { modelName: selectedModel.value })
      if (error) throw error
    })
    if (result.ok) {
      ui.success('knoba.reindexRequested')
      emit('refreshStatus')
      await modelsTable.value?.fetch()
    }
  } finally {
    working.value = false
  }
}

async function requestInstall(
  body: { repository: string; revision: string; path: string },
  reindexAfterInstall = false,
) {
  if (installing.value) return
  installing.value = true
  const result = await ui.action('knoba.models.install', async () => {
    const { error } = await http.post(
      '/knoba/models/huggingface',
      reindexAfterInstall ? { ...body, reindexAfterInstall: true } : body,
    )
    if (error) throw error
  })
  installing.value = false
  if (result.ok) {
    showCatalog.value = false
    ui.success(reindexAfterInstall ? 'knoba.installAndReindexRequested' : 'knoba.installRequested')
    await modelsTable.value?.fetch('first')
  }
}

function installAndReindex() {
  const request = pendingInstall.value
  pendingInstall.value = undefined
  if (request) void requestInstall(request.body, true)
}
</script>
