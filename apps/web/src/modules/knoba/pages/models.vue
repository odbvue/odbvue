<template>
  <ModelsTab
    :status="status"
    :status-loading="statusLoading"
    @refresh-status="$emit('refreshStatus')"
  />
</template>

<script setup lang="ts">
import type { components } from '@/api/openapi.generated'
import ModelsTab from '../components/ModelsTab.vue'

definePage({
  meta: {
    title: 'knoba.models',
    access: ['knowledge-admin', 'admin'],
    navigation: false,
  },
})
defineProps<{
  status?: components['schemas']['KnobaReadStatusResponse']
  statusLoading: boolean
}>()
defineEmits<{ refreshStatus: [] }>()
</script>
