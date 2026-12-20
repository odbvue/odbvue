<template>
  <v-card :title="t('admin.health.title')">
    <v-card-text>
      <p v-if="loadError" role="alert">{{ t('admin.health.loadError') }}</p>
      <div class="overflow-x-auto">
        <v-btn-toggle
          v-model="selected"
          mandatory
          density="compact"
          role="group"
          :aria-label="t('admin.health.navigation')"
          class="d-inline-flex mt-4 mb-2"
        >
          <v-btn
            value="overview"
            :aria-label="`${t('admin.health.overview')}: ${statusLabel(overall)}`"
            :aria-pressed="selected === 'overview'"
            size="small"
            class="text-none"
          >
            <v-icon
              :icon="statusIcon(overall)"
              :color="statusColor(overall)"
              aria-hidden="true"
              class="mr-1"
            />
            {{ t('admin.health.overview') }}
          </v-btn>
          <v-btn
            v-for="name in names"
            :key="name"
            :value="name"
            :aria-label="`${t(`admin.health.component.${name}`)}: ${statusLabel(statuses[name])}`"
            :aria-pressed="selected === name"
            size="small"
            class="text-none"
          >
            <v-icon
              :icon="statusIcon(statuses[name])"
              :color="statusColor(statuses[name])"
              aria-hidden="true"
              class="mr-1"
            />
            {{ t(`admin.health.component.${name}`) }}
          </v-btn>
        </v-btn-toggle>
      </div>
      <template v-if="selected === 'overview'">
        <p v-if="hasSummary">
          {{
            healthyCount === names.length && overall === 'healthy'
              ? t('admin.health.allHealthy')
              : t('admin.health.healthyCount', { healthy: healthyCount, total: names.length })
          }}
        </p>
      </template>
      <template v-else>
        <p>
          <strong>{{ t(`admin.health.component.${selected}`) }}</strong>
          — {{ statusLabel(statuses[selected]) }}
        </p>
        <p>{{ t('admin.health.lastRun') }}: {{ lastRun(selected) }}</p>
        <p class="mt-3">
          {{ t('admin.health.diagnostics') }}:
          {{ checks[selected]?.detail ?? t('admin.health.detailUnavailable') }}
        </p>
      </template>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { components } from '@/api/openapi.generated'
import { useHttp } from '@/capabilities/http'

const names = ['database', 'scheduler', 'email', 'storage', 'configuration'] as const
type Name = (typeof names)[number]
type Status = 'healthy' | 'warning' | 'critical' | 'unknown'
type Check = components['schemas']['AdminReadHealthComponentResponse']
const { t, locale } = useI18n()
const http = useHttp()
const selected = ref<'overview' | Name>('overview')
const summaryStatus = ref<Status>('unknown')
const statuses = ref<Record<Name, Status>>({
  database: 'unknown',
  scheduler: 'unknown',
  email: 'unknown',
  storage: 'unknown',
  configuration: 'unknown',
})
const checks = ref<Partial<Record<Name, Check>>>({})
const loadError = ref(false)
const hasSummary = ref(false)
const status = (value: unknown): Status =>
  value === 'healthy' || value === 'warning' || value === 'critical' ? value : 'unknown'
const statusLabel = (value: Status) => t(`admin.health.status.${value}`)
const statusIcon = (value: Status) =>
  ({
    healthy: '$mdiCheckCircle',
    warning: '$mdiAlert',
    critical: '$mdiAlertCircle',
    unknown: '$mdiMinus',
  })[value]
const statusColor = (value: Status) =>
  ({ healthy: 'success', warning: 'warning', critical: 'error', unknown: 'medium-emphasis' })[value]
const overall = computed<Status>(() => {
  const values = [summaryStatus.value, ...Object.values(statuses.value)]
  if (values.includes('critical')) return 'critical'
  if (values.includes('warning')) return 'warning'
  if (values.includes('unknown')) return 'unknown'
  return 'healthy'
})
const healthyCount = computed(
  () => Object.values(statuses.value).filter((s) => s === 'healthy').length,
)
const formatDate = (value: string) =>
  new Date(value).toLocaleString(locale.value, { timeZone: 'UTC' }) + ' UTC'
const lastRun = (name: Name) => {
  const value = checks.value[name]?.lastRun
  return value ? formatDate(value) : t('admin.health.never')
}

onMounted(async () => {
  const { data, error } = await http.get<components['schemas']['AdminReadHealthResponse']>(
    '/admin/health',
    {
      timeout: 5000,
    },
  )
  if (error || !data || !data.components || typeof data.components !== 'object') {
    loadError.value = true
    return
  }
  summaryStatus.value = status(data.status)
  for (const name of names) {
    if (name in data.components) {
      statuses.value[name] = status(Reflect.get(data.components, name))
    }
  }
  hasSummary.value = true
  await Promise.all(
    names.map(async (name) => {
      const result = await http.get<Check>(`/admin/health/${name}`, { timeout: 5000 })
      if (result.error || !result.data) {
        statuses.value[name] = 'unknown'
        return
      }
      checks.value[name] = result.data
      statuses.value[name] = status(result.data.status)
    }),
  )
})
</script>
