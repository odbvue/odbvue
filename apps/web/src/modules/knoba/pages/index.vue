<template>
  <v-container>
    <h1 class="text-h5 mb-4">{{ t('knoba.title') }}</h1>
    <v-tabs v-model="tab" show-arrows>
      <v-tab v-if="canChat" value="chat">{{ t('knoba.chat') }}</v-tab>
      <v-tab v-if="canSources" value="sources">{{ t('knoba.sources') }}</v-tab>
      <v-tab v-if="canSettings" value="reindexing">{{ t('knoba.reindexing') }}</v-tab>
      <v-tab v-if="canSettings" value="models">{{ t('knoba.models') }}</v-tab>
    </v-tabs>

    <v-window v-model="tab" class="mt-4">
      <v-window-item v-if="canChat" value="chat">
        <ChatTab :status="indexingStatus" @refresh-status="loadStatus" />
      </v-window-item>

      <v-window-item v-if="canSources" value="sources">
        <SourcesTab :active="tab === 'sources'" />
      </v-window-item>

      <v-window-item v-if="canSettings" value="reindexing">
        <ReindexingTab
          v-if="tab === 'reindexing'"
          :status="indexingStatus"
          :status-loading="statusLoading"
          @refresh-status="loadStatus"
        />
      </v-window-item>
      <v-window-item v-if="canSettings" value="models">
        <ModelsTab v-if="tab === 'models'" />
      </v-window-item>
    </v-window>
  </v-container>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import ChatTab from '../components/ChatTab.vue'
import ModelsTab from '../components/ModelsTab.vue'
import ReindexingTab from '../components/ReindexingTab.vue'
import SourcesTab from '../components/SourcesTab.vue'

definePage({
  meta: {
    title: 'knoba.title',
    description: 'knoba.description',
    icon: '$mdiBookOpenPageVariant',
    access: ['knowledge-chat', 'knowledge-sources', 'knowledge-settings', 'admin'],
    navigation: true,
  },
})

const { t } = useI18n()
const auth = useAuth()
const http = useHttp()
const ui = useUi()
const tab = ref<string>()
const indexingStatus = ref<components['schemas']['KnobaReadStatusResponse']>()
const statusLoading = ref(false)
let statusRequest = 0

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
            ? 'reindexing'
            : undefined
    }
  },
  { immediate: true },
)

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

watch(
  tab,
  (value) => {
    if (value === 'chat' || value === 'reindexing') {
      indexingStatus.value = undefined
      if (value === 'chat') void loadStatus()
      else statusRequest++
    }
  },
  { immediate: true },
)
</script>
