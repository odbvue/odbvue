<template>
  <v-container>
    <StorageTable />
  </v-container>
</template>

<script setup lang="ts">
import StorageTable from '@/modules/admin/components/StorageTable.vue'

definePage({
  meta: {
    title: 'admin.storage',
    icon: '$mdiFolder',
    access: ['admin'],
    navigation: true,
  },
})
</script>
