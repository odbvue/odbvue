<template>
  <v-container class="storage-page">
    <div class="d-flex align-center justify-space-between flex-wrap ga-3 mb-5">
      <h3>{{ t('sandbox.storage') }}</h3>
      <v-chip
        :color="auth.authenticated.value ? 'success' : 'warning'"
        prepend-icon="$mdiShieldLock"
      >
        {{ t(auth.authenticated.value ? 'sandbox.storageMyFiles' : 'sandbox.storageAuthRequired') }}
      </v-chip>
    </div>
    <v-alert type="warning" variant="tonal" class="mb-4">{{ t('sandbox.liveWarning') }}</v-alert>

    <v-alert
      v-if="message"
      :type="message.type"
      :text="message.text"
      closable
      class="mb-4"
      @click:close="message = undefined"
    />

    <form class="d-flex align-start flex-wrap ga-3 mb-6" @submit.prevent="upload">
      <v-file-input
        v-model="file"
        :label="t('sandbox.storageFile')"
        show-size
        hide-details="auto"
        class="file-input"
        :disabled="!!busy || !auth.authenticated.value"
        :error-messages="fileError"
      />
      <v-btn
        type="submit"
        color="primary"
        prepend-icon="$mdiUpload"
        :loading="busy === 'upload'"
        :disabled="!file || !!fileError || !!busy || !auth.authenticated.value"
        >{{ t('sandbox.storageUpload') }}</v-btn
      >
    </form>

    <v-ov-table
      v-if="auth.authenticated.value"
      ref="table"
      :options="options"
      :loading="!!busy"
      @fetch="fetchFiles"
      @action="onAction"
    />
    <p v-else>{{ t('sandbox.storageSignIn') }}</p>

    <v-dialog
      :model-value="!!pendingDelete"
      max-width="440"
      :persistent="busy === 'remove'"
      @update:model-value="
        (open) => {
          if (!open) pendingDelete = undefined
        }
      "
    >
      <v-card :title="t('sandbox.storageConfirmDelete')">
        <v-card-text class="file-name">{{ pendingDelete?.fileName }}</v-card-text>
        <v-card-actions>
          <v-btn :disabled="busy === 'remove'" @click="pendingDelete = undefined">
            {{ t('sandbox.storageCancel') }}
          </v-btn>
          <v-btn
            color="error"
            prepend-icon="$mdiDelete"
            :loading="busy === 'remove'"
            @click="remove"
            >{{ t('sandbox.storageDelete') }}</v-btn
          >
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

definePage({
  meta: {
    title: 'sandbox.storage',
    icon: '$mdiFolder',
    access: ['admin'],
    navigation: true,
  },
})

type Item = components['schemas']['SandboxListStorageItemsItem']
const maxFileBytes = 10 * 1024 * 1024
const auth = useAuth()
const http = useHttp()
const { t } = useI18n()
const table = useTemplateRef('table')
const file = ref<File>()
const busy = ref<string>()
const pendingDelete = ref<Pick<Item, 'id' | 'fileName' | 'fileSize'>>()
const message = ref<{ type: 'success' | 'error'; text: string }>()
const fileError = computed(() =>
  file.value && file.value.size > maxFileBytes ? t('sandbox.storageSizeError') : '',
)
const options = computed<OvTableOptions>(() => ({
  key: 'id',
  columns: [
    { name: 'fileName', label: 'sandbox.storageFilename' },
    { name: 'mimeType', label: 'sandbox.storageType' },
    { name: 'fileSize', label: 'sandbox.storageSize' },
    {
      name: 'backend',
      label: 'sandbox.storageLocation',
      format: [
        { rules: { type: 'equals', params: 'DB' }, text: t('sandbox.storageDatabase') },
        { rules: { type: 'equals', params: 'S3' }, text: 'S3' },
      ],
    },
    { name: 'createdAt', label: 'sandbox.storageUploaded', format: { tsFormat: 'datetime' } },
    {
      name: 'actions',
      label: 'sandbox.storageActions',
      actions: [
        {
          name: 'sandbox.storageDownload',
          title: 'sandbox.storageDownload',
          format: { icon: '$mdiDownload' },
        },
        {
          name: 'sandbox.storageDeleteFile',
          title: 'sandbox.storageDeleteFile',
          format: { icon: '$mdiDelete', color: 'error' },
        },
      ],
    },
  ],
}))

