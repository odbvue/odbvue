<template>
  <v-container>
    <v-row align="center">
      <v-col cols="12" md
        ><h3>{{ t('sandbox.capability.audit.title') }}</h3></v-col
      >
      <v-col cols="12" md="auto">
        <v-chip
          :color="auth.authenticated.value ? 'success' : 'warning'"
          prepend-icon="$mdiShieldLock"
        >
          {{
            t(auth.authenticated.value ? 'sandbox.authenticated' : 'sandbox.authenticationRequired')
          }}
        </v-chip>
      </v-col>
    </v-row>
    <v-alert type="warning" variant="tonal" class="mt-3">{{ t('sandbox.liveWarning') }}</v-alert>

    <v-alert
      v-if="notice"
      class="mt-2"
      :type="notice.type"
      :text="notice.text"
      closable
      @click:close="notice = undefined"
    />

    <v-row class="mt-2">
      <v-col cols="12">
        <v-text-field
          v-model="message"
          :label="t('sandbox.schedulerMessage')"
          maxlength="2000"
          hide-details="auto"
        />
        <div class="d-flex flex-wrap ga-2 mt-3">
          <v-btn
            prepend-icon="$mdiInformation"
            color="primary"
            :disabled="!canWrite"
            :loading="busy === 'info'"
            @click="write('info')"
            >{{ t('sandbox.auditWriteInfo') }}</v-btn
          >
          <v-btn
            prepend-icon="$mdiAlert"
            color="warning"
            :disabled="!canWrite"
            :loading="busy === 'warn'"
            @click="write('warn')"
            >{{ t('sandbox.auditWriteWarn') }}</v-btn
          >
          <v-btn
            prepend-icon="$mdiAlertCircle"
            color="error"
            :disabled="!canWrite"
            :loading="busy === 'error'"
            @click="write('error')"
            >{{ t('sandbox.auditRaiseError') }}</v-btn
          >
        </div>
      </v-col>
    </v-row>

    <v-ov-table
      v-if="auth.authenticated.value"
      ref="table"
      class="mt-4"
      title="sandbox.auditLogs"
      :options="options"
      :loading="!!busy"
      @fetch="fetchAudit"
    />
  </v-container>
</template>

<script setup lang="ts">
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { computed, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

definePage({
  meta: {
    title: 'sandbox.capability.audit.title',
    icon: '$mdiClipboardText',
    access: ['admin'],
    navigation: true,
  },
})

type Severity = 'info' | 'warn' | 'error'
const auth = useAuth()
const http = useHttp()
const { t } = useI18n()
const table = useTemplateRef('table')
const message = ref('Sandbox audit sample')
const busy = ref<Severity>()
const notice = ref<{ type: 'success' | 'error'; text: string }>()
const canWrite = computed(() => auth.authenticated.value && !!message.value.trim() && !busy.value)
const options: OvTableOptions = {
  key: 'id',
  columns: [
    { name: 'eventTimestamp', label: 'sandbox.schedulerTime', format: { tsFormat: 'datetime' } },
    { name: 'severityText', label: 'sandbox.schedulerSeverity' },
    { name: 'body', label: 'sandbox.schedulerMessage' },
    { name: 'attributes', label: 'sandbox.schedulerDetails', maxLength: 0 },
  ],
}

async function fetchAudit({ cursor, limit, signal, complete }: OvTableFetchRequest) {
  try {
    const response = await http.get<components['schemas']['SandboxListAuditResponse']>(
      '/sandbox/audit',
      { query: { cursor, limit }, signal },
    )
    if (signal.aborted) return complete()
    if (response.error || !response.data) throw response.error ?? new Error('No data')
    complete(response.data)
  } catch {
    if (!signal.aborted) {
      notice.value = {
        type: 'error',
        text: [notice.value?.text, t('sandbox.auditLoadError')].filter(Boolean).join(' '),
      }
    }
    complete()
  }
}

async function write(severity: Severity) {
  busy.value = severity
  notice.value = undefined
  try {
    const response = await http.post(`/sandbox/audit/${severity}`, { message: message.value })
    const errorData = response.error?.data
    const expectedError =
      severity === 'error' &&
      typeof errorData === 'object' &&
      errorData !== null &&
      'code' in errorData &&
      errorData.code === 'SANDBOX_AUDIT_ERROR'
    notice.value = response.error
      ? {
          type: 'error',
          text: t(expectedError ? 'sandbox.auditExpectedError' : 'sandbox.auditRequestError'),
        }
      : {
          type: 'success',
          text: t('sandbox.auditWriteSuccess', { severity: severity.toUpperCase() }),
        }
    await table.value?.fetch('first')
  } catch {
    notice.value = { type: 'error', text: t('sandbox.auditRequestError') }
  } finally {
    busy.value = undefined
  }
}
</script>
