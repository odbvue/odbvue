<template>
  <v-ov-table
    ref="installsTable"
    title="knoba.installations"
    :options="installOptions"
    @fetch="fetchInstalls"
    @action="installAction"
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
        <v-btn
          :loading="installing"
          :disabled="!newModelName.trim() || !modelUri.trim()"
          @click="installCustom"
        >
          {{ t('knoba.installModel') }}
        </v-btn>
      </div>
    </template>
  </v-ov-dialog>
  <v-ov-dialog
    v-model="showError"
    :title="t('knoba.modelInstallError')"
    :content="installationError"
    closeable
  />
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const installsTable = useTemplateRef('installsTable')
const showCatalog = ref(false)
const showCustom = ref(false)
const showError = ref(false)
const installationError = ref('')
const newModelName = ref('')
const modelUri = ref('')
const installing = ref(false)

watch(showCatalog, (open) => {
  if (!open) {
    showCustom.value = false
    modelUri.value = ''
  }
})

const installOptions = computed<OvTableOptions>(() => ({
  key: 'modelName',
  canRefresh: true,
  actions: [{ name: 'knoba.installModel', format: { text: 'knoba.installModel' } }],
  columns: [
    { name: 'modelName', label: 'knoba.modelName' },
    {
      name: 'status',
      label: 'knoba.status',
      format: [
        { rules: { type: 'equals', params: 'QUEUED' }, text: t('knoba.installQueued') },
        { rules: { type: 'equals', params: 'RUNNING' }, text: t('knoba.installRunning') },
        { rules: { type: 'equals', params: 'INSTALLED' }, text: t('knoba.installComplete') },
        { rules: { type: 'equals', params: 'FAILED' }, text: t('knoba.installFailed') },
      ],
      actions: [
        {
          name: 'knoba.modelInstallError',
          title: 'knoba.modelInstallError',
          key: 'error',
          format: [
            { rules: { type: 'required', params: true }, icon: '$mdiAlertCircleOutline' },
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
  columns: [
    { name: 'label', label: 'knoba.modelName' },
    {
      name: 'languages',
      label: 'knoba.languages',
      format: [
        { rules: { type: 'equals', params: 'ENGLISH' }, text: t('knoba.english') },
        { rules: { type: 'equals', params: 'MULTILINGUAL' }, text: t('knoba.multilingual') },
      ],
    },
    { name: 'dimensions', label: 'knoba.dimensions' },
    { name: 'sizeMb', label: 'knoba.modelSize' },
    { name: 'license', label: 'knoba.license' },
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
      ],
    },
  ],
}))

async function fetchInstalls({ cursor, limit, signal, complete }: OvTableFetchRequest) {
  const result = await ui.action('knoba.models', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaListModelInstallsResponse']>(
      '/knoba/models/installs',
      { query: { cursor, limit }, signal },
    )
    if (signal.aborted) return
    if (error || !data) throw error ?? new Error('knoba.modelsError')
    return data
  })
  complete(result.ok ? result.data : undefined)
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

function installAction(action: string, _rows: unknown, row?: unknown) {
  if (action === 'knoba.installModel') showCatalog.value = true
  if (
    action === 'knoba.modelInstallError' &&
    row &&
    typeof row === 'object' &&
    'error' in row &&
    typeof row.error === 'string'
  ) {
    installationError.value = row.error
    showError.value = true
  }
}

async function requestInstall(body: { catalogId: string } | { modelName: string; uri: string }) {
  if (installing.value) return
  installing.value = true
  const result = await ui.action('knoba.models.install', async () => {
    const { error } = await http.post('/knoba/models', body)
    if (error) throw error
  })
  installing.value = false
  modelUri.value = ''
  if (result.ok) {
    showCatalog.value = false
    ui.success('knoba.installRequested')
    await installsTable.value?.fetch('first')
  }
}

function catalogAction(action: string, _rows: unknown, row?: unknown) {
  if (
    action === 'knoba.installModel' &&
    row &&
    typeof row === 'object' &&
    'id' in row &&
    typeof row.id === 'string' &&
    'availability' in row &&
    row.availability === 'AVAILABLE'
  ) {
    void requestInstall({ catalogId: row.id })
  }
}

function installCustom() {
  if (!newModelName.value.trim() || !modelUri.value.trim()) return
  void requestInstall({ modelName: newModelName.value.trim(), uri: modelUri.value.trim() })
}
</script>