async function run(action: string, call: () => Promise<void>) {
  if (busy.value || !auth.authenticated.value) return
  busy.value = action
  message.value = undefined
  try {
    await call()
  } catch (error) {
    message.value = {
      type: 'error',
      text: error instanceof Error ? error.message : t('sandbox.storageRequestError'),
    }
  } finally {
    busy.value = undefined
  }
}

async function fetchFiles({ cursor, limit, signal, complete }: OvTableFetchRequest) {
  try {
    const response = await http.get<components['schemas']['SandboxListStorageResponse']>(
      '/sandbox/storage',
      { query: { cursor, limit }, signal },
    )
    if (signal.aborted) return complete()
    if (response.error || !response.data) throw new Error(t('sandbox.storageLoadError'))
    if (message.value?.type === 'error') message.value = undefined
    complete(response.data)
  } catch (error) {
    if (!signal.aborted) {
      message.value = {
        type: 'error',
        text: error instanceof Error ? error.message : t('sandbox.storageLoadError'),
      }
    }
    complete()
  }
}

function onAction(action: string, _rows: unknown, row?: unknown) {
  if (busy.value || !auth.authenticated.value) return
  if (
    !row ||
    typeof row !== 'object' ||
    !('id' in row) ||
    typeof row.id !== 'string' ||
    !('fileName' in row) ||
    typeof row.fileName !== 'string' ||
    !('fileSize' in row) ||
    typeof row.fileSize !== 'number'
  ) {
    message.value = { type: 'error', text: t('sandbox.storageRequestError') }
    return
  }
  const item = { id: row.id, fileName: row.fileName, fileSize: row.fileSize }
  if (action === 'sandbox.storageDownload') void download(item)
  else if (action === 'sandbox.storageDeleteFile') pendingDelete.value = item
}

const upload = () =>
  run('upload', async () => {
    const selected = file.value
    if (!selected || fileError.value) return
    const response = await http.upload<components['schemas']['SandboxUploadStorageResponse']>(
      '/sandbox/storage',
      selected,
      { meta: {} },
    )
    if (response.error || !response.data?.id) throw new Error(t('sandbox.storageUploadError'))
    file.value = undefined
    message.value = {
      type: 'success',
      text: t('sandbox.storageUploadedSuccess', { name: selected.name }),
    }
    await table.value?.fetch('first')
  })

const download = (item: Pick<Item, 'id' | 'fileName' | 'fileSize'>) =>
  run(`download:${item.id}`, async () => {
    await http.download(`/sandbox/storage/${encodeURIComponent(item.id)}`, item.fileName, {
      expectedSize: Number(item.fileSize),
    })
    message.value = {
      type: 'success',
      text: t('sandbox.storageDownloadSuccess', { name: item.fileName }),
    }
  })

const remove = () =>
  run('remove', async () => {
    const item = pendingDelete.value
    if (!item) return
    const response = await http.delete(`/sandbox/storage/${encodeURIComponent(item.id)}`)
    if (response.error) throw new Error(t('sandbox.storageDeleteError'))
    pendingDelete.value = undefined
    message.value = {
      type: 'success',
      text: t('sandbox.storageDeleteSuccess', { name: item.fileName }),
    }
    await table.value?.fetch('first')
  })

watch(
  auth.authenticated,
  () => {
    pendingDelete.value = undefined
    file.value = undefined
    message.value = undefined
  },
  { immediate: true },
)
</script>

<style scoped>
.file-input {
  flex: 1 1 280px;
  min-width: 0;
}
.file-name {
  overflow-wrap: anywhere;
  max-width: 320px;
}
</style>
