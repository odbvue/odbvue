<template>
  <v-ov-table ref="table" :options="options" @fetch="fetchPage" @action="onAction" />
  <v-ov-dialog
    v-model="confirm"
    :title="t(confirmationTitle)"
    :content="t(confirmationText)"
    :actions="['admin.cancel', { name: actionName, format: { color: 'warning' } }]"
    action-cancel="admin.cancel"
    :action-submit="actionName"
    @submit="submit"
  />
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

type AccessPage =
  | components['schemas']['AdminListUserSessionsResponse']
  | components['schemas']['AdminListUserIdentitiesResponse']

const props = defineProps<{ userId: string; kind: 'sessions' | 'identities' }>()
const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const table = useTemplateRef('table')
const confirm = ref(false)
const busy = ref(false)
const selectedId = ref('')
const all = ref(false)
const endpoint = computed(() => `/admin/users/${encodeURIComponent(props.userId)}/${props.kind}`)
const actionName = computed(() =>
  all.value
    ? 'admin.revokeAllSessions'
    : props.kind === 'sessions'
      ? 'admin.revokeSession'
      : 'admin.unlinkIdentity',
)
const confirmationTitle = computed(() =>
  all.value
    ? 'admin.confirmRevokeAll'
    : props.kind === 'sessions'
      ? 'admin.confirmRevokeSession'
      : 'admin.confirmUnlinkIdentity',
)
const confirmationText = computed(() =>
  all.value
    ? 'admin.revokeAllConfirmation'
    : props.kind === 'sessions'
      ? 'admin.revokeSessionConfirmation'
      : 'admin.unlinkIdentityConfirmation',
)
const options = computed<OvTableOptions>(() => ({
  key: 'id',
  stateKey: `admin.users.${props.userId}.${props.kind}`,
  search: {
    placeholder: props.kind === 'sessions' ? 'admin.searchSessions' : 'admin.searchIdentities',
  },
  actions:
    props.kind === 'sessions'
      ? [
          {
            name: 'admin.revokeAllSessions',
            title: 'admin.revokeAllSessions',
            format: { icon: '$mdiCancel', color: 'warning', hidden: busy.value },
          },
        ]
      : [],
  columns: [
    ...(props.kind === 'sessions'
      ? [
          {
            name: 'createdAt',
            label: 'admin.createdAt',
            format: { tsFormat: 'datetime' as const },
          },
          {
            name: 'lastUsedAt',
            label: 'admin.sessionLastUsed',
            format: { tsFormat: 'datetime' as const },
          },
          {
            name: 'expiresAt',
            label: 'admin.sessionExpires',
            format: { tsFormat: 'datetime' as const },
          },
          {
            name: 'revokedAt',
            label: 'admin.sessionRevoked',
            format: { tsFormat: 'datetime' as const },
          },
          { name: 'userAgent', label: 'admin.sessionUserAgent' },
          { name: 'ipAddress', label: 'admin.sessionIp' },
        ]
      : [
          {
            name: 'provider',
            label: 'admin.identityProvider',
            format: [
              {
                rules: { type: 'equals' as const, params: 'password' },
                text: t('admin.identityPassword'),
              },
              { rules: { type: 'equals' as const, params: 'ldap' }, text: t('admin.identityLdap') },
              {
                rules: { type: 'equals' as const, params: 'google' },
                text: t('admin.identityGoogle'),
              },
              {},
            ],
          },
          { name: 'subject', label: 'admin.identitySubject' },
          {
            name: 'linkStatus',
            label: 'admin.identityStatus',
            format: { text: t('admin.identityLinked') },
          },
          {
            name: 'createdAt',
            label: 'admin.identityLinkedAt',
            format: { tsFormat: 'datetime' as const },
          },
        ]),
    {
      name: 'actions',
      label: 'admin.roleActions',
      actions: [
        {
          name: props.kind === 'sessions' ? 'admin.revokeSession' : 'admin.unlinkIdentity',
          title: props.kind === 'sessions' ? 'admin.revokeSession' : 'admin.unlinkIdentity',
          key: props.kind === 'sessions' ? 'id' : 'provider',
          format:
            props.kind === 'sessions'
              ? { icon: '$mdiMinus', color: 'warning', hidden: busy.value }
              : [
                  ...['password', 'ldap', 'google'].map((provider) => ({
                    rules: { type: 'equals' as const, params: provider },
                    icon: '$mdiMinus',
                    color: 'warning',
                    hidden: busy.value,
                  })),
                  { hidden: true },
                ],
        },
      ],
    },
  ],
}))

async function fetchPage({ cursor, limit, search, signal, complete }: OvTableFetchRequest) {
  if (signal.aborted) return complete()
  const result = await ui.action(`admin.users.${props.kind}.list`, async () => {
    const { data, error } = await http.get<AccessPage>(endpoint.value, {
      query: { cursor, limit, search },
      signal,
    })
    if (signal.aborted) return
    if (error || !data) throw new Error('admin.loadAccessError')
    return data
  })
  if (signal.aborted || !result.ok || !result.data) return complete()
  complete(result.data)
}

function onAction(action: string, _rows: unknown, row?: unknown) {
  if (busy.value) return
  all.value = action === 'admin.revokeAllSessions'
  if (!all.value) {
    if (action !== 'admin.revokeSession' && action !== 'admin.unlinkIdentity') return
    if (!row || typeof row !== 'object' || !('id' in row) || typeof row.id !== 'string')
      return ui.error('admin.updateAccessError')
    selectedId.value = row.id
  }
  confirm.value = true
}

async function submit() {
  if (busy.value) return
  busy.value = true
  try {
    const result = await ui.action(`admin.users.${props.kind}.update`, async () => {
      const path = all.value
        ? endpoint.value
        : `${endpoint.value}/${encodeURIComponent(selectedId.value)}`
      const { error } = await http.delete(path)
      if (error?.problem?.code === 'AUTH_LAST_IDENTITY') throw error
      if (error) throw new Error('admin.updateAccessError')
    })
    if (!result.ok) return
    ui.success('admin.accessUpdated')
    await table.value?.fetch('first')
  } finally {
    busy.value = false
  }
}
</script>
