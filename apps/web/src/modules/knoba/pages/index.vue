<template>
  <v-container>
    <h1 class="text-h5 mb-4">{{ t('knoba.title') }}</h1>
    <v-tabs v-model="tab" show-arrows>
      <v-tab v-if="canSearch" value="search">{{ t('knoba.search') }}</v-tab>
      <v-tab v-if="canSources" value="sources">{{ t('knoba.sources') }}</v-tab>
      <v-tab v-if="canSettings" value="settings">{{ t('knoba.settings') }}</v-tab>
    </v-tabs>

    <v-window v-model="tab" class="mt-4">
      <v-window-item v-if="canSearch" value="search">
        <SearchTab :status="indexingStatus" @refresh-status="loadStatus" />
      </v-window-item>

      <v-window-item v-if="canSources" value="sources">
        <SourcesTab :active="tab === 'sources'" />
      </v-window-item>

      <v-window-item v-if="canSettings" value="settings">
        <ModelsTab
          v-if="tab === 'settings'"
          :status="indexingStatus"
          :status-loading="statusLoading"
          @refresh-status="loadStatus"
        />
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
import SearchTab from '../components/SearchTab.vue'
import ModelsTab from '../components/ModelsTab.vue'
import SourcesTab from '../components/SourcesTab.vue'

definePage({
  meta: {
    title: 'knoba.title',
    description: 'knoba.description',
    icon: '$mdiBookOpenPageVariant',
    access: ['knowledge-search', 'knowledge-read-all', 'knowledge-admin', 'admin'],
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

const canSearch = computed(
  () =>
    auth.authenticated.value &&
    ['knowledge-search', 'knowledge-read-all', 'knowledge-admin', 'admin'].some((role) =>
      auth.hasRole(role),
    ),
)
const canSources = computed(
  () => auth.authenticated.value && (auth.hasRole('knowledge-admin') || auth.hasRole('admin')),
)
const canSettings = canSources

watch(
  [canSearch, canSources, canSettings],
  () => {
    if (!tab.value) {
      tab.value = canSearch.value
        ? 'search'
        : canSources.value
          ? 'sources'
          : canSettings.value
            ? 'settings'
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
    if (value === 'search' || value === 'settings') {
      indexingStatus.value = undefined
      void loadStatus()
    }
  },
  { immediate: true },
)
</script>
