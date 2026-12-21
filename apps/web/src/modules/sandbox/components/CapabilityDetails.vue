<template>
  <v-card :title="t(`sandbox.capability.${capability.name}.title`)" :prepend-icon="capability.icon">
    <v-card-text>
      <p>{{ t(`sandbox.capability.${capability.name}.description`) }}</p>
      <v-alert type="info" variant="tonal" class="my-4">
        {{ t('sandbox.catalogStatic') }}
      </v-alert>
      <v-list density="compact">
        <v-list-item
          :title="t('sandbox.layer')"
          :subtitle="t(`sandbox.layer.${capability.layer}`)"
        />
        <v-list-item :title="t('sandbox.kind')" :subtitle="t(`sandbox.kind.${capability.kind}`)" />
        <v-list-item
          :title="t('sandbox.demoStatus')"
          :subtitle="
            t(
              capability.demoMode
                ? `sandbox.demoMode.${capability.demoMode}`
                : 'sandbox.demoUnavailable',
            )
          "
        />
        <v-list-item :title="t('sandbox.tables')" :subtitle="formatList(capability.tables)" />
        <v-list-item :title="t('sandbox.packages')" :subtitle="formatList(capability.packages)" />
        <v-list-item
          :title="t('sandbox.configurationKeys')"
          :subtitle="formatList(capability.configuration)"
        />
        <v-list-item :title="t('sandbox.features')" :subtitle="formatFeatures()" />
        <v-list-item :title="t('sandbox.dependencies')" :subtitle="formatDependencies()" />
        <v-list-item
          :title="t('sandbox.externalDependencies')"
          :subtitle="formatList(capability.external)"
        />
      </v-list>
    </v-card-text>
    <v-card-actions>
      <v-btn v-if="capability.demo" :to="capability.demo">{{ t('sandbox.openDemo') }}</v-btn>
      <v-btn v-if="capability.admin" :to="capability.admin">{{ t('sandbox.openAdmin') }}</v-btn>
      <v-btn
        v-if="capability.documentation"
        :href="`https://github.com/odbvue/odbvue/blob/main/wiki/pages${capability.documentation}.md`"
        target="_blank"
        rel="noopener noreferrer"
        >{{ t('sandbox.documentation') }}</v-btn
      >
      <v-btn v-if="closable" @click="$emit('close')">{{ t('sandbox.close') }}</v-btn>
    </v-card-actions>
  </v-card>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { CapabilityDefinition } from '../catalog'

const props = defineProps<{ capability: CapabilityDefinition; closable?: boolean }>()
defineEmits<{ close: [] }>()
const { t } = useI18n()

function formatList(items?: string[]) {
  return items === undefined
    ? t('sandbox.notDocumented')
    : items.length
      ? items.join(', ')
      : t('sandbox.none')
}

function formatDependencies() {
  const dependencies = props.capability.requires
  return dependencies === undefined
    ? t('sandbox.notDocumented')
    : dependencies.length
      ? dependencies.map((name) => t(`sandbox.capability.${name}.title`)).join(', ')
      : t('sandbox.none')
}

function formatFeatures() {
  const features = props.capability.features
  return features === undefined
    ? t('sandbox.notDocumented')
    : features.length
      ? features.map((name) => t(`sandbox.feature.${name}`)).join(', ')
      : t('sandbox.none')
}
</script>
