<template>
  <v-ov-table
    ref="modelsTable"
    :options="modelOptions"
    @fetch="fetchModels"
    @action="modelAction"
  />
  <v-ov-dialog v-model="showCatalog" :title="t('knoba.modelCatalog')" closeable scrollable>
    <template #content>
      <p>{{ t('knoba.catalogHint') }}</p>
      <v-ov-table
        v-if="showCatalog"
        :options="catalogOptions"
        @fetch="fetchCatalog"
        @action="catalogAction"
      />
      <v-btn variant="text" @click="showCustom = !showCustom">
        {{ t('knoba.customModel') }}
      </v-btn>
      <div v-if="showCustom">
        <p>{{ t('knoba.modelInstallHint') }}</p>
        <v-text-field v-model="newModelName" :label="t('knoba.modelName')" />
        <v-text-field
          v-model="modelUri"
          type="password"
          autocomplete="off"
          :label="t('knoba.modelUri')"
        />
        <div class="d-flex flex-wrap ga-2">
          <v-btn
            :loading="installing"
            :disabled="installing || !newModelName.trim() || !modelUri.trim()"
            @click="installCustom(false)"
          >
            {{ t('knoba.installModel') }}
          </v-btn>
          <v-btn
            :disabled="installing || !newModelName.trim() || !modelUri.trim()"
            @click="installCustom(true)"
          >
            {{ t('knoba.installAndReindex') }}
          </v-btn>
        </div>
      </div>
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
const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const modelsTable = useTemplateRef('modelsTable')
const showCatalog = ref(false)
const showCustom = ref(false)
const newModelName = ref('')
const modelUri = ref('')
const installing = ref(false)
const activeModel = ref<string | null>(null)
const selectedModel = ref('')
const showModelError = ref(false)
const modelError = ref('')
const confirmReindex = ref(false)
const confirmInstallReindex = ref(false)
const pendingInstall = ref<{
  modelName: string
  body: { catalogId: string } | { modelName: string; uri: string }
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

watch(showCatalog, (open) => {
  if (!open) {
    showCustom.value = false
    modelUri.value = ''
  }
})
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

const catalogOptions = computed<OvTableOptions>(() => ({
  key: 'id',
  search: { placeholder: 'knoba.searchModels' },
  expand: {
    cols: 2,
    items: [
      {
        name: 'languages',
        label: t('knoba.languages'),
        format: [
          { rules: { type: 'equals', params: 'ENGLISH' }, text: t('knoba.english') },
          { rules: { type: 'equals', params: 'MULTILINGUAL' }, text: t('knoba.multilingual') },
        ],
      },
      { name: 'dimensions', label: t('knoba.dimensions') },
      { name: 'sizeMb', label: t('knoba.modelSize') },
      { name: 'license', label: t('knoba.license') },
    ],
  },
  columns: [
    { name: 'label', label: 'knoba.modelName' },
    {
      name: 'availability',
      label: 'knoba.availability',
      format: [
        { rules: { type: 'equals', params: 'AVAILABLE' }, text: t('knoba.readyToInstall') },
        { rules: { type: 'equals', params: 'INSTALLING' }, text: t('knoba.installRunning') },
        { rules: { type: 'equals', params: 'INSTALLED' }, text: t('knoba.installComplete') },
        { rules: { type: 'equals', params: 'FAILED' }, text: t('knoba.installFailed') },
        { text: t('knoba.needsConfiguration') },
      ],
    },
    {
      name: 'actions',
      label: 'knoba.actions',
      align: 'right',
      actions: [
        {
          name: 'knoba.installModel',
          title: 'knoba.installModel',
          key: 'availability',
          format: [
            { rules: { type: 'equals', params: 'AVAILABLE' }, icon: '$mdiDownload' },
            { hidden: true },
          ],
        },
        {
          name: 'knoba.installAndReindex',
          title: 'knoba.installAndReindex',
          key: 'availability',
          format: [
            { rules: { type: 'equals', params: 'AVAILABLE' }, icon: '$mdiDatabaseRefresh' },
            { hidden: true },
          ],
        },
      ],
    },
  ],
}))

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

async function fetchCatalog({ cursor, limit, search, signal, complete }: OvTableFetchRequest) {
  const result = await ui.action('knoba.models', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaListModelCatalogResponse']>(
      '/knoba/models/catalog',
      { query: { cursor, limit, search }, signal },
    )
    if (signal.aborted) return
    if (error || !data) throw error ?? new Error('knoba.modelsError')
    return data
  })
  complete(result.ok ? result.data : undefined)
}

function modelAction(action: string, _rows: unknown, row?: unknown) {
  if (action === 'knoba.installModel') {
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
  body: { catalogId: string } | { modelName: string; uri: string },
  reindexAfterInstall = false,
) {
  if (installing.value) return
  installing.value = true
  const result = await ui.action('knoba.models.install', async () => {
    const { error } = await http.post(
      '/knoba/models',
      reindexAfterInstall ? { ...body, reindexAfterInstall: true } : body,
    )
    if (error) throw error
  })
  installing.value = false
  modelUri.value = ''
  if (result.ok) {
    showCatalog.value = false
    ui.success(reindexAfterInstall ? 'knoba.installAndReindexRequested' : 'knoba.installRequested')
    await modelsTable.value?.fetch('first')
  }
}

function catalogAction(action: string, _rows: unknown, row?: unknown) {
  if (
    (action === 'knoba.installModel' || action === 'knoba.installAndReindex') &&
    row &&
    typeof row === 'object' &&
    'id' in row &&
    typeof row.id === 'string' &&
    'modelName' in row &&
    typeof row.modelName === 'string' &&
    'availability' in row &&
    row.availability === 'AVAILABLE'
  ) {
    const body = { catalogId: row.id }
    if (action === 'knoba.installAndReindex') {
      pendingInstall.value = { modelName: row.modelName, body }
      confirmInstallReindex.value = true
    } else {
      void requestInstall(body)
    }
  }
}

function installCustom(reindexAfterInstall: boolean) {
  if (!newModelName.value.trim() || !modelUri.value.trim()) return
  const body = { modelName: newModelName.value.trim(), uri: modelUri.value.trim() }
  if (reindexAfterInstall) {
    pendingInstall.value = { modelName: body.modelName, body }
    confirmInstallReindex.value = true
  } else {
    void requestInstall(body)
  }
}

function installAndReindex() {
  const request = pendingInstall.value
  pendingInstall.value = undefined
  if (request) void requestInstall(request.body, true)
}
</script>
