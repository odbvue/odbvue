<template>
  <v-container>
    <h1 class="text-h5 mb-4">{{ t('knoba.title') }}</h1>
    <v-tabs v-model="tab" show-arrows>
      <v-tab v-if="canChat" value="chat">{{ t('knoba.chat') }}</v-tab>
      <v-tab v-if="canSources" value="sources">{{ t('knoba.sources') }}</v-tab>
      <v-tab v-if="canSettings" value="settings">{{ t('knoba.settings') }}</v-tab>
    </v-tabs>

    <v-window v-model="tab" class="mt-4">
      <v-window-item v-if="canChat" value="chat">
        <v-alert v-if="chatWarning" type="warning" class="mb-4">
          {{ t(chatWarning) }}
        </v-alert>
        <v-card>
          <v-card-text>
            <v-textarea
              v-model="question"
              :label="t('knoba.question')"
              rows="3"
              auto-grow
              :disabled="searching"
            />
            <v-btn color="primary" :loading="searching" @click="search">
              {{ t('knoba.ask') }}
            </v-btn>
          </v-card-text>
        </v-card>
        <v-alert v-if="!results.length" type="info" class="mt-4">
          {{ searched ? t('knoba.noResults') : t('knoba.searchHint') }}
        </v-alert>
        <v-card v-for="result in results" :key="result.id" class="mt-3">
          <v-card-title>{{ result.fileName }}</v-card-title>
          <v-card-subtitle>{{
            t('knoba.chunk', { index: result.chunkIndex + 1 })
          }}</v-card-subtitle>
          <v-card-text>{{ result.content }}</v-card-text>
        </v-card>
      </v-window-item>

      <v-window-item v-if="canSources && tab === 'sources'" value="sources">
        <v-card>
          <v-card-text>
            <v-file-input
              v-model="files"
              :label="t('knoba.uploadDocuments')"
              multiple
              prepend-icon="$mdiUpload"
              show-size
            />
            <v-btn color="primary" :loading="uploading" :disabled="!files?.length" @click="upload">
              {{ t('knoba.upload') }}
            </v-btn>
          </v-card-text>
        </v-card>
        <v-ov-table
          ref="documentsTable"
          class="mt-4"
          title="knoba.documents"
          :options="documentTableOptions"
          @fetch="fetchDocuments"
          @action="documentAction"
        />
      </v-window-item>

      <v-window-item v-if="canSettings && tab === 'settings'" value="settings">
        <v-card>
          <v-card-title>{{ t('knoba.models') }}</v-card-title>
          <v-card-text>
            <p class="mb-3">{{ t('knoba.modelInstallHint') }}</p>
            <v-text-field v-model="newModelName" :label="t('knoba.modelName')" />
            <v-text-field
              v-model="modelUri"
              type="password"
              autocomplete="off"
              :label="t('knoba.modelUri')"
            />
            <v-btn
              :loading="installing"
              :disabled="!newModelName || !modelUri"
              @click="installModel"
            >
              {{ t('knoba.installModel') }}
            </v-btn>
          </v-card-text>
        </v-card>
        <v-ov-table
          ref="modelsTable"
          class="mt-4"
          :options="modelTableOptions"
          @fetch="fetchModels"
          @action="modelAction"
        />
        <v-card>
          <v-card-title>{{ t('knoba.indexing') }}</v-card-title>
          <v-card-text>
            <p>{{ t('knoba.indexingDescription') }}</p>
            <p v-if="indexingStatus?.reindexing" class="text-medium-emphasis">
              {{ t('knoba.reindexPending') }}
            </p>
            <v-btn
              color="primary"
              :loading="reindexing"
              :disabled="
                statusLoading ||
                !indexingStatus ||
                !!indexingStatus.reindexing ||
                indexingStatus.indexingCount > 0
              "
              @click="confirmReindex = true"
            >
              {{ t('knoba.startReindex') }}
            </v-btn>
            <v-btn variant="text" :loading="statusLoading" @click="loadStatus">
              {{ t('knoba.refresh') }}
            </v-btn>
          </v-card-text>
        </v-card>
      </v-window-item>
    </v-window>
    <v-ov-dialog
      v-model="confirmReindex"
      :title="t('knoba.startReindex')"
      :content="t('knoba.confirmReindex')"
      :actions="['knoba.cancel', 'knoba.startReindex']"
      action-cancel="knoba.cancel"
      action-submit="knoba.startReindex"
      @submit="startReindex"
    />
    <v-ov-dialog
      v-model="showDocumentError"
      :title="t('knoba.documentError')"
      :content="documentError"
      closeable
    />
  </v-container>
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

