<template>
  <v-container>
    <h3>{{ t('sandbox.capability.acl.title') }}</h3>
    <p class="text-medium-emphasis">
      {{ t('sandbox.aclDescription') }}
    </p>
    <v-alert type="warning" variant="tonal" class="mt-3">{{ t('sandbox.liveWarning') }}</v-alert>
    <v-alert v-if="!canManage" class="mt-3" type="warning" :text="t('sandbox.aclAdminRequired')" />
    <v-alert
      v-if="message"
      class="mt-3"
      :type="message.type"
      :text="message.text"
      closable
      @click:close="message = undefined"
    />
    <v-row class="mt-2">
      <v-col cols="12" md="5">
        <v-card :title="t('sandbox.aclHostGrant')" prepend-icon="$mdiShieldLock">
          <v-card-text>
            <v-select
              v-model="protocol"
              :items="protocols"
              :label="t('sandbox.aclProtocol')"
              @update:model-value="port = undefined"
            />
            <v-text-field v-model="host" :label="t('sandbox.aclHostLabel')" maxlength="255" />
            <v-text-field
              v-model.number="port"
              :label="t('sandbox.aclPort')"
              type="number"
              min="1"
              max="65535"
              :placeholder="String(defaultPort)"
              :hint="
                t('sandbox.aclPortHint', {
                  port: defaultPort,
                  privilege: protocol === 'ldap' ? 'connect' : protocol,
                })
              "
              persistent-hint
            />
          </v-card-text>
          <v-card-actions>
            <v-btn
              color="primary"
              :disabled="!valid || !canManage || !!busy"
              :loading="busy === 'add'"
              @click="change('add')"
              >{{ t('sandbox.demoAdd') }}</v-btn
            >
            <v-btn
              color="error"
              :disabled="!valid || !canManage || !!busy"
              :loading="busy === 'remove'"
              @click="confirmRemove"
              >{{ t('sandbox.remove') }}</v-btn
            >
          </v-card-actions>
        </v-card>
      </v-col>
      <v-col cols="12" md="7">
        <v-card :title="t('sandbox.aclGrants')">
          <v-table density="compact">
            <thead>
              <tr>
                <th>{{ t('sandbox.aclHost') }}</th>
                <th>{{ t('sandbox.aclLowerPort') }}</th>
                <th>{{ t('sandbox.aclUpperPort') }}</th>
                <th>{{ t('sandbox.aclPrivilege') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="item in items"
                :key="`${item.host}:${item.lowerPort}:${item.upperPort}:${item.privilege}`"
                :class="{ 'cursor-pointer': selectable(item) }"
                :tabindex="selectable(item) ? 0 : undefined"
                :aria-label="
                  selectable(item) ? t('sandbox.aclSelect', { host: item.host }) : undefined
                "
                @click="pick(item)"
                @keydown.enter.prevent="pick(item)"
                @keydown.space.prevent="pick(item)"
              >
                <td>{{ item.host }}</td>
                <td>{{ item.lowerPort ?? t('sandbox.aclAll') }}</td>
                <td>{{ item.upperPort ?? t('sandbox.aclAll') }}</td>
                <td>{{ item.privilege }}</td>
              </tr>
              <tr v-if="!items.length">
                <td colspan="4" class="text-medium-emphasis">
                  {{ t('sandbox.aclNothingLoaded') }}
                </td>
              </tr>
            </tbody>
          </v-table>
          <v-card-actions>
            <v-btn
              prepend-icon="$mdiRefresh"
              :disabled="!canManage || !!busy"
              :loading="busy === 'list'"
              @click="list"
              >{{ t('sandbox.aclLoad') }}</v-btn
            >
          </v-card-actions>
          <v-card-text class="text-medium-emphasis">
            {{ t('sandbox.aclRangeHint') }}
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
    <v-dialog
      :model-value="!!pendingRemove"
      max-width="480"
      :persistent="busy === 'remove'"
      @update:model-value="
        (open) => {
          if (!open && !busy) pendingRemove = undefined
        }
      "
    >
      <v-card :title="t('sandbox.confirmAclRemove')">
        <v-card-text
          >{{ pendingRemove?.protocol }}: {{ pendingRemove?.host }}:{{
            pendingRemove?.port
          }}</v-card-text
        >
        <v-card-actions>
          <v-btn :disabled="!!busy" @click="pendingRemove = undefined">{{
            t('sandbox.storageCancel')
          }}</v-btn>
          <v-btn color="error" :loading="busy === 'remove'" @click="removeConfirmed">{{
            t('sandbox.remove')
          }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import type { components } from '@/api/openapi.generated'

definePage({
  meta: {
    title: 'sandbox.capability.acl.title',
    icon: '$mdiShieldLock',
    access: ['admin'],
    navigation: true,
  },
})

type Item = components['schemas']['SandboxListAclItemsItem']
type Action = 'add' | 'remove' | 'list'

const auth = useAuth()
const { t } = useI18n()
const http = useHttp()
const canManage = computed(() => auth.authenticated.value && auth.hasRole('admin'))
const protocols = ['http', 'smtp', 'ldap'] as const
const protocol = ref<'http' | 'smtp' | 'ldap'>('http')
const host = ref('')
const port = ref<number | string>()
const defaultPort = computed(() => ({ http: 443, smtp: 587, ldap: 636 })[protocol.value])
const selectedPort = computed(() =>
  port.value === undefined || port.value === '' ? defaultPort.value : Number(port.value),
)
const valid = computed(
  () =>
    /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host.value) &&
    host.value.length <= 255 &&
    Number.isInteger(selectedPort.value) &&
    selectedPort.value >= 1 &&
    selectedPort.value <= 65535,
)
const items = ref<Item[]>([])
const busy = ref<Action>()
const message = ref<{ type: 'success' | 'error'; text: string }>()
const pendingRemove = ref<{ protocol: typeof protocol.value; host: string; port: number }>()

async function load() {
  const response = await http.get<components['schemas']['SandboxListAclResponse']>('/sandbox/acl')
  if (response.error || !response.data) throw response.error ?? new Error(t('sandbox.aclNoData'))
  items.value = response.data.items.map((item) => {
    if (
      (item.lowerPort !== null && !Number.isInteger(item.lowerPort)) ||
      (item.upperPort !== null && !Number.isInteger(item.upperPort))
    ) {
      throw new Error(t('sandbox.aclInvalidBounds'))
    }
    return {
      host: item.host,
      lowerPort: item.lowerPort,
      upperPort: item.upperPort,
      privilege: item.privilege.toLowerCase(),
    }
  })
}

async function run(action: Action, call: () => Promise<void>) {
  busy.value = action
  message.value = undefined
  try {
    await call()
    message.value = {
      type: 'success',
      text: t(action === 'list' ? 'sandbox.aclLoaded' : 'sandbox.aclUpdated'),
    }
  } catch (error) {
    message.value = {
      type: 'error',
      text: error instanceof Error ? error.message : t('sandbox.aclFailed'),
    }
  } finally {
    busy.value = undefined
  }
}

const list = () => run('list', load)
const change = (
  action: 'add' | 'remove',
  target = { protocol: protocol.value, host: host.value, port: selectedPort.value },
) =>
  run(action, async () => {
    if (!canManage.value) throw new Error(t('sandbox.aclAdminRequired'))
    const url = `/sandbox/acl/${target.protocol}/${encodeURIComponent(target.host)}?port=${target.port}`
    const response = action === 'add' ? await http.put(url) : await http.delete(url)
    if (response.error) throw response.error
    pendingRemove.value = undefined
    try {
      await load()
    } catch (error) {
      throw new Error(
        t('sandbox.aclRefreshFailed', {
          error: error instanceof Error ? error.message : t('sandbox.aclFailed'),
        }),
        { cause: error },
      )
    }
  })

function confirmRemove() {
  if (!valid.value || !canManage.value || busy.value) return
  pendingRemove.value = { protocol: protocol.value, host: host.value, port: selectedPort.value }
}

async function removeConfirmed() {
  if (!pendingRemove.value || busy.value) return
  await change('remove', pendingRemove.value)
}

const selectable = (item: Item) =>
  item.lowerPort != null &&
  item.lowerPort === item.upperPort &&
  (item.privilege === 'http' || item.privilege === 'smtp' || item.privilege === 'connect')

function pick(item: Item) {
  if (!selectable(item)) return
  host.value = item.host
  protocol.value =
    item.privilege === 'connect' ? 'ldap' : item.privilege === 'http' ? 'http' : 'smtp'
  port.value = item.lowerPort ?? undefined
}
</script>
