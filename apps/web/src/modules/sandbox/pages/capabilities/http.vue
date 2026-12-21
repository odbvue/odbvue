<template>
  <v-container>
    <v-row align="center">
      <v-col cols="12" md>
        <h3>{{ t('sandbox.httpLaboratory') }}</h3>
        <p class="text-medium-emphasis">{{ t('sandbox.httpDescription') }}</p>
      </v-col>
      <v-col cols="auto">
        <v-chip :color="network.online.value ? 'success' : 'error'" prepend-icon="$mdiNetwork">
          {{ t(network.online.value ? 'sandbox.httpOnline' : 'sandbox.httpOffline') }}
        </v-chip>
      </v-col>
    </v-row>

    <v-row class="mt-2">
      <v-col v-for="scenario in scenarios" :key="scenario.name" cols="12" md="6" lg="4">
        <v-card class="h-100">
          <v-card-item
            :prepend-icon="scenario.icon"
            :title="t(`sandbox.http.${scenario.name}.title`)"
          />
          <v-card-text>{{ t(`sandbox.http.${scenario.name}.description`) }}</v-card-text>
          <v-card-actions>
            <v-btn
              :loading="running === scenario.name"
              :disabled="!!running"
              color="primary"
              @click="run(scenario.name)"
            >
              {{ t('sandbox.httpRun') }}
            </v-btn>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>

    <v-row class="mt-4">
      <v-col cols="12" md="4">
        <v-card :title="t('sandbox.httpCounters')" class="h-100">
          <v-list density="compact">
            <v-list-item :title="t('sandbox.httpRequests')" :subtitle="String(requestCount)" />
            <v-list-item :title="t('sandbox.httpRefreshes')" :subtitle="String(refreshCount)" />
            <v-list-item
              :title="t('sandbox.httpSlowRequests')"
              :subtitle="String(slowRequestCount)"
            />
          </v-list>
        </v-card>
      </v-col>
      <v-col cols="12" md="8">
        <v-card :title="t('sandbox.httpLatestResult')" class="h-100">
          <v-card-text>
            <pre class="result">{{ latestResult || t('sandbox.httpInitialResult') }}</pre>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { useHttp } from '@/capabilities/http'
import { useNetwork } from '@/capabilities/network'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

definePage({
  meta: {
    title: 'sandbox.capability.http.title',
    icon: '$mdiNetwork',
    access: ['admin'],
    navigation: true,
  },
})

type ScenarioName = 'success' | 'slow' | 'retry' | 'refresh' | 'concurrent' | 'network'

const requestCount = ref(0)
const refreshCount = ref(0)
const slowRequestCount = ref(0)
const running = ref<ScenarioName>()
const latestResult = ref('')
const { t } = useI18n()
const network = useNetwork()
let accessToken = 'expired'
let retryAttempts = 0

const scenarios: Array<{
  name: ScenarioName
  icon: string
}> = [
  {
    name: 'success',
    icon: '$mdiCheckCircle',
  },
  {
    name: 'slow',
    icon: '$mdiTimerSand',
  },
  {
    name: 'retry',
    icon: '$mdiReload',
  },
  {
    name: 'refresh',
    icon: '$mdiKeyChange',
  },
  {
    name: 'concurrent',
    icon: '$mdiAccountGroup',
  },
  {
    name: 'network',
    icon: '$mdiWifiOff',
  },
]

const http = useHttp({
  fetch: laboratoryFetch,
  configuration: {
    getAccessToken: () => accessToken,
    refreshAccessToken: async () => {
      refreshCount.value += 1
      await delay(100)
      accessToken = 'fresh'
      return true
    },
    slowRequestThresholdMs: 500,
    onSlowRequest: () => {
      slowRequestCount.value += 1
    },
  },
})

async function run(scenario: ScenarioName) {
  if (running.value) return
  running.value = scenario
  try {
    if (scenario === 'concurrent') {
      accessToken = 'expired'
      const responses = await Promise.all(
        Array.from({ length: 10 }, () => http.get('/laboratory/auth')),
      )
      latestResult.value = JSON.stringify(
        { statuses: responses.map((response) => response.status) },
        null,
        2,
      )
      return
    }

    if (scenario === 'retry') retryAttempts = 0
    if (scenario === 'refresh') accessToken = 'expired'
    const response = await http.get(`/laboratory/${scenario === 'refresh' ? 'auth' : scenario}`)
    latestResult.value = JSON.stringify(
      {
        status: response.status,
        data: response.data,
        error: response.error && { message: response.error.message, status: response.error.status },
        requestId: response.headers?.get('X-Request-Id'),
      },
      null,
      2,
    )
  } finally {
    running.value = undefined
  }
}

async function laboratoryFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  requestCount.value += 1
  const requestUrl = input instanceof Request ? input.url : input.toString()
  const url = new URL(requestUrl, window.location.origin)
  if (url.pathname.endsWith('/network')) throw new TypeError('Simulated network failure')
  if (url.pathname.endsWith('/slow')) await delay(650)
  if (url.pathname.endsWith('/retry') && retryAttempts++ < 2)
    return createResponse(503, { error: 'Try again' })
  if (
    url.pathname.endsWith('/auth') &&
    new Headers(init?.headers).get('Authorization') !== 'Bearer fresh'
  )
    return createResponse(401, { error: 'Expired token' })
  return createResponse(200, { ok: true, path: url.pathname })
}

function createResponse(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': crypto.randomUUID() },
  })
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
</script>

<style scoped>
.result {
  min-height: 8rem;
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
}
</style>
