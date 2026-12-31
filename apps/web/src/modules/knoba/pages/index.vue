<template>
  <SearchTab :status="status" @refresh-status="$emit('refreshStatus')" />
</template>

<script setup lang="ts">
import type { components } from '@/api/openapi.generated'
import SearchTab from '../components/SearchTab.vue'

defineOptions({ name: 'KnobaSearchPage', inheritAttrs: false })
definePage({
  alias: '/knoba/search',
  meta: {
    title: 'knoba.search',
    access: ['knowledge-search', 'knowledge-read-all', 'knowledge-admin', 'admin'],
    navigation: false,
  },
})
defineProps<{ status?: components['schemas']['KnobaReadStatusResponse'] }>()
defineEmits<{ refreshStatus: [] }>()
</script>