definePage({
  meta: {
    title: 'knoba.title',
    description: 'knoba.description',
    icon: '$mdiBookOpenPageVariant',
    access: ['knowledge-chat', 'knowledge-sources', 'knowledge-settings', 'admin'],
    navigation: true,
  },
})

type SearchRow = components['schemas']['KnobaChatSearchItemsItem']

const { t } = useI18n()
const auth = useAuth()
const http = useHttp()
const ui = useUi()
const tab = ref<string>()
const question = ref('')
const searching = ref(false)
const searched = ref(false)
const results = ref<SearchRow[]>([])
const files = ref<File[] | null>(null)
const uploading = ref(false)
const documentsTable = useTemplateRef('documentsTable')
const modelsTable = useTemplateRef('modelsTable')
const reindexing = ref(false)
const confirmReindex = ref(false)
const showDocumentError = ref(false)
const documentError = ref('')
const installing = ref(false)
const newModelName = ref('DOC_MODEL')
const modelUri = ref('')
const indexingStatus = ref<components['schemas']['KnobaReadStatusResponse']>()
const statusLoading = ref(false)
const activeModel = ref<string | null>()
let statusRequest = 0
const chatWarning = computed(() =>
  !indexingStatus.value
    ? undefined
    : indexingStatus.value.readyCount === 0
      ? 'knoba.noIndexedDocuments'
      : indexingStatus.value.unindexedCount > 0
        ? 'knoba.unindexedNotice'
        : undefined,
)

const canChat = computed(
  () => auth.authenticated.value && (auth.hasRole('knowledge-chat') || auth.hasRole('admin')),
)
const canSources = computed(
  () => auth.authenticated.value && (auth.hasRole('knowledge-sources') || auth.hasRole('admin')),
)
const canSettings = computed(
  () => auth.authenticated.value && (auth.hasRole('knowledge-settings') || auth.hasRole('admin')),
)

watch(
  [canChat, canSources, canSettings],
  () => {
    if (!tab.value) {
      tab.value = canChat.value
        ? 'chat'
        : canSources.value
          ? 'sources'
          : canSettings.value
            ? 'settings'
            : undefined
    }
  },
  { immediate: true },
)

const documentTableOptions = computed<OvTableOptions>(() => ({
  key: 'id',
  canRefresh: true,
  search: { placeholder: 'knoba.searchDocuments' },
  columns: [
    { name: 'fileName', label: 'knoba.documentName' },
    { name: 'mimeType', label: 'knoba.documentType' },
    { name: 'fileSize', label: 'knoba.documentSize' },
    {
      name: 'searchStatus',
      label: 'knoba.status',
      format: [
        { rules: { type: 'equals', params: 'INDEXING' }, text: t('knoba.indexingStatus') },
        { rules: { type: 'equals', params: 'READY' }, text: t('knoba.indexed') },
        { text: t('knoba.notIndexed') },
      ],
      actions: [
        {
          name: 'knoba.documentError',
          title: 'knoba.documentError',
          key: 'error',
          format: [
            { rules: { type: 'required', params: true }, icon: '$mdiAlertCircleOutline' },
            { hidden: true },
          ],
        },
      ],
    },
    { name: 'createdAt', label: 'knoba.createdAt', format: { tsFormat: 'datetime' } },
  ],
}))
const modelTableOptions = computed<OvTableOptions>(() => ({
  key: 'modelName',
  columns: [
    {
      name: 'modelName',
      label: 'knoba.modelName',
      format: activeModel.value
        ? {
            rules: { type: 'equals', params: activeModel.value },
            text: `${activeModel.value} (${t('knoba.activeModel')})`,
          }
        : undefined,
    },
    {
      name: 'actions',
      actions: [
        {
          name: 'knoba.selectModel',
          title: 'knoba.selectModel',
          key: 'modelName',
          format: [
            ...(activeModel.value
              ? [{ rules: { type: 'equals' as const, params: activeModel.value }, hidden: true }]
              : []),
            { icon: '$mdiCheckCircle' },
          ],
        },
      ],
    },
  ],
}))

