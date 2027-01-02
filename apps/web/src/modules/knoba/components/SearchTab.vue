<template>
  <v-alert v-if="searchWarning" type="warning" class="mb-4">
    {{ t(searchWarning) }}
  </v-alert>
  <v-card variant="flat">
    <v-card-text>
      <v-textarea
        v-model="searchText"
        :label="t('knoba.searchInDocuments')"
        rows="3"
        auto-grow
        :disabled="searching"
      />
    </v-card-text>
    <v-card-actions class="flex-wrap">
      <v-btn
        variant="flat"
        prepend-icon="$mdiMagnify"
        color="primary"
        :loading="searching"
        @click="search(searchText, collectionId)"
      >
        {{ t('knoba.search') }}
      </v-btn>
      <v-spacer />
      <CollectionPicker
        :model-value="searchCollection"
        :label="t('knoba.collection')"
        placeholder="knoba.generalCollection"
        :disabled="searching"
        @update:model-value="collectionChanged"
      />
    </v-card-actions>
  </v-card>
  <v-alert v-if="emptyResults" type="info" class="mt-4">
    {{ t('knoba.noResults') }}
  </v-alert>
  <v-ov-table
    v-if="activeSearch"
    ref="resultsTable"
    :key="searchKey"
    class="mt-4"
    :options="tableOptions"
    @fetch="fetchResults"
    @action="resultAction"
  />
  <v-ov-dialog v-model="showPassages" :title="t('knoba.matchingPassages')" closeable scrollable>
    <template #content>
      <v-progress-circular v-if="loadingPassages" indeterminate />
      <template v-else>
        <div v-for="passage in highlightedPassages" :key="passage.id" class="mb-3">
          <strong>{{ t('knoba.chunk', { index: passage.chunkIndex + 1 }) }}</strong>
          <p>
            <template v-for="(part, index) in passage.parts" :key="index">
              <mark v-if="part.match">{{ part.text }}</mark
              ><template v-else>{{ part.text }}</template>
            </template>
          </p>
        </div>
      </template>
    </template>
  </v-ov-dialog>
  <DocumentPreview v-model="showPreview" :document="preview" />
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuth } from '@/capabilities/auth'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableOptions } from '@/components/api'
import CollectionPicker from './CollectionPicker.vue'
import DocumentPreview from './DocumentPreview.vue'
import { documentReference, useDocumentActions } from './useDocumentActions'
import { useKnobaSearch } from './useKnobaSearch'

const props = defineProps<{ status?: components['schemas']['KnobaReadStatusResponse'] }>()
const emit = defineEmits<{ refreshStatus: [] }>()
const { t } = useI18n()
const auth = useAuth()
const ui = useUi()
// This is the seeded General collection ID used by the database.
const generalCollectionId = '00000000000000000000000000000000'
const searchText = ref('')
const searchCollection = ref<{ id: string; collectionName: string }>()
const collectionId = computed(() => searchCollection.value?.id ?? generalCollectionId)
const resultsTable = useTemplateRef('resultsTable')
const { previewDocument, downloadDocument, preview, showPreview } = useDocumentActions()
const {
  activeSearch,
  searchKey,
  searching,
  emptyResults,
  search,
  setCollection,
  fetchResults,
  showPassages,
  loadingPassages,
  highlightedPassages,
  loadPassages,
} = useKnobaSearch({
  onQueryChange: () => (showPreview.value = false),
  onSettled: () => emit('refreshStatus'),
})
const canPreview = computed(
  () => auth.authenticated.value && (auth.hasRole('knowledge-admin') || auth.hasRole('admin')),
)
const searchWarning = computed(() =>
  !props.status
    ? undefined
    : props.status.readyCount === 0
      ? 'knoba.noIndexedDocuments'
      : props.status.unindexedCount > 0
        ? 'knoba.unindexedNotice'
        : undefined,
)
const tableOptions = computed<OvTableOptions>(() => ({
  key: 'id',
  columns: [
    {
      name: 'fileName',
      label: 'knoba.documentName',
      format: [
        { rules: { type: 'regexp', params: '\\.[pP][dD][fF]$' }, icon: '$mdiFilePdfBox' },
        { rules: { type: 'regexp', params: '\\.[dD][oO][cC][xX]?$' }, icon: '$mdiFileWordBox' },
        {
          rules: { type: 'regexp', params: '\\.([xX][lL][sS][xX]?|[cC][sS][vV])$' },
          icon: '$mdiFileExcelBox',
        },
        {
          rules: { type: 'regexp', params: '\\.[pP][pP][tT][xX]?$' },
          icon: '$mdiFilePowerpointBox',
        },
        { icon: '$mdiFileDocumentOutline' },
      ],
    },
    { name: 'collectionName', label: 'knoba.collection' },
    {
      name: 'position',
      label: 'knoba.rank',
      format: [
        { rules: { type: 'equals', params: '1' }, text: '★★★★★' },
        { rules: { type: 'equals', params: '2' }, text: '★★★★☆' },
        { rules: { type: 'equals', params: '3' }, text: '★★★☆☆' },
        { rules: { type: 'equals', params: '4' }, text: '★★☆☆☆' },
        { text: '★☆☆☆☆' },
      ],
    },
    {
      name: 'actions',
      label: 'knoba.actions',
      align: 'right',
      actions: [
        {
          name: 'knoba.matchingPassages',
          title: 'knoba.matchingPassages',
          format: { icon: '$mdiTextSearch' },
        },
        ...(canPreview.value
          ? [
              { name: 'knoba.preview', title: 'knoba.preview', format: { icon: '$mdiEye' } },
              {
                name: 'knoba.downloadDocument',
                title: 'knoba.downloadDocument',
                format: { icon: '$mdiDownload' },
              },
            ]
          : []),
      ],
    },
  ],
}))

function collectionChanged(collection: { id: string; collectionName: string } | undefined) {
  searchCollection.value = collection
  if (setCollection(collection?.id ?? generalCollectionId)) void resultsTable.value?.fetch('first')
}

function resultAction(action: string, _rows: unknown, row?: unknown) {
  const document = documentReference(row, 'documentId')
  if (!document || document.mimeType === undefined) {
    ui.error('knoba.searchError')
    return
  }
  if (action === 'knoba.matchingPassages') {
    void loadPassages(document.id)
  } else if (canPreview.value && action === 'knoba.preview') {
    previewDocument(document)
  } else if (canPreview.value && action === 'knoba.downloadDocument') {
    void downloadDocument(document)
  }
}
</script>
