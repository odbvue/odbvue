<template>
  <template v-if="active">
    <CollectionPicker
      v-model="uploadCollection"
      class="mb-3"
      :label="t('knoba.uploadCollection')"
      placeholder="knoba.generalCollection"
      allow-all
      :disabled="uploading"
    />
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
  <v-ov-dialog
    v-model="showPreview"
    :title="t('knoba.previewText')"
    :content="previewText"
    closeable
    scrollable
  />
  <v-ov-dialog
    v-model="confirmDelete"
    :title="t('knoba.deleteDocument')"
    :content="t('knoba.confirmDeleteDocument', { name: selectedDocument?.fileName })"
    :actions="['knoba.cancel', 'knoba.deleteDocument']"
    action-cancel="knoba.cancel"
    action-submit="knoba.deleteDocument"
    @submit="deleteDocument"
  />
  <v-ov-dialog v-model="showCollections" :title="t('knoba.manageCollections')" closeable scrollable>
    <template #content>
      <CollectionsSection v-if="showCollections" @changed="collectionsChanged = true" />
    </template>
  </v-ov-dialog>
  <v-ov-dialog
    v-model="showMemberships"
    :title="t('knoba.documentCollections')"
    closeable
    scrollable
  >
    <template #content>
      <v-ov-table
        v-if="showMemberships"
        ref="membershipsTable"
        :options="membershipOptions"
        @fetch="fetchMemberships"
        @action="membershipAction"
      />
    </template>
  </v-ov-dialog>
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvFormSelectionField, OvTableFetchRequest, OvTableOptions } from '@/components/api'
import CollectionPicker from './CollectionPicker.vue'
import CollectionsSection from './CollectionsSection.vue'

defineProps<{ active: boolean }>()
const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const files = ref<File[]>([])
type CollectionChoice = { id: string; collectionName: string }
const uploadCollection = ref<CollectionChoice>()
const collectionFilterItems = ref(new Map<string, { title: string; value: string }>())
const showCollections = ref(false)
const collectionsChanged = ref(false)
const showMemberships = ref(false)
const membershipsChanged = ref(false)
const uploading = ref(false)
const documentsTable = useTemplateRef('documentsTable')
const membershipsTable = useTemplateRef('membershipsTable')
const showDocumentError = ref(false)
const documentError = ref('')
const showPreview = ref(false)
const previewText = ref('')
const confirmDelete = ref(false)
const selectedDocument = ref<{ id: string; fileName: string; fileSize: number }>()
const working = ref(false)
const collectionFilter: OvFormSelectionField = {
  type: 'autocomplete',
  name: 'collectionId',
  label: 'knoba.filterCollection',
  placeholder: 'knoba.allCollections',
  clearable: true,
  minSearchLength: 1,
  async fetchItems(search) {
    const result = await ui.action('knoba.collections', async () => {
      const { data, error } = await http.get<components['schemas']['KnobaListCollectionsResponse']>(
        '/knoba/collections',
        {
          query: { search: search.trim(), limit: 25, activeOnly: 1 },
        },
      )
      if (error || !data) throw error ?? new Error('knoba.collectionsError')
      return data.items.map(({ id, collectionName }) => ({
        title: collectionName,
        value: id,
      }))
    })
    if (!result.ok || !result.data) return []
    collectionFilterItems.value = new Map([
      ...collectionFilterItems.value,
      ...result.data.map((item) => [item.value, item] as const),
    ])
    return result.data
  },
}
const documentTableOptions = computed<OvTableOptions>(() => ({
  key: 'id',
  canRefresh: true,
  search: { placeholder: 'knoba.searchDocuments' },
  filter: {
    fields: [{ ...collectionFilter, items: [...collectionFilterItems.value.values()] }],
  },
  actions: [
    {
      name: 'knoba.manageCollections',
      title: 'knoba.manageCollections',
      format: { icon: '$mdiFolder' },
    },
  ],
  columns: [
    { name: 'fileName', label: 'knoba.documentName' },
    { name: 'collectionNames', label: 'knoba.collections' },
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
    {
      name: 'actions',
      label: 'knoba.actions',
      actions: [
        {
          name: 'knoba.documentCollections',
          title: 'knoba.documentCollections',
          format: { icon: '$mdiFolder' },
        },
        {
          name: 'knoba.downloadDocument',
          title: 'knoba.downloadDocument',
          format: { icon: '$mdiDownload' },
        },
        {
          name: 'knoba.previewText',
          title: 'knoba.previewText',
          format: { icon: '$mdiFileDocumentOutline' },
        },
        {
          name: 'knoba.retryDocument',
          title: 'knoba.retryDocument',
          format: { icon: '$mdiRedo' },
        },
        {
          name: 'knoba.deleteDocument',
          title: 'knoba.deleteDocument',
          format: { icon: '$mdiDelete' },
        },
      ],
    },
  ],
}))
const membershipOptions: OvTableOptions = {
  key: 'id',
  search: { placeholder: 'knoba.searchCollections' },
  columns: [
    { name: 'collectionName', label: 'knoba.collectionName' },
    { name: 'active', label: 'knoba.collectionActive' },
    {
      name: 'actions',
      label: 'knoba.actions',
      actions: [
        {
          name: 'knoba.addCollection',
          title: 'knoba.addCollection',
          key: 'assigned',
          format: [{ rules: { type: 'equals', params: 0 }, icon: '$mdiPlus' }, { hidden: true }],
        },
        {
          name: 'knoba.removeCollection',
          title: 'knoba.removeCollection',
          key: 'assigned',
          format: [{ rules: { type: 'equals', params: 1 }, icon: '$mdiMinus' }, { hidden: true }],
        },
      ],
    },
  ],
}