async function loadStatus() {
  const request = ++statusRequest
  statusLoading.value = true
  const result = await ui.action('knoba.status', async () => {
    const { data, error } =
      await http.get<components['schemas']['KnobaReadStatusResponse']>('/knoba/status')
    if (error || !data) throw error ?? new Error('knoba.statusUnavailable')
    return data
  })
  if (request === statusRequest) {
    indexingStatus.value = result.ok ? result.data : undefined
    statusLoading.value = false
  }
}

async function search() {
  if (!question.value.trim()) return
  searched.value = false
  searching.value = true
  await ui.action('knoba.chat', async () => {
    const response = await http.post<components['schemas']['KnobaChatSearchResponse']>(
      '/knoba/chat/search',
      { question: question.value, limit: 5 },
    )
    if (response.error || !response.data) throw new Error('knoba.searchError')
    results.value = response.data.items
    searched.value = true
  })
  searching.value = false
  await loadStatus()
}

async function fetchDocuments({
  cursor,
  limit,
  search: searchTerm,
  signal,
  complete,
}: OvTableFetchRequest) {
  const result = await ui.action('knoba.documents', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaListDocumentsResponse']>(
      '/knoba/documents',
      { query: { cursor, limit, search: searchTerm }, signal },
    )
    if (signal.aborted) return
    if (error || !data) throw new Error('knoba.documentsError')
    return data
  })
  complete(result.ok ? result.data : undefined)
}

async function fetchModels({ cursor, limit, signal, complete }: OvTableFetchRequest) {
  const result = await ui.action('knoba.models', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaListModelsResponse']>(
      '/knoba/models',
      { query: { cursor, limit }, signal },
    )
    if (signal.aborted) return
    if (error || !data) throw new Error('knoba.modelsError')
    return data
  })
  if (result.ok && result.data) activeModel.value = result.data.activeModel
  complete(result.ok ? result.data : undefined)
}

function documentAction(action: string, _rows: unknown, row?: unknown) {
  if (
    action === 'knoba.documentError' &&
    row &&
    typeof row === 'object' &&
    'error' in row &&
    typeof row.error === 'string'
  ) {
    documentError.value = row.error
    showDocumentError.value = true
  }
}

async function installModel() {
  if (installing.value || !newModelName.value.trim() || !modelUri.value.trim()) return
  installing.value = true
  const result = await ui.action('knoba.models.install', async () => {
    const { error } = await http.post('/knoba/models', {
      modelName: newModelName.value.trim(),
      uri: modelUri.value.trim(),
    })
    if (error) throw new Error('knoba.modelInstallError')
  })
  modelUri.value = ''
  installing.value = false
  if (result.ok) {
    ui.success('knoba.modelInstalled')
    await modelsTable.value?.fetch('first')
  }
}

async function modelAction(action: string, _rows: unknown, row?: unknown) {
  if (action !== 'knoba.selectModel') return
  if (
    !row ||
    typeof row !== 'object' ||
    !('modelName' in row) ||
    typeof row.modelName !== 'string'
  ) {
    ui.error('knoba.modelSelectError')
    return
  }
  const result = await ui.action('knoba.models.select', async () => {
    const { error } = await http.put('/knoba/models/active', { modelName: row.modelName })
    if (error) throw error
  })
  if (result.ok) {
    ui.success('knoba.modelSelected')
    await Promise.all([loadStatus(), modelsTable.value?.fetch()])
  }
}

async function upload() {
  if (!files.value?.length) return
  uploading.value = true
  let uploaded = false
  for (const file of files.value) {
    const result = await ui.action('knoba.upload', async () => {
      const response = await http.post('/knoba/documents', file, {
        query: {
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          fileSize: file.size,
        },
      })
      if (response.error) throw response.error
    })
    if (result.ok) uploaded = true
  }
  uploading.value = false
  files.value = null
  if (uploaded) await documentsTable.value?.fetch('first')
}

async function startReindex() {
  if (reindexing.value) return
  confirmReindex.value = false
  reindexing.value = true
  const result = await ui.action('knoba.reindex', async () => {
    const response = await http.post('/knoba/reindex')
    if (response.error) throw response.error
  })
  reindexing.value = false
  if (result.ok) {
    ui.success('knoba.reindexRequested')
    await loadStatus()
  }
}

watch(
  tab,
  (value) => {
    if (value === 'chat' || value === 'settings') {
      indexingStatus.value = undefined
      if (value === 'settings') activeModel.value = undefined
      void loadStatus()
    }
  },
  { immediate: true },
)
</script>
