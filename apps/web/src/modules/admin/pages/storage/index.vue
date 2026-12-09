<template>
  <v-container>
    <v-tabs :model-value="tab">
      <v-tab value="files" :to="tabLocation('files')" exact>{{ t('admin.storageFiles') }}</v-tab>
      <v-tab value="endpoints" :to="tabLocation('endpoints')" exact>
        {{ t('admin.storageEndpoints') }}
      </v-tab>
    </v-tabs>
    <StorageTable v-if="tab === 'files'" />
    <StorageEndpoints v-else />
  </v-container>
</template>

<script setup lang="ts">
import StorageTable from '@/modules/admin/components/StorageTable.vue'
import StorageEndpoints from '@/modules/admin/components/StorageEndpoints.vue'
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'

definePage({
  meta: {
    title: 'admin.storage',
    icon: '$mdiFolder',
    access: ['admin'],
    navigation: true,
  },
})

const route = useRoute()
const { t } = useI18n()
const tab = computed(() => (route.query.tab === 'endpoints' ? 'endpoints' : 'files'))

function tabLocation(value: 'files' | 'endpoints') {
  return {
    path: route.path,
    query: { ...route.query, tab: value === 'files' ? undefined : value },
    hash: route.hash,
  }
}
</script>
