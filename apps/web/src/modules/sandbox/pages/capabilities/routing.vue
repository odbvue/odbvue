<template>
  <v-container>
    <v-row>
      <v-col cols="12">
        <h3>{{ t('sandbox.capability.routing.title') }}</h3>
        <p>{{ t('sandbox.routeCount', { count: routingPages.length, total: allPages.length }) }}</p>
        <v-text-field
          v-model="routeFilter"
          :label="t('sandbox.filterRoutes')"
          :placeholder="t('sandbox.routePlaceholder')"
          prepend-inner-icon="$mdiMagnify"
          clearable
          hide-details
          class="mt-4"
        />
      </v-col>
    </v-row>
    <v-row class="pt-4">
      <v-col v-for="page in routingPages" :key="page.path" cols="12" md="6" lg="4">
        <v-card class="h-100">
          <v-card-item :prepend-icon="page.meta.icon || '$mdiFileDocumentOutline'">
            <v-card-title>{{ page.title || page.path }}</v-card-title>
            <v-card-subtitle>{{ page.path }}</v-card-subtitle>
            <template #append>
              <v-btn
                icon="$mdiContentCopy"
                variant="text"
                :aria-label="t('sandbox.copyMetadata', { path: page.path })"
                :title="t('sandbox.copyMetadata', { path: page.path })"
                @click.stop="copyMetadata(page.meta)"
              />
            </template>
          </v-card-item>
          <v-card-text>
            <v-sheet
              border
              class="overflow-auto pa-4 bg-surface-light"
              max-height="14em"
              min-height="14em"
              rounded="lg"
            >
              <pre class="ma-0"><code>{{ toYaml(page.meta) }}</code></pre>
            </v-sheet>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
    <v-alert v-if="copyError" type="error" class="mt-4">{{ t('sandbox.copyFailed') }}</v-alert>
  </v-container>
</template>

<script setup lang="ts">
import { useRouting } from '@/capabilities/routing'
import type { RouteMeta } from 'vue-router'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

definePage({
  meta: {
    title: 'sandbox.capability.routing.title',
    description: 'sandbox.capability.routing.description',
    icon: '$mdiRoutes',
    access: ['admin'],
    navigation: true,
  },
})

const { allPages } = useRouting()
const { t } = useI18n()
const copyError = ref(false)
const routeFilter = ref('')
const routingPages = computed(() => {
  const filter = routeFilter.value.trim().toLocaleLowerCase()

  return allPages.value
    .filter((page) => page.path.toLocaleLowerCase().includes(filter))
    .toSorted((first, second) => first.path.localeCompare(second.path))
})

function toYaml(meta: RouteMeta): string {
  return Object.entries(meta)
    .map(([key, value]) => {
      if (Array.isArray(value)) return `${key}: [${value.map(yamlValue).join(', ')}]`
      if (value && typeof value === 'object') {
        const properties = Object.entries(value)
          .map(([nestedKey, nestedValue]) => `  ${nestedKey}: ${yamlValue(nestedValue)}`)
          .join('\n')
        return `${key}:\n${properties}`
      }
      return `${key}: ${yamlValue(value)}`
    })
    .join('\n')
}

function yamlValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  return String(value)
}

async function copyMetadata(meta: RouteMeta) {
  try {
    await navigator.clipboard.writeText(toYaml(meta))
    copyError.value = false
  } catch {
    copyError.value = true
  }
}
</script>
