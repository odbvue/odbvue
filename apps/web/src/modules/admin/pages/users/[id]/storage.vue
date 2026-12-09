<template>
  <StorageTable :key="user.id" :user-id="user.id" :state-key="`admin.users.${user.id}.storage`" />
</template>

<script setup lang="ts">
import type { components } from '@/api/openapi.generated'
import StorageTable from '@/modules/admin/components/StorageTable.vue'

definePage({
  meta: {
    title: 'admin.storage',
    access: ['admin'],
    navigation: false,
  },
})

defineProps<{
  user: components['schemas']['AdminGetUserItemsItem']
  isSelf: boolean
}>()
</script>