async function fetchDocuments({
  cursor,
  limit,
  search: searchTerm,
  filter,
  signal,
  complete,
}: OvTableFetchRequest) {
  const result = await ui.action('knoba.documents', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaListDocumentsResponse']>(
      '/knoba/documents',
      {
        query: {
          cursor,
          limit,
          search: searchTerm,
          collectionId: filter?.collectionId?.[0] || undefined,
        },
        signal,
      },
    )
    if (signal.aborted) return
    if (error || !data) throw new Error('knoba.documentsError')
    return data
  })
  complete(result.ok ? result.data : undefined)
}

function documentAction(action: string, _rows: unknown, row?: unknown) {
  if (working.value) return
  if (action === 'knoba.manageCollections') {
    showCollections.value = true
    return
  }
  if (
    action === 'knoba.documentError' &&
    row &&
    typeof row === 'object' &&
    'error' in row &&
    typeof row.error === 'string'
  ) {
    documentError.value = row.error
    showDocumentError.value = true
    return
  }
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
    ui.error('knoba.documentsError')
    return
  }
  const document = { id: row.id, fileName: row.fileName, fileSize: row.fileSize }
  if (action === 'knoba.deleteDocument') {
    selectedDocument.value = document
    confirmDelete.value = true
  } else if (action === 'knoba.documentCollections') {
    selectedDocument.value = document
    showMemberships.value = true
  } else if (action === 'knoba.downloadDocument') {
    void downloadDocument(document)
  } else if (action === 'knoba.previewText') {
    void previewDocument(document.id)
  } else if (action === 'knoba.retryDocument') {
    void retryDocument(document.id)
  }
}

watch(showCollections, (open) => {
  if (!open && collectionsChanged.value) {
    collectionsChanged.value = false
    uploadCollection.value = undefined
    void documentsTable.value?.fetch('first')
  }
})
watch(showMemberships, (open) => {
  if (!open && membershipsChanged.value) {
    membershipsChanged.value = false
    void documentsTable.value?.fetch('first')
  }
})

async function fetchMemberships({ cursor, limit, search, signal, complete }: OvTableFetchRequest) {
  const document = selectedDocument.value
  if (!document) return complete()
  const result = await ui.action('knoba.documentCollections', async () => {
    const { data, error } = await http.get<
      components['schemas']['KnobaListDocumentCollectionsResponse']
    >(`/knoba/documents/${encodeURIComponent(document.id)}/collections`, {
      query: { cursor, limit, search },
      signal,
    })
    if (signal.aborted) return
    if (error || !data) throw error ?? new Error('knoba.collectionsError')
    return data
  })
  complete(result.ok ? result.data : undefined)
}

async function membershipAction(action: string, _rows: unknown, row?: unknown) {
  const document = selectedDocument.value
  if (
    !document ||
    working.value ||
    !['knoba.addCollection', 'knoba.removeCollection'].includes(action)
  )
    return
  if (!row || typeof row !== 'object' || !('id' in row) || typeof row.id !== 'string') {
    ui.error('knoba.collectionsError')
    return
  }
  working.value = true
  try {
    const result = await ui.action('knoba.documentCollections', async () => {
      const { error } = await http.put(
        `/knoba/documents/${encodeURIComponent(document.id)}/collections`,
        {
          collectionId: row.id,
          assigned: action === 'knoba.addCollection',
        },
      )
      if (error) throw error
    })
    if (result.ok) {
      ui.success('knoba.documentCollectionsSaved')
      membershipsChanged.value = true
      await membershipsTable.value?.fetch('first')
    }
  } finally {
    working.value = false
  }
}

async function downloadDocument(document: { id: string; fileName: string; fileSize: number }) {
  working.value = true
  try {
    await ui.action('knoba.downloadDocument', () =>
      http.download(
        `/knoba/documents/${encodeURIComponent(document.id)}/download`,
        document.fileName,
        {
          expectedSize: document.fileSize,
        },
      ),
    )
  } finally {
    working.value = false
  }
}

async function previewDocument(id: string) {
  working.value = true
  try {
    const result = await ui.action('knoba.previewText', async () => {
      const { data, error } = await http.get<components['schemas']['KnobaPreviewDocumentResponse']>(
        `/knoba/documents/${encodeURIComponent(id)}/text`,
      )
      if (error || !data) throw error ?? new Error('knoba.previewFailed')
      return data.items[0]?.text
    })
    if (result.ok) {
      previewText.value = result.data || t('knoba.noExtractedText')
      showPreview.value = true
    }
  } finally {
    working.value = false
  }
}

async function retryDocument(id: string) {
  working.value = true
  try {
    const result = await ui.action('knoba.retryDocument', async () => {
      const response = await http.post(`/knoba/documents/${encodeURIComponent(id)}/retry`)
      if (response.error) throw response.error
    })
    if (result.ok) {
      ui.success('knoba.retryRequested')
      await documentsTable.value?.fetch('first')
    }
  } finally {
    working.value = false
  }
}

async function deleteDocument() {
  const document = selectedDocument.value
  if (!document || working.value) return
  working.value = true
  try {
    const result = await ui.action('knoba.deleteDocument', async () => {
      const response = await http.delete(`/knoba/documents/${encodeURIComponent(document.id)}`)
      if (response.error) throw response.error
    })
    if (result.ok) {
      ui.success('knoba.documentDeleted')
      await documentsTable.value?.fetch('first')
    }
  } finally {
    selectedDocument.value = undefined
    working.value = false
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
            collectionId: uploadCollection.value?.id,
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
