<template>
  <SourcesTab :active="route.name === '/knoba/sources'" />
</template>

<script setup lang="ts">
import SourcesTab from '../components/SourcesTab.vue'
import { useRoute } from 'vue-router'

defineOptions({ name: 'KnobaSourcesPage', inheritAttrs: false })
definePage({
  meta: {
    title: 'knoba.sources',
    access: ['knowledge-admin', 'admin'],
    navigation: false,
  },
})
const route = useRoute()
</script>
