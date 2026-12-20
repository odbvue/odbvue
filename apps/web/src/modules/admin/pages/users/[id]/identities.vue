<template>
  <UserAccessTable :user-id="user.id" kind="identities" />
</template>

<script setup lang="ts">
import type { components } from '@/api/openapi.generated'
import UserAccessTable from '@/modules/admin/components/UserAccessTable.vue'

definePage({
  meta: { title: 'admin.identities', access: ['admin'], navigation: false },
})

defineProps<{ user: components['schemas']['AdminGetUserItemsItem']; isSelf: boolean }>()
</script>
