<template>
  <v-container>
    <h1 class="text-h5">{{ t('sandbox.knobaLaboratory') }}</h1>
    <p class="text-medium-emphasis">{{ t('sandbox.knobaDescription') }}</p>
    <v-card class="mt-4">
      <v-card-text>
        <v-textarea v-model="searchText" :label="t('sandbox.knobaSearchText')" rows="3" />
        <v-btn color="primary" :loading="running" @click="runSearch">
          {{ t('sandbox.knobaRunSearch') }}
        </v-btn>
      </v-card-text>
    </v-card>
    <v-alert v-if="!results.length && ran" type="info" class="mt-4">
      {{ t('sandbox.knobaNoResults') }}
    </v-alert>
    <v-card v-for="result in results" :key="result.id" class="mt-3">
      <v-card-title>{{ result.fileName }}</v-card-title>
      <v-card-text>{{ result.content }}</v-card-text>
    </v-card>
  </v-container>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'

definePage({
  meta: {
    title: 'sandbox.knobaLaboratory',
    description: 'sandbox.knobaDescription',
    access: ['admin'],
    navigation: true,
  },
})

type SearchRow = {
  id: string
  content: string
  fileName: string
}

const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const searchText = ref('Oracle vector search')
const running = ref(false)
const ran = ref(false)
const results = ref<SearchRow[]>([])

async function runSearch() {
  running.value = true
  ran.value = false
  await ui.action('sandbox.knoba.search', async () => {
    const response = await http.post<{ items: SearchRow[] }>('/knoba/search', {
      search: searchText.value,
      limit: 5,
    })
    results.value = response.error ? [] : (response.data?.items ?? [])
    ran.value = true
  })
  running.value = false
}
</script>
