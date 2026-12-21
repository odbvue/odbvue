<template>
  <v-container>
    <div class="d-flex align-center justify-space-between mb-5">
      <h3>{{ t('sandbox.capability.emails.title') }}</h3>
      <v-chip :color="enabled ? 'success' : 'warning'">
        {{ t(enabled ? 'sandbox.emailAdministrator' : 'sandbox.emailAdministratorRequired') }}
      </v-chip>
    </div>
    <v-alert type="warning" variant="tonal" class="mb-4">{{ t('sandbox.liveWarning') }}</v-alert>

    <v-alert type="info" variant="tonal" class="mb-4">
      {{ t('sandbox.emailInstructions') }}
    </v-alert>
    <v-alert
      v-if="message"
      :type="message.type"
      :text="message.text"
      closable
      class="mb-4"
      @click:close="message = undefined"
    />

    <v-form @submit.prevent="send">
      <v-text-field
        v-model="address"
        :label="t('sandbox.emailRecipient')"
        type="email"
        required
        maxlength="240"
        :disabled="!!busy || !enabled"
      />
      <v-text-field
        v-model="name"
        :label="t('sandbox.emailRecipientName')"
        maxlength="240"
        :disabled="!!busy || !enabled"
      />
      <v-text-field
        v-model="subject"
        :label="t('sandbox.emailSubject')"
        required
        maxlength="240"
        :disabled="!!busy || !enabled"
      />
      <v-textarea
        v-model="content"
        :label="t('sandbox.emailContent')"
        required
        rows="6"
        :disabled="!!busy || !enabled"
      />
      <v-select
        v-model="priority"
        :label="t('sandbox.emailPriority')"
        :items="priorities"
        :disabled="!!busy || !enabled"
      />
      <v-file-input
        v-model="file"
        :label="t('sandbox.emailAttachment')"
        show-size
        :error-messages="fileError"
        :disabled="!!busy || !enabled"
      />
      <v-btn
        type="submit"
        color="primary"
        prepend-icon="$mdiEmail"
        :loading="busy === 'send'"
        :disabled="!canSend"
        >{{ t('sandbox.emailSend') }}</v-btn
      >
    </v-form>

    <v-ov-table
      v-if="enabled"
      ref="table"
      class="mt-8"
      title="sandbox.emailHistory"
      :options="options"
      :loading="!!busy"
      @fetch="fetchHistory"
      @action="onHistoryAction"
    />
    <p v-else>{{ t('sandbox.emailAdminRequired') }}</p>
  </v-container>
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

definePage({
  meta: {
    title: 'sandbox.capability.emails.title',
    icon: '$mdiEmail',
    access: ['admin'],
    navigation: true,
  },
})

const auth = useAuth()
const { t } = useI18n()
const http = useHttp()
const table = useTemplateRef('table')
const enabled = computed(() => auth.authenticated.value && auth.hasRole('admin'))
const address = ref('')
const name = ref('')
const subject = ref('')
const content = ref('')
const priority = ref(3)
const file = ref<File>()
const attachmentId = ref<string>()
const historyError = ref<string>()
const busy = ref<string>()
const message = ref<{ type: 'success' | 'error'; text: string }>()
const priorities = computed(() =>
  ['highest', 'high', 'normal', 'low', 'lowest'].map((level, index) => ({
    title: `${index + 1} - ${t(`sandbox.emailPriority.${level}`)}`,
    value: index + 1,
  })),
)
const fileError = computed(() =>
  file.value && file.value.size > 10 * 1024 * 1024 ? t('sandbox.emailAttachmentTooLarge') : '',
)
const canSend = computed(
  () =>
    enabled.value &&
    !busy.value &&
    !fileError.value &&
    !!address.value.trim() &&
    !!subject.value.trim() &&
    !!content.value.trim(),
)

