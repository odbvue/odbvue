<template>
  <v-container>
    <template v-if="roleDetails">
      <h3>{{ roleDetails.role }}</h3>
      <p v-if="roleDetails.description">{{ roleDetails.description }}</p>
      <div ref="assigned-area">
        <v-ov-table
          :key="role"
          ref="assigned"
          :options="assignedOptions"
          title="admin.roleUsers"
          @fetch="fetchAssigned"
          @action="onAssignedAction"
        />
      </div>
      <v-ov-dialog
        v-model="showAvailable"
        :title="t('admin.availableUsers')"
        :persistent="saving"
        :closeable="!saving"
        scrollable
        @after-leave="restoreAddFocus"
      >
        <template #content>
          <v-ov-table
            v-if="showAvailable"
            :options="availableOptions"
            :loading="saving"
            @fetch="fetchAvailable"
            @action="onAvailableAction"
          />
        </template>
      </v-ov-dialog>
      <v-ov-dialog
        v-model="confirmRemoval"
        :title="t('admin.confirmRemoveUserFromRole')"
        :content="
          t('admin.removeUserFromRoleConfirmation', { username: userToRemove?.username, role })
        "
        :actions="[
          'admin.cancel',
          { name: 'admin.removeUserFromRole', format: { color: 'warning' } },
        ]"
        action-cancel="admin.cancel"
        action-submit="admin.removeUserFromRole"
        @submit="removeUser"
      />
    </template>
  </v-container>
</template>

<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, useTemplateRef, watch, watchEffect } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { computedRouteParam, useRouting } from '@/capabilities/routing'
import { useUi } from '@/capabilities/ui'
import type { components, operations } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

type UserPage =
  | components['schemas']['AdminListRoleUsersResponse']
  | components['schemas']['AdminListAvailableRoleUsersResponse']
type RoleUpdate = Required<
  NonNullable<operations['admin_set_user_role']['requestBody']>['content']['application/json']
>
type SelectedUser = { id: string; username: string }

definePage({
  meta: {
    title: 'admin.roleDetails',
    icon: '$mdiKey',
    access: ['admin'],
    navigation: false,
  },
})

const role = computedRouteParam(useRoute(), 'role')
const routing = useRouting()
const http = useHttp()
const ui = useUi()
const auth = useAuth()
const { t } = useI18n()
const roleDetails = ref<components['schemas']['AdminGetRoleItemsItem']>()
const assignedArea = useTemplateRef('assigned-area')
const assignedTable = useTemplateRef('assigned')
const showAvailable = ref(false)
const confirmRemoval = ref(false)
const userToRemove = ref<SelectedUser>()
const saving = ref(false)
const endpoint = computed(() => `/admin/roles/${encodeURIComponent(role.value)}/users`)

