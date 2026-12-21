<template>
  <v-container>
    <v-row align="center">
      <v-col cols="12" md>
        <h3>{{ t('sandbox.rateLaboratory') }}</h3>
        <p class="text-medium-emphasis">{{ t('sandbox.rateDescription') }}</p>
        <v-alert type="info" variant="tonal" class="mt-2">{{
          t('sandbox.simulatedRateLimit')
        }}</v-alert>
      </v-col>
      <v-col cols="auto">
        <v-chip :color="blocked ? 'error' : 'success'" prepend-icon="$mdiSpeedometer">
          {{
            blocked
              ? t('sandbox.rateBlocked', { seconds: remainingSeconds })
              : t('sandbox.rateAccepting')
          }}
        </v-chip>
      </v-col>
    </v-row>

    <v-row class="mt-2">
      <v-col cols="12" md="7">
        <v-card :title="t('sandbox.rateSimulator')" prepend-icon="$mdiGauge">
          <v-card-text>
            <v-row>
              <v-col cols="12" sm="6">
                <v-text-field v-model="scope" :label="t('sandbox.rateScope')" hide-details />
              </v-col>
              <v-col cols="12" sm="6">
                <v-text-field v-model="subject" :label="t('sandbox.rateSubject')" hide-details />
              </v-col>
            </v-row>
            <v-progress-linear
              class="mt-6"
              :model-value="Math.min(failures, maxFailures) * (100 / maxFailures)"
              :color="blocked ? 'error' : failures >= maxFailures - 1 ? 'warning' : 'primary'"
              height="12"
              rounded="0"
            />
            <div class="d-flex justify-space-between mt-2 text-body-2">
              <span>{{ t('sandbox.rateFailures', { count: failures }) }}</span>
              <span>{{ t('sandbox.rateLimit', { count: maxFailures }) }}</span>
            </div>
          </v-card-text>
          <v-card-actions>
            <v-btn
              color="primary"
              prepend-icon="$mdiCloseCircleOutline"
              :disabled="blocked || !scope.trim() || !subject.trim()"
              @click="recordFailure"
            >
              {{ t('sandbox.rateRecordFailure') }}
            </v-btn>
            <v-btn
              prepend-icon="$mdiCheckCircleOutline"
              :disabled="!scope.trim() || !subject.trim()"
              @click="reset"
              >{{ t('sandbox.rateRecordSuccess') }}</v-btn
            >
          </v-card-actions>
        </v-card>
      </v-col>

      <v-col cols="12" md="5">
        <v-card :title="t('sandbox.rateBucket')" prepend-icon="$mdiDatabaseLock">
          <v-list density="compact">
            <v-list-item
              :title="t('sandbox.rateScope')"
              :subtitle="scope || t('sandbox.rateRequired')"
            />
            <v-list-item
              :title="t('sandbox.rateSubject')"
              :subtitle="subject || t('sandbox.rateRequired')"
            />
            <v-list-item
              :title="t('sandbox.rateWindow')"
              :subtitle="t('sandbox.rateSeconds', { count: 60 })"
            />
            <v-list-item
              :title="t('sandbox.rateTemporaryBlock')"
              :subtitle="t('sandbox.rateBlockDescription')"
            />
          </v-list>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'

definePage({
  meta: {
    title: 'sandbox.capability.rate-limit.title',
    icon: '$mdiSpeedometer',
    access: ['admin'],
    navigation: true,
  },
})

const maxFailures = 5
const blockSeconds = 60
const windowMs = 60_000
const { t } = useI18n()
const scope = ref('AUTH_LOGIN_USERNAME')
const subject = ref('admin')
type Bucket = { windowStartedAt: number; failures: number; blockedUntil: number | null }
const buckets = reactive(new Map<string, Bucket>())
const bucketKey = computed(() => JSON.stringify([scope.value, subject.value]))
const now = ref(Date.now())
const bucket = computed(() => buckets.get(bucketKey.value))
const failures = computed(() => {
  const current = bucket.value
  if (!current) return 0
  if ((current.blockedUntil ?? 0) <= now.value && current.windowStartedAt + windowMs <= now.value)
    return 0
  return current.failures
})
const blocked = computed(() => (bucket.value?.blockedUntil ?? 0) > now.value)
const remainingSeconds = computed(() =>
  Math.max(0, Math.ceil(((bucket.value?.blockedUntil ?? 0) - now.value) / 1000)),
)

const timer = window.setInterval(() => {
  now.value = Date.now()
}, 1_000)

onBeforeUnmount(() => window.clearInterval(timer))

function recordFailure() {
  if (!scope.value.trim() || !subject.value.trim() || blocked.value) return
  const timestamp = Date.now()
  now.value = timestamp
  const current = bucket.value
  const expired = !current || current.windowStartedAt + windowMs <= timestamp
  const nextFailures = expired ? 1 : current.failures + 1
  buckets.set(bucketKey.value, {
    windowStartedAt: expired ? timestamp : current.windowStartedAt,
    failures: nextFailures,
    blockedUntil: nextFailures >= maxFailures ? timestamp + blockSeconds * 1_000 : null,
  })
}

function reset() {
  buckets.delete(bucketKey.value)
}
</script>
