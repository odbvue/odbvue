<template>
  <v-container>
    <h1 class="text-h5 mb-4">{{ t('knoba.title') }}</h1>
    <v-tabs :model-value="tab" show-arrows>
      <v-tab v-if="canSearch" value="search" :to="tabLocation('search')" exact>
        {{ t('knoba.search') }}
      </v-tab>
      <v-tab v-if="canSources" value="sources" :to="tabLocation('sources')" exact>
        {{ t('knoba.sources') }}
      </v-tab>
      <v-tab v-if="canSettings" value="models" :to="tabLocation('models')" exact>
        {{ t('knoba.settings') }}
      </v-tab>
    </v-tabs>

    <div class="mt-4">
      <RouterView v-slot="{ Component }">
        <KeepAlive :include="['KnobaSearchPage', 'KnobaSourcesPage']">
          <component
            :is="Component"
            v-if="tab"
            :key="route.name"
            :status="indexingStatus"
            :status-loading="statusLoading"
            @refresh-status="loadStatus"
          />
        </KeepAlive>
      </RouterView>
    </div>
  </v-container>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'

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
const route = useRoute()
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

type Tab = 'search' | 'sources' | 'models'
const tabRoutes = {
  search: '/knoba/',
  sources: '/knoba/sources',
  models: '/knoba/models',
} as const
const tab = computed<Tab | undefined>(() => {
  if (route.name === tabRoutes.sources) return canSources.value ? 'sources' : undefined
  if (route.name === tabRoutes.models) return canSettings.value ? 'models' : undefined
  if (route.name === tabRoutes.search && canSearch.value) return 'search'
  return undefined
})

function tabLocation(value: Tab) {
  return { name: tabRoutes[value], query: route.query, hash: route.hash }
}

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
    if (value === 'search' || value === 'models') {
      indexingStatus.value = undefined
      void loadStatus()
    }
  },
  { immediate: true },
)
</script>
