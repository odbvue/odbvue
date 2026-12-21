<template>
  <v-container>
    <h3>{{ t('sandbox.application') }}</h3>
    <v-card
      class="mt-3"
      prepend-icon="$mdiServer"
      :title="appConfig.title || 'OdbVue'"
      subtitle="Vue + Pinia + Vue Router + Vuetify"
      :text="appConfig.version ? `v${appConfig.version}` : t('sandbox.versionUnspecified')"
    />

    <h3 class="mt-6">{{ t('sandbox.capabilities') }}</h3>
    <v-row class="mt-1">
      <v-col cols="12" md="4">
        <v-text-field
          v-model="search"
          :label="t('sandbox.searchCapabilities')"
          prepend-inner-icon="$mdiMagnify"
          clearable
          hide-details
        />
      </v-col>
      <v-col cols="12" sm="6" md="2">
        <v-select
          v-model="layer"
          :items="layerOptions"
          :label="t('sandbox.layer')"
          clearable
          hide-details
        />
      </v-col>
      <v-col cols="12" sm="6" md="3">
        <v-select
          v-model="kind"
          :items="kindOptions"
          :label="t('sandbox.kind')"
          clearable
          hide-details
        />
      </v-col>
      <v-col cols="12" sm="6" md="3">
        <v-select
          v-model="demoMode"
          :items="demoOptions"
          :label="t('sandbox.demoStatus')"
          clearable
          hide-details
        />
      </v-col>
    </v-row>
    <p class="mt-3" aria-live="polite">
      {{
        t('sandbox.resultCount', { count: capabilities.length, total: odbVueCapabilities.length })
      }}
    </p>
    <v-alert v-if="!capabilities.length" type="info" class="mt-3">{{
      t('sandbox.noResults')
    }}</v-alert>
    <v-row>
      <v-col v-for="capability in capabilities" :key="capability.name" cols="12" md="6" lg="4">
        <v-card
          :prepend-icon="capability.icon"
          :title="t(`sandbox.capability.${capability.name}.title`)"
          :subtitle="`${t(`sandbox.layer.${capability.layer}`)} · ${t(`sandbox.kind.${capability.kind}`)}`"
          :text="t(`sandbox.capability.${capability.name}.description`)"
          class="h-100"
        >
          <v-card-text>
            <v-chip size="small" :color="capability.demoMode === 'live' ? 'warning' : undefined">
              {{
                t(
                  capability.demoMode
                    ? `sandbox.demoMode.${capability.demoMode}`
                    : 'sandbox.demoUnavailable',
                )
              }}
            </v-chip>
          </v-card-text>
          <v-card-actions>
            <v-btn v-if="capability.demo" :to="capability.demo">{{ t('sandbox.openDemo') }}</v-btn>
            <v-btn @click="selected = capability">{{ t('sandbox.details') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
    <v-dialog
      :model-value="!!selected"
      max-width="800"
      @update:model-value="
        (open) => {
          if (!open) selected = undefined
        }
      "
    >
      <CapabilityDetails
        v-if="selected"
        :capability="selected"
        closable
        @close="selected = undefined"
      />
    </v-dialog>

    <h3 class="mt-6">{{ t('sandbox.modules') }}</h3>
    <p class="text-medium-emphasis">{{ t('sandbox.discoveredModules') }}</p>
    <v-row>
      <v-col v-for="module in modules" :key="module.name" cols="12" sm="6" md="4">
        <v-card
          :title="module.title"
          :subtitle="module.name"
          :text="module.description"
          :prepend-icon="module.icon"
          class="h-100"
        >
          <v-card-text>{{
            t('sandbox.moduleRouteCount', { count: module.routeCount })
          }}</v-card-text>
          <v-card-actions v-if="module.path">
            <v-btn :to="module.path">{{ t('sandbox.openModule') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
    <p v-if="!modules.length">{{ t('sandbox.none') }}</p>
  </v-container>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { appConfig } from '@/capabilities/config'
import { useRouting } from '@/capabilities/routing'
import { odbVueCapabilities, type CapabilityDefinition, type CapabilityKind } from '../catalog'
import CapabilityDetails from '../components/CapabilityDetails.vue'

definePage({
  meta: {
    title: 'sandbox.title',
    description: 'sandbox.description',
    icon: '$mdiFlask',
    color: '#DDEEFF',
    access: ['admin'],
    navigation: true,
  },
})

const { t, te } = useI18n()
const routing = useRouting()
const search = ref('')
const layer = ref<CapabilityDefinition['layer'] | null>(null)
const kind = ref<CapabilityKind | null>(null)
const demoMode = ref<NonNullable<CapabilityDefinition['demoMode']> | 'none' | null>(null)
const selected = ref<CapabilityDefinition>()
const layerOptions = computed(() =>
  (['web', 'database', 'both'] as const).map((value) => ({
    value,
    title: t(`sandbox.layer.${value}`),
  })),
)
const kindOptions = computed(() =>
  (['core', 'ui', 'feature', 'integration', 'infrastructure'] as const).map((value) => ({
    value,
    title: t(`sandbox.kind.${value}`),
  })),
)
const demoOptions = computed(() => [
  ...(['live', 'simulated', 'interactive'] as const).map((value) => ({
    value,
    title: t(`sandbox.demoMode.${value}`),
  })),
  { value: 'none', title: t('sandbox.demoUnavailable') },
])
const capabilities = computed(() => {
  const term = (search.value ?? '').trim().toLocaleLowerCase()
  return odbVueCapabilities.filter((item) => {
    if (layer.value && item.layer !== layer.value) return false
    if (kind.value && item.kind !== kind.value) return false
    if (
      demoMode.value &&
      (demoMode.value === 'none' ? !!item.demoMode : item.demoMode !== demoMode.value)
    )
      return false
    const text = [
      item.name,
      t(`sandbox.capability.${item.name}.title`),
      t(`sandbox.capability.${item.name}.description`),
      item.layer,
      item.kind,
      t(`sandbox.layer.${item.layer}`),
      t(`sandbox.kind.${item.kind}`),
      item.demoMode ? t(`sandbox.demoMode.${item.demoMode}`) : t('sandbox.demoUnavailable'),
      ...(item.tables ?? []),
      ...(item.packages ?? []),
      ...(item.configuration ?? []),
      ...(item.features ?? []).map((name) => t(`sandbox.feature.${name}`)),
      ...(item.requires ?? []),
      ...(item.requires ?? []).map((name) => t(`sandbox.capability.${name}.title`)),
      ...(item.external ?? []),
    ]
      .join(' ')
      .toLocaleLowerCase()
    return text.includes(term)
  })
})
const modules = computed(() => {
  const names = [
    ...new Set(
      routing.allPages.value.map((page) => page.module).filter((name): name is string => !!name),
    ),
  ].toSorted()
  return names.map((name) => {
    const pages = routing.allPages.value.filter((entry) => entry.module === name)
    const page = pages.find((entry) => entry.path === `/${name}`)
    const title = page?.meta.title
    const description = page?.meta.description
    const descriptionKey = `sandbox.module.${name}.description`
    return {
      name,
      title: title && te(title) ? t(title) : (title ?? name),
      description: te(descriptionKey)
        ? t(descriptionKey)
        : description && te(description)
          ? t(description)
          : (description ?? t('sandbox.moduleDescription')),
      icon: page?.meta.icon ?? '$mdiFolder',
      path: page?.path,
      routeCount: pages.length,
    }
  })
})
</script>
