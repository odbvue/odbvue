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
        <p>
          <strong>{{ t('admin.health.overview') }}</strong
          >: {{ statusLabel(overall) }}
        </p>
        <p>{{ t('admin.health.oldestCheck') }}: {{ oldestCheck }}</p>
        <p class="mt-3">
          {{
            hasSummary
              ? t('admin.health.healthyCount', { healthy: healthyCount, total: names.length })
              : t('admin.health.detailUnavailable')
          }}
        </p>
      </template>
      <template v-else>
        <p>
          <strong>{{ t(`admin.health.component.${selected}`) }}</strong
          >:
          {{ statusLabel(statuses[selected]) }}
        </p>
        <p>{{ t('admin.health.lastRun') }}: {{ lastRun(selected) }}</p>
        <p class="mt-3">
          {{ t('admin.health.diagnostics') }}:
          {{ checks[selected]?.detail ?? t('admin.health.detailUnavailable') }}
        </p>
      </template>
    </v-card-text>
    <v-card-actions>
      <v-btn
        prepend-icon="$mdiRefresh"
        class="text-none"
        :loading="loading"
        :disabled="loading"
        @click="refresh"
      >
        {{ t('admin.health.refresh') }}
      </v-btn>
    </v-card-actions>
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
const loading = ref(false)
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
const formatDate = (value: string | Date) =>
  new Date(value).toLocaleString(locale.value, { timeZone: 'UTC' }) + ' UTC'
const lastRun = (name: Name) => {
  const value = checks.value[name]?.lastRun
  return value ? formatDate(value) : t('admin.health.never')
}
const oldestCheck = computed(() => {
  const results = names.map((name) => checks.value[name])
  if (results.some((result) => !result)) return t('admin.health.status.unknown')
  if (results.some((result) => !result?.lastRun)) return t('admin.health.never')
  const times = results.map((result) => Date.parse(result?.lastRun ?? ''))
  if (times.some((time) => !Number.isFinite(time))) return t('admin.health.status.unknown')
  return formatDate(new Date(Math.min(...times)))
})

const refresh = async () => {
  if (loading.value) return
  loading.value = true
  loadError.value = false
  try {
    const { data, error } = await http.get<components['schemas']['AdminReadHealthResponse']>(
      '/admin/health',
      { timeout: 5000 },
    )
    if (error || !data || !data.components || typeof data.components !== 'object') {
      loadError.value = true
      return
    }
    const results = await Promise.all(
      names.map((name) => http.get<Check>(`/admin/health/${name}`, { timeout: 5000 })),
    )
    const nextChecks: Partial<Record<Name, Check>> = {}
    const nextStatuses = { ...statuses.value }
    names.forEach((name, index) => {
      const result = results[index]!
      if (result.error || !result.data) {
        nextStatuses[name] = 'unknown'
        loadError.value = true
      } else {
        nextChecks[name] = result.data
        nextStatuses[name] = status(result.data.status)
      }
    })
    summaryStatus.value = status(data.status)
    statuses.value = nextStatuses
    checks.value = nextChecks
    hasSummary.value = true
  } finally {
    loading.value = false
  }
}

onMounted(refresh)
</script>
