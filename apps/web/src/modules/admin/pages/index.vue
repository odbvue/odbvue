<template>
  <v-container>
    <v-row>
      <v-col cols="12" lg="6">
        <v-card :title="t('admin.statistics')">
          <v-card-text>
            <p v-if="!statistics.length && loaded">{{ t('admin.statisticsEmpty') }}</p>
            <template v-if="statistics.length">
              <v-btn-toggle
                v-model="metric"
                mandatory
                density="compact"
                role="group"
                :aria-label="t('admin.statisticsMetricLabel')"
                class="d-flex mt-4 mb-2"
              >
                <v-btn
                  v-for="item in metricOptions"
                  :key="item.value"
                  :value="item.value"
                  :aria-pressed="metric === item.value"
                  size="small"
                  class="text-none"
                >
                  {{ item.title }}
                </v-btn>
              </v-btn-toggle>
              <v-btn-toggle
                v-model="period"
                mandatory
                density="compact"
                role="group"
                :aria-label="t('admin.statisticsPeriod')"
                class="d-flex mb-2"
              >
                <v-btn
                  v-for="item in periods"
                  :key="item.value"
                  :value="item.value"
                  :aria-pressed="period === item.value"
                  size="small"
                  class="text-none"
                >
                  {{ t(item.label) }}
                </v-btn>
              </v-btn-toggle>
              <v-ov-chart
                v-if="selected.length"
                bar
                :chart-data="chartData"
                :chart-options="chartOptions"
              />
              <p v-if="!hasValues && metric !== 'jobs'">{{ t('admin.statisticsEmpty') }}</p>
            </template>
          </v-card-text>
        </v-card>
      </v-col>
      <v-col cols="12" lg="6">
        <v-row>
          <v-col v-for="item in navigationDefinitions" :key="item.path" cols="12" sm="6">
            <v-card
              :to="item.path"
              :prepend-icon="item.icon"
              :title="t(item.section)"
              :text="t(item.description)"
              class="h-100"
              hover
            />
          </v-col>
        </v-row>
      </v-col>
    </v-row>
    <v-row>
      <v-col cols="12">
        <SystemHealth />
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ChartData, ChartOptions } from 'chart.js'
import type { components } from '@/api/openapi.generated'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import SystemHealth from '../components/SystemHealth.vue'

definePage({
  meta: {
    title: 'admin.title',
    icon: '$mdiShieldAccount',
    access: ['admin'],
    navigation: true,
  },
})

type Statistic = components['schemas']['AdminReadStatisticsItemsItem']

const { t, locale } = useI18n()
const http = useHttp()
const ui = useUi()
const statistics = ref<Statistic[]>([])
const loaded = ref(false)
const metric = ref('errors')
const navigationDefinitions = [
  {
    path: '/admin/users',
    section: 'admin.users',
    description: 'admin.usersDescription',
    icon: '$mdiAccountGroup',
  },
  {
    path: '/admin/roles',
    section: 'admin.roles',
    description: 'admin.rolesDescription',
    icon: '$mdiKey',
  },
  {
    path: '/admin/emails',
    section: 'admin.emails',
    description: 'admin.emailsDescription',
    icon: '$mdiEmail',
  },
  {
    path: '/admin/audit',
    section: 'admin.audit',
    description: 'admin.auditDescription',
    icon: '$mdiClipboardTextClock',
  },
  {
    path: '/admin/jobs',
    section: 'admin.jobs',
    description: 'admin.jobsDescription',
    icon: '$mdiCalendarClock',
  },
  {
    path: '/admin/settings',
    section: 'admin.settings',
    description: 'admin.settingsDescription',
    icon: '$mdiCog',
  },
  {
    path: '/admin/storage',
    section: 'admin.storage',
    description: 'admin.storageDescription',
    icon: '$mdiFolder',
  },
] as const
const periods = [
  { value: 'hour', label: 'admin.statisticsHour' },
  { value: 'day', label: 'admin.statisticsDay' },
  { value: 'week', label: 'admin.statisticsWeek' },
  { value: 'month', label: 'admin.statisticsMonth' },
  { value: 'quarter', label: 'admin.statisticsQuarter' },
  { value: 'year', label: 'admin.statisticsYear' },
  { value: 'all', label: 'admin.statisticsAll' },
] as const
const period = ref<(typeof periods)[number]['value']>('week')
const metricLabel = (name: string) => t(`admin.statisticsMetric.${name}`)
const metricOptions = computed(() =>
  Array.from(new Set(statistics.value.map((item) => item.metric)), (value) => ({
    title: metricLabel(value),
    value,
  })),
)
const selected = computed(() =>
  statistics.value.filter((item) => item.metric === metric.value && item.period === period.value),
)
const hasValues = computed(() => selected.value.some((item) => item.total != null))
const utc = (value: string) => new Date(value).toLocaleString(locale.value, { timeZone: 'UTC' })
const chartData = computed<ChartData<'bar'>>(() => {
  const formatter = new Intl.DateTimeFormat(locale.value, {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    ...(period.value === 'day' || period.value === 'hour'
      ? { hour: '2-digit', minute: '2-digit' }
      : {}),
  })
  return {
    labels: selected.value.map((item) => formatter.format(new Date(item.bucketStart))),
    datasets: [
      {
        label: metricLabel(metric.value),
        data: selected.value.map((item) => item.total ?? null),
        backgroundColor: '#3f51b5',
      },
    ],
  }
})
const chartOptions: ChartOptions<'bar'> = {
  plugins: {
    legend: { display: false },
    tooltip: {
      callbacks: {
        title: ([point]) => {
          const row = point && selected.value[point.dataIndex]
          return row ? `${utc(row.bucketStart)} – ${utc(row.bucketEnd)} UTC` : ''
        },
      },
    },
  },
  scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
}

onMounted(async () => {
  const result = await ui.action('admin.statistics.read', async () => {
    const { data, error } =
      await http.get<components['schemas']['AdminReadStatisticsResponse']>('/admin/statistics')
    if (error || !data) throw new Error('admin.statisticsLoadError')
    return data.items
  })
  if (result.ok) {
    statistics.value = result.data
    loaded.value = true
  }
})
</script>
