<template>
  <v-alert v-if="chatWarning" type="warning" class="mb-4">
    {{ t(chatWarning) }}
  </v-alert>
  <v-card>
    <v-card-text>
      <CollectionPicker
        v-model="collection"
        class="mb-3"
        :label="t('knoba.collection')"
        :disabled="searching"
        allow-all
      />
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
  <v-alert v-if="searched && !results.length" type="info" class="mt-4">
    {{ t('knoba.noResults') }}
  </v-alert>
  <v-card v-for="result in results" :key="result.id" class="mt-3">
    <v-card-title>{{ result.fileName }}</v-card-title>
    <v-card-subtitle>
      {{ result.collectionName }} - {{ t('knoba.chunk', { index: result.chunkIndex + 1 }) }}
    </v-card-subtitle>
    <v-card-text>{{ result.content }}</v-card-text>
    <v-card-actions v-if="canPreview">
      <v-btn
        :loading="previewing === result.documentId"
        @click="previewDocument(result.documentId)"
      >
        {{ t('knoba.previewText') }}
      </v-btn>
    </v-card-actions>
  </v-card>
  <v-ov-dialog
    v-model="showPreview"
    :title="t('knoba.previewText')"
    :content="previewText"
    closeable
    scrollable
  />
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import CollectionPicker from './CollectionPicker.vue'

const props = defineProps<{ status?: components['schemas']['KnobaReadStatusResponse'] }>()
const emit = defineEmits<{ refreshStatus: [] }>()
const { t } = useI18n()
const auth = useAuth()
const http = useHttp()
const ui = useUi()
const question = ref('')
const collection = ref<{ id: string; collectionName: string }>()
const searching = ref(false)
const searched = ref(false)
const results = ref<components['schemas']['KnobaChatSearchItemsItem'][]>([])
const showPreview = ref(false)
const previewText = ref('')
const previewing = ref<string>()
let previewRequest = 0
const canPreview = computed(
  () => auth.authenticated.value && (auth.hasRole('knowledge-admin') || auth.hasRole('admin')),
)
const chatWarning = computed(() =>
  !props.status
    ? undefined
    : props.status.readyCount === 0
      ? 'knoba.noIndexedDocuments'
      : props.status.unindexedCount > 0
        ? 'knoba.unindexedNotice'
        : undefined,
)

async function previewDocument(id: string) {
  if (previewing.value) return
  const request = ++previewRequest
  previewing.value = id
  try {
    const result = await ui.action('knoba.previewText', async () => {
      const { data, error } = await http.get<components['schemas']['KnobaPreviewDocumentResponse']>(
        `/knoba/documents/${encodeURIComponent(id)}/text`,
      )
      if (error || !data) throw error ?? new Error('knoba.previewFailed')
      return data.items[0]?.text
    })
    if (result.ok && request === previewRequest) {
      previewText.value = result.data || t('knoba.noExtractedText')
      showPreview.value = true
    }
  } finally {
    previewing.value = undefined
  }
}

async function search() {
  if (!question.value.trim()) return
  results.value = []
  previewRequest++
  searched.value = false
  showPreview.value = false
  previewText.value = ''
  searching.value = true
  await ui.action('knoba.chat', async () => {
    const response = await http.post<components['schemas']['KnobaChatSearchResponse']>(
      '/knoba/chat/search',
      { question: question.value, collectionId: collection.value?.id },
    )
    if (response.error || !response.data) throw response.error ?? new Error('knoba.searchError')
    results.value = response.data.items
    searched.value = true
  })
  searching.value = false
  emit('refreshStatus')
}
</script>