const options = computed<OvTableOptions>(() => ({
  key: 'id',
  columns: [
    { name: 'id', label: 'sandbox.emailId' },
    { name: 'subject', label: 'sandbox.emailSubject' },
    {
      name: 'status',
      label: 'sandbox.emailStatus',
      format: [
        { rules: { type: 'equals', params: 'S' }, text: t('sandbox.emailSent'), color: 'success' },
        { rules: { type: 'equals', params: 'E' }, text: t('sandbox.emailError'), color: 'error' },
        { text: t('sandbox.emailQueued'), color: 'warning' },
      ],
    },
    { name: 'attempts', label: 'sandbox.emailAttempts' },
    { name: 'created', label: 'sandbox.emailCreated', format: { tsFormat: 'datetime' } },
    { name: 'delivered', label: 'sandbox.emailDelivered', format: { tsFormat: 'datetime' } },
    { name: 'error', label: 'sandbox.emailError', maxLength: 0 },
    { name: 'postponed', label: 'sandbox.emailRetryAfter', format: { tsFormat: 'datetime' } },
    {
      name: 'actions',
      label: 'sandbox.storageActions',
      actions: [
        {
          name: 'retry',
          title: 'sandbox.emailRetry',
          key: 'status',
          format: [
            { rules: { type: 'equals', params: 'S' }, hidden: true },
            { icon: '$mdiRefresh' },
          ],
        },
      ],
    },
  ],
}))

async function fetchHistory({ cursor, limit, signal, complete }: OvTableFetchRequest) {
  historyError.value = undefined
  try {
    const response = await http.get<components['schemas']['SandboxListEmailsResponse']>(
      '/sandbox/emails',
      { query: { cursor, limit }, signal },
    )
    if (signal.aborted) return complete()
    if (response.error || !response.data)
      throw response.error ?? new Error(t('sandbox.emailLoadError'))
    complete(response.data)
  } catch (error) {
    if (!signal.aborted) {
      historyError.value = error instanceof Error ? error.message : t('sandbox.emailLoadError')
      message.value = { type: 'error', text: historyError.value }
    }
    complete()
  }
}

async function run(action: string, call: () => Promise<void>) {
  if (busy.value || !enabled.value) return
  busy.value = action
  message.value = undefined
  try {
    await call()
  } catch (error) {
    message.value = {
      type: 'error',
      text: error instanceof Error ? error.message : t('sandbox.emailRequestError'),
    }
  } finally {
    busy.value = undefined
  }
}

async function refreshHistory(outcome: string) {
  const refreshed = await table.value?.fetch('first')
  if (!refreshed)
    throw new Error(
      t('sandbox.emailRefreshError', {
        outcome,
        error: historyError.value ?? t('sandbox.emailLoadError'),
      }),
    )
}

async function send() {
  if (!canSend.value) return
  await run('send', async () => {
    if (file.value && !attachmentId.value) {
      const upload = await http.upload<components['schemas']['SandboxUploadStorageResponse']>(
        '/sandbox/storage',
        file.value,
      )
      if (upload.error || !upload.data?.id) {
        throw upload.error ?? new Error(t('sandbox.emailUploadError'))
      }
      attachmentId.value = upload.data.id
    }
    const response = await http.post<components['schemas']['SandboxSendEmailResponse']>(
      '/sandbox/emails',
      {
        address: address.value.trim(),
        name: name.value.trim() || null,
        subject: subject.value.trim(),
        content: content.value,
        priority: priority.value,
        attachmentId: attachmentId.value ?? null,
      },
    )
    if (response.error || !response.data?.id) {
      const failure = response.error ?? new Error(t('sandbox.emailSendError'))
      const outcome = t('sandbox.emailFailureOutcome', { error: failure.message })
      await refreshHistory(outcome)
      throw new Error(outcome)
    }
    message.value = {
      type: 'success',
      text: t('sandbox.emailAccepted', { id: response.data.id }),
    }
    file.value = undefined
    attachmentId.value = undefined
    await refreshHistory(message.value.text)
  })
}

const retry = (id: string) =>
  run(`retry:${id}`, async () => {
    const response = await http.post(`/sandbox/emails/${encodeURIComponent(id)}/send`)
    if (response.error) {
      await refreshHistory(response.error.message)
      throw response.error
    }
    message.value = { type: 'success', text: t('sandbox.emailAccepted', { id }) }
    await refreshHistory(message.value.text)
  })

function onHistoryAction(action: string, _rows: unknown, row?: unknown) {
  if (action !== 'retry') return
  if (
    !row ||
    typeof row !== 'object' ||
    !('id' in row) ||
    typeof row.id !== 'string' ||
    !('status' in row) ||
    row.status === 'S'
  ) {
    message.value = { type: 'error', text: t('sandbox.emailLoadError') }
    return
  }
  void retry(row.id)
}

watch(file, () => {
  attachmentId.value = undefined
})
watch(
  enabled,
  () => {
    historyError.value = undefined
    attachmentId.value = undefined
  },
  { immediate: true },
)
</script>
