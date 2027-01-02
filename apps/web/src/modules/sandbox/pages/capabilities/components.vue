<template>
  <RouterView v-if="isComponentRoute" />
  <v-container v-else>
    <v-row>
      <v-col v-for="component in components" :key="component.to" cols="12" sm="6" md="4">
        <v-card :title="t(component.title)" :prepend-icon="component.icon" class="h-100">
          <v-card-actions>
            <v-btn :to="component.to" append-icon="$mdiArrowRight">{{
              t('sandbox.openDemo')
            }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterView, useRoute } from 'vue-router'

definePage({
  meta: {
    title: 'sandbox.capability.components.title',
    access: ['admin'],
    navigation: true,
  },
})

const route = useRoute()
const { t } = useI18n()
const isComponentRoute = computed(() => route.path !== '/sandbox/capabilities/components')
const components = [
  {
    title: 'sandbox.component.chart',
    icon: '$mdiChartBar',
    to: '/sandbox/capabilities/components/chart',
  },
  {
    title: 'sandbox.component.dialog',
    icon: '$mdiMessageText',
    to: '/sandbox/capabilities/components/dialog',
  },
  {
    title: 'sandbox.component.editor',
    icon: '$mdiFileDocumentEdit',
    to: '/sandbox/capabilities/components/editor',
  },
  {
    title: 'sandbox.component.form',
    icon: '$mdiFormSelect',
    to: '/sandbox/capabilities/components/form',
  },
  { title: 'sandbox.component.map', icon: '$mdiMap', to: '/sandbox/capabilities/components/map' },
  {
    title: 'sandbox.component.media',
    icon: '$mdiMultimedia',
    to: '/sandbox/capabilities/components/media',
  },
  { title: 'sandbox.component.pad', icon: '$mdiDraw', to: '/sandbox/capabilities/components/pad' },
  {
    title: 'sandbox.component.preview',
    icon: '$mdiEye',
    to: '/sandbox/capabilities/components/preview',
  },
  {
    title: 'sandbox.component.share',
    icon: '$mdiShareVariant',
    to: '/sandbox/capabilities/components/share',
  },
  {
    title: 'sandbox.component.table',
    icon: '$mdiTable',
    to: '/sandbox/capabilities/components/table',
  },
  { title: 'sandbox.component.view', icon: '$mdiEye', to: '/sandbox/capabilities/components/view' },
]
</script>
