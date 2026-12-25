<template>
  <template v-if="active">
    <v-file-upload
      v-model="files"
      :title="t('knoba.uploadDocuments')"
      density="compact"
      multiple
      show-size
      :disabled="uploading"
      accept=".txt,.md,.csv,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.html,.htm,.rtf"
      @update:model-value="upload"
    />
    <v-ov-table
      ref="documentsTable"
      class="mt-4"
      :options="documentTableOptions"
      @fetch="fetchDocuments"
      @action="documentAction"
    />
  </template>
  <v-ov-dialog
    v-model="showDocumentError"
    :title="t('knoba.documentError')"
    :content="documentError"
    closeable
  />
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

defineProps<{ active: boolean }>()
const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const files = ref<File[]>([])
const uploading = ref(false)
const documentsTable = useTemplateRef('documentsTable')
const showDocumentError = ref(false)
const documentError = ref('')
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
    { name: 'createdAt', label: 'knoba.createdAt', format: { tsFormat: 'datetime' } },
  ],
}))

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

async function upload(selectedFiles: File[]) {
  if (uploading.value || !selectedFiles.length) return
  uploading.value = true
  let uploaded = false
  try {
    for (const file of selectedFiles) {
      if (!/\.(txt|md|csv|pdf|doc|docx|xls|xlsx|ppt|pptx|html|htm|rtf)$/i.test(file.name)) {
        ui.error('errors.KNOBA_UNSUPPORTED_FILE_TYPE')
        continue
      }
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
  } finally {
    uploading.value = false
    files.value = []
  }
  if (uploaded) await documentsTable.value?.fetch('first')
}
</script>