watchEffect(() => routing.setBreadcrumb(roleDetails.value?.role))
onUnmounted(() => routing.setBreadcrumb())
watch(
  role,
  async (name, _previous, onCleanup) => {
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    roleDetails.value = undefined
    showAvailable.value = false
    confirmRemoval.value = false
    const result = await ui.action('admin.roles.details', async () => {
      const { data, error, status } = await http.get<components['schemas']['AdminGetRoleResponse']>(
        `/admin/roles/${encodeURIComponent(name)}`,
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      if (error) throw new Error(status === 404 ? 'admin.roleNotFound' : 'admin.loadRoleError')
      if (!data?.items[0]) throw new Error('admin.roleNotFound')
      return data.items[0]
    })
    if (!controller.signal.aborted && result.ok) roleDetails.value = result.data
  },
  { immediate: true },
)

const assignedOptions = computed<OvTableOptions>(() => ({
  key: 'id',
  stateKey: `admin.roles.${role.value}.users`,
  search: { placeholder: 'admin.searchUsers' },
  actions: [
    {
      name: 'admin.addUserToRole',
      title: 'admin.addUserToRole',
      format: { icon: '$mdiPlus', color: 'primary' },
    },
  ],
  columns: [
    { name: 'username', label: 'admin.username' },
    { name: 'displayName', label: 'admin.displayName' },
    {
      name: 'assignmentStatus',
      label: 'admin.status',
      format: [
        {
          rules: { type: 'equals', params: 'active' },
          text: t('admin.assignmentActive'),
          color: 'success',
        },
        { rules: { type: 'equals', params: 'scheduled' }, text: t('admin.assignmentScheduled') },
        {
          rules: { type: 'equals', params: 'expired' },
          text: t('admin.assignmentExpired'),
          color: 'warning',
        },
      ],
    },
    { name: 'validFrom', label: 'admin.validFrom', format: { tsFormat: 'datetime' } },
    { name: 'validTo', label: 'admin.validTo', format: { tsFormat: 'datetime' } },
    {
      name: 'actions',
      label: 'admin.roleActions',
      actions: [
        {
          name: 'admin.removeUserFromRole',
          title: 'admin.removeUserFromRole',
          key: 'id',
          format: [
            ...(role.value === 'admin' && auth.user.value?.id
              ? [{ rules: { type: 'equals' as const, params: auth.user.value.id }, hidden: true }]
              : []),
            { icon: '$mdiMinus', color: 'warning', hidden: saving.value },
          ],
        },
      ],
    },
  ],
}))

const availableOptions = computed<OvTableOptions>(() => ({
  key: 'id',
  search: { placeholder: 'admin.searchUsers' },
  columns: [
    { name: 'username', label: 'admin.username' },
    { name: 'displayName', label: 'admin.displayName' },
    {
      name: 'actions',
      label: 'admin.roleActions',
      actions: [
        {
          name: 'admin.addUserToRole',
          title: 'admin.addUserToRole',
          key: 'id',
          format: { icon: '$mdiPlus', hidden: saving.value },
        },
      ],
    },
  ],
}))

async function fetchUserPage(
  path: string,
  { cursor, limit, search, signal, complete }: OvTableFetchRequest,
) {
  if (signal.aborted) return complete()
  const result = await ui.action(`admin.roles.users.list:${path}`, async () => {
    const { data, error } = await http.get<UserPage>(path, {
      query: { cursor, limit, search },
      signal,
    })
    if (signal.aborted) return
    if (error || !data) throw new Error('admin.loadRoleUsersError')
    return data
  })
  if (signal.aborted || !result.ok || !result.data) return complete()
  complete(result.data)
}

function fetchAssigned(request: OvTableFetchRequest) {
  return fetchUserPage(endpoint.value, request)
}

function fetchAvailable(request: OvTableFetchRequest) {
  return fetchUserPage(`${endpoint.value}/available`, request)
}

function restoreAddFocus() {
  if (showAvailable.value) return
  assignedArea.value
    ?.querySelector<HTMLButtonElement>('button[name="admin.addUserToRole"]')
    ?.focus({ preventScroll: true })
}

function selectedUser(row: unknown): SelectedUser | undefined {
  if (
    row &&
    typeof row === 'object' &&
    'id' in row &&
    typeof row.id === 'string' &&
    row.id &&
    'username' in row &&
    typeof row.username === 'string' &&
    row.username
  ) {
    return { id: row.id, username: row.username }
  }
}

function onAssignedAction(action: string, _rows: unknown, row?: unknown) {
  if (saving.value) return
  if (action === 'admin.addUserToRole') {
    showAvailable.value = true
    return
  }
  if (action !== 'admin.removeUserFromRole') return
  const user = selectedUser(row)
  if (!user) return ui.error('admin.updateRoleError')
  if (role.value === 'admin' && user.id === auth.user.value?.id)
    return ui.error('admin.cannotRemoveOwnAdmin')
  userToRemove.value = user
  confirmRemoval.value = true
}

function onAvailableAction(action: string, _rows: unknown, row?: unknown) {
  if (action !== 'admin.addUserToRole' || saving.value) return
  const user = selectedUser(row)
  if (!user) {
    showAvailable.value = false
    return ui.error('admin.updateRoleError')
  }
  return setRole(user.id, true)
}

function removeUser() {
  if (userToRemove.value) return setRole(userToRemove.value.id, false)
}

async function setRole(userId: string, assigned: boolean) {
  if (saving.value) return
  const selectedRole = role.value
  if (!assigned && selectedRole === 'admin' && userId === auth.user.value?.id)
    return ui.error('admin.cannotRemoveOwnAdmin')
  saving.value = true
  try {
    const result = await ui.action('admin.users.roles.save', async () => {
      const payload: RoleUpdate = { role: selectedRole, assigned }
      const { error } = await http.put(`/admin/users/${encodeURIComponent(userId)}/roles`, payload)
      if (error) {
        if (error.status === 409 && error.problem?.code === 'ADMIN_LAST_ADMIN') throw error
        throw new Error('admin.updateRoleError')
      }
    })
    if (assigned) {
      showAvailable.value = false
      await nextTick()
    }
    if (!result.ok) return
    ui.success(assigned ? 'admin.userAddedToRole' : 'admin.userRemovedFromRole')
    if (role.value === selectedRole) await assignedTable.value?.fetch('first')
  } finally {
    saving.value = false
  }
}
</script>
