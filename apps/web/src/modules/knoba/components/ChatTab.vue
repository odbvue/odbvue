<template>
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
  <v-alert v-if="searched && !results.length" type="info" class="mt-4">
    {{ t('knoba.noResults') }}
  </v-alert>
  <v-card v-for="result in results" :key="result.id" class="mt-3">
    <v-card-title>{{ result.fileName }}</v-card-title>
    <v-card-subtitle>{{ t('knoba.chunk', { index: result.chunkIndex + 1 }) }}</v-card-subtitle>
    <v-card-text>{{ result.content }}</v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'

const props = defineProps<{ status?: components['schemas']['KnobaReadStatusResponse'] }>()
const emit = defineEmits<{ refreshStatus: [] }>()
const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const question = ref('')
const searching = ref(false)
const searched = ref(false)
const results = ref<components['schemas']['KnobaChatSearchItemsItem'][]>([])
const chatWarning = computed(() =>
  !props.status
    ? undefined
    : props.status.readyCount === 0
      ? 'knoba.noIndexedDocuments'
      : props.status.unindexedCount > 0
        ? 'knoba.unindexedNotice'
        : undefined,
)

async function search() {
  if (!question.value.trim()) return
  results.value = []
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
  emit('refreshStatus')
}
</script>
