<template>
  <v-alert v-if="searchWarning" type="warning" class="mb-4">
    {{ t(searchWarning) }}
  </v-alert>
  <v-card variant="flat">
    <v-card-text>
      <v-textarea
        v-model="question"
        :label="t('knoba.question')"
        rows="3"
        auto-grow
        :disabled="searching"
      />
    </v-card-text>
    <v-card-actions>
      <v-btn color="primary" :loading="searching" @click="search">
        {{ t('knoba.ask') }}
      </v-btn>
      <v-spacer />
    </v-card-actions>
  </v-card>
  <v-alert v-if="emptyResults" type="info" class="mt-4">
    {{ t('knoba.noResults') }}
  </v-alert>
  <v-ov-table
    v-if="activeSearch"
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
        <div v-for="passage in passages" :key="passage.id" class="mb-3">
          <strong>{{ t('knoba.chunk', { index: passage.chunkIndex + 1 }) }}</strong>
          <p>
            <template v-for="(part, index) in highlight(passage.content)" :key="index">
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
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'
import DocumentPreview from './DocumentPreview.vue'
import { useCollectionFilter } from './useCollectionFilter'

const props = defineProps<{ status?: components['schemas']['KnobaReadStatusResponse'] }>()
const emit = defineEmits<{ refreshStatus: [] }>()
const { t } = useI18n()
const auth = useAuth()
const http = useHttp()
const ui = useUi()
const question = ref('')
const collectionFilter = useCollectionFilter()
const searching = ref(false)
let searchRequest = 0
const emptyResults = ref(false)
const activeSearch = ref<{ question: string; collectionId?: string }>()
const resultsSearch = ref<{ question: string; collectionId?: string }>()
const searchKey = ref(0)
const rankingMethod = ref('')
const passages = ref<components['schemas']['KnobaSearchItemsItem'][]>([])
const showPassages = ref(false)
const loadingPassages = ref(false)
const showPreview = ref(false)
const preview = ref<{ id: string; mimeType: string }>()
let passageRequest = 0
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
  filter: {
    fields: [{ ...collectionFilter.value, value: activeSearch.value?.collectionId }],
  },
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
      label: 'knoba.relevance',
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

function search() {
  const term = question.value.trim()
  if (!term) return
  passageRequest++
  emptyResults.value = false
  showPassages.value = false
  showPreview.value = false
  resultsSearch.value = undefined
  activeSearch.value = { question: term, collectionId: activeSearch.value?.collectionId }
  searchKey.value++
}

async function fetchResults({ cursor, limit, filter, signal, complete }: OvTableFetchRequest) {
  const previous = activeSearch.value
  if (!previous) return complete()
  const query = { ...previous, collectionId: filter?.collectionId?.[0] || undefined }
  if (query.collectionId !== previous.collectionId) {
    passageRequest++
    showPassages.value = false
    showPreview.value = false
  }
  activeSearch.value = query
  const current = ++searchRequest
  searching.value = true
  try {
    const result = await ui.action('knoba.search', async () => {
      const { data, error } = await http.post<components['schemas']['KnobaSearchResponse']>(
        '/knoba/search',
        query,
        { query: { cursor, limit }, signal },
      )
      if (signal.aborted) return
      if (error || !data) throw error ?? new Error('knoba.searchError')
      return data
    })
    if (result.ok && result.data) {
      resultsSearch.value = query
      rankingMethod.value = result.data.rankingMethod ?? ''
      if (!cursor) emptyResults.value = result.data.items.length === 0
      complete(result.data)
    } else {
      complete()
    }
  } finally {
    if (current === searchRequest) {
      searching.value = false
      if (!signal.aborted) emit('refreshStatus')
    }
  }
}

function resultAction(action: string, _rows: unknown, row?: unknown) {
  if (
    !row ||
    typeof row !== 'object' ||
    !('documentId' in row) ||
    typeof row.documentId !== 'string' ||
    !('fileName' in row) ||
    typeof row.fileName !== 'string' ||
    !('mimeType' in row) ||
    typeof row.mimeType !== 'string' ||
    !('fileSize' in row) ||
    typeof row.fileSize !== 'number'
  ) {
    ui.error('knoba.searchError')
    return
  }
  if (action === 'knoba.matchingPassages') {
    void loadPassages(row.documentId)
  } else if (canPreview.value && action === 'knoba.preview') {
    preview.value = { id: row.documentId, mimeType: row.mimeType }
    showPreview.value = true
  } else if (canPreview.value && action === 'knoba.downloadDocument') {
    const id = row.documentId
    const fileName = row.fileName
    const fileSize = row.fileSize
    void ui.action('knoba.downloadDocument', () =>
      http.download(`/knoba/documents/${encodeURIComponent(id)}/download`, fileName, {
        expectedSize: fileSize,
      }),
    )
  }
}

async function loadPassages(documentId: string) {
  const query = resultsSearch.value
  if (!query) return
  const current = ++passageRequest
  passages.value = []
  loadingPassages.value = true
  showPassages.value = true
  const result = await ui.action('knoba.matchingPassages', async () => {
    const { data, error } = await http.post<components['schemas']['KnobaSearchResponse']>(
      '/knoba/search',
      { ...query, documentId },
      { query: { limit: 100 } },
    )
    if (error || !data) throw error ?? new Error('knoba.searchError')
    return data
  })
  if (current !== passageRequest) return
  loadingPassages.value = false
  if (result.ok && result.data) {
    rankingMethod.value = result.data.rankingMethod ?? ''
    passages.value = result.data.items
  } else {
    showPassages.value = false
  }
}

function highlight(content: string): { text: string; match: boolean }[] {
  if (rankingMethod.value === 'SEMANTIC_RANK') return [{ text: content, match: false }]
  const terms = resultsSearch.value?.question.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) ?? []
  if (!terms.length) return [{ text: content, match: false }]
  const pattern = new RegExp(
    `(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`,
    'giu',
  )
  const lowered = new Set(terms.map((term) => term.toLocaleLowerCase()))
  return content
    .split(pattern)
    .map((text) => ({ text, match: lowered.has(text.toLocaleLowerCase()) }))
}

onBeforeUnmount(() => {
  passageRequest++
})
watch(showPassages, (open) => {
  if (!open) {
    passageRequest++
    loadingPassages.value = false
  }
})
</script>
