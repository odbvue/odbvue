<template>
  <v-container>
    <v-row align="center">
      <v-col cols="12" md>
        <h3>{{ t('sandbox.capability.settings.title') }}</h3>
        <p class="text-medium-emphasis">{{ t('sandbox.settingsDescription') }}</p>
      </v-col>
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
      v-if="message"
      class="mt-2"
      :type="message.type"
      :text="message.text"
      closable
      @click:close="message = undefined"
    />

    <v-row class="mt-2">
      <v-col cols="12" md="5">
        <v-card :title="t('sandbox.setting')" prepend-icon="$mdiCog">
          <v-card-text>
            <v-text-field
              v-model="id"
              label="ID"
              hide-details="auto"
              class="mb-3"
              maxlength="128"
            />
            <v-text-field
              v-model="value"
              :label="t(secret ? 'sandbox.settingNewSecret' : 'sandbox.settingValue')"
              :type="secret ? 'password' : 'text'"
              :placeholder="secret ? t('sandbox.settingHidden') : undefined"
              :readonly="!editable"
              :hint="
                trustedSetup
                  ? t('sandbox.settingTrustedSetup')
                  : secret
                    ? t('sandbox.settingSecretHint')
                    : undefined
              "
              :persistent-hint="secret || trustedSetup"
              hide-details="auto"
              maxlength="2000"
            />
          </v-card-text>
          <v-card-actions>
            <v-btn
              color="primary"
              prepend-icon="$mdiContentSave"
              :disabled="!editable || !auth.authenticated.value || !!busy || (secret && !value)"
              :loading="busy === 'write'"
              @click="write"
              >{{ t('sandbox.settingWrite') }}</v-btn
            >
            <v-btn
              prepend-icon="$mdiDatabaseSearch"
              :disabled="!id || !auth.authenticated.value || !!busy"
              :loading="busy === 'read'"
              @click="read"
              >{{ t('sandbox.settingRead') }}</v-btn
            >
          </v-card-actions>
        </v-card>
      </v-col>

      <v-col cols="12" md="7">
        <v-card :title="t('sandbox.settingsAll')" prepend-icon="$mdiDatabaseSearch">
          <v-ov-table
            v-if="auth.authenticated.value"
            :options="options"
            :loading="!!busy"
            @fetch="fetchSettings"
            @action="onTableAction"
          />
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

definePage({
  meta: {
    title: 'sandbox.capability.settings.title',
    icon: '$mdiCog',
    access: ['admin'],
    navigation: true,
  },
})

type Item = components['schemas']['SandboxListSettingsItemsItem']
type Action = 'read' | 'write'

const auth = useAuth()
const { t } = useI18n()
const http = useHttp()
const id = ref('SANDBOX_DEMO')
const value = ref('')
const items = ref<Item[]>([])
const loaded = ref<{ id: string; meta: unknown; readonly?: string | null }>()
const secretMeta = (meta: unknown) =>
  meta !== null && typeof meta === 'object' && 'secret' in meta && meta.secret === 'Y'
const current = computed(() =>
  loaded.value?.id === id.value ? loaded.value : items.value.find((item) => item.id === id.value),
)
const secret = computed(() => secretMeta(current.value?.meta))
const trustedSetup = computed(() => current.value?.readonly === 'Y')
const editable = computed(() => current.value?.readonly === 'N')
const busy = ref<Action>()
const message = ref<{ type: 'success' | 'error'; text: string }>()
const options: OvTableOptions = {
  key: 'id',
  columns: [
    { name: 'id', label: 'sandbox.settingId' },
    { name: 'value', label: 'sandbox.settingValue' },
    {
      name: 'actions',
      label: 'sandbox.storageActions',
      actions: [{ name: 'select', title: 'sandbox.selectSetting', format: { icon: '$mdiPencil' } }],
    },
  ],
}

const url = () => `/sandbox/settings/${encodeURIComponent(id.value)}`

watch(
  id,
  () => {
    value.value = ''
    loaded.value = undefined
  },
  { flush: 'sync' },
)

async function run(action: Action, success: string, failure: string, call: () => Promise<void>) {
  busy.value = action
  message.value = undefined
  try {
    await call()
    message.value = { type: 'success', text: success }
  } catch {
    message.value = { type: 'error', text: failure }
  } finally {
    busy.value = undefined
  }
}

const write = () =>
  run('write', t('sandbox.settingSaved'), t('sandbox.settingSaveError'), async () => {
    const response = await http.put(url(), { value: value.value })
    if (response.error) throw response.error
    if (secret.value) value.value = ''
  })

const read = () =>
  run('read', t('sandbox.settingLoaded'), t('sandbox.settingReadError'), async () => {
    const requested = id.value
    const response = await http.get<components['schemas']['SandboxReadSettingResponse']>(url())
    if (response.error || !response.data) throw response.error ?? new Error('Not found')
    if (id.value !== requested) return
    loaded.value = { id: requested, meta: response.data.meta, readonly: response.data.readonly }
    value.value = secret.value ? '' : (response.data.value ?? '')
  })

async function fetchSettings({ cursor, limit, signal, complete }: OvTableFetchRequest) {
  try {
    const response = await http.get<components['schemas']['SandboxListSettingsResponse']>(
      '/sandbox/settings',
      { query: { cursor, limit }, signal },
    )
    if (signal.aborted) return complete()
    if (response.error || !response.data) throw response.error ?? new Error('No data')
    items.value = response.data.items
    complete(response.data)
  } catch {
    if (!signal.aborted) message.value = { type: 'error', text: t('sandbox.settingsLoadError') }
    complete()
  }
}

function onTableAction(action: string, _rows: unknown, row?: unknown) {
  if (action !== 'select') return
  if (!row || typeof row !== 'object' || !('id' in row)) {
    message.value = { type: 'error', text: t('sandbox.settingsLoadError') }
    return
  }
  const item = items.value.find((candidate) => candidate.id === row.id)
  if (item) pick(item)
  else message.value = { type: 'error', text: t('sandbox.settingsLoadError') }
}

function pick(item: Item) {
  id.value = item.id
  loaded.value = item
  value.value = secret.value ? '' : (item.value ?? '')
}
</script>
