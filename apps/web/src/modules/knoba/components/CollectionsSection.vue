<template>
  <section class="mb-6">
    <v-ov-table
      ref="table"
      :options="options"
      @fetch="fetchCollections"
      @action="collectionAction"
    />
  </section>
  <v-ov-dialog
    v-model="editing"
    :title="t(selected ? 'knoba.editCollection' : 'knoba.createCollection')"
    closeable
  >
    <template #content>
      <v-text-field v-model="name" :label="t('knoba.collectionName')" />
      <v-textarea v-model="description" :label="t('knoba.collectionDescription')" />
      <v-switch v-if="selected" v-model="active" :label="t('knoba.collectionActive')" />
      <v-btn :disabled="!name.trim() || saving" :loading="saving" @click="saveCollection">
        {{ t('knoba.saveCollection') }}
      </v-btn>
    </template>
  </v-ov-dialog>
  <v-ov-dialog
    v-model="confirmDelete"
    :title="t('knoba.deleteCollection')"
    :content="t('knoba.confirmDeleteCollection', { name: selected?.collectionName })"
    :actions="['knoba.cancel', 'knoba.deleteCollection']"
    action-cancel="knoba.cancel"
    action-submit="knoba.deleteCollection"
    @submit="deleteCollection"
  />
  <v-ov-dialog v-model="rolesOpen" :title="t('knoba.collectionRoles')" closeable scrollable>
    <template #content>
      <v-ov-table
        v-if="rolesOpen"
        :options="roleOptions"
        @fetch="fetchRoles"
        @action="roleAction"
      />
    </template>
  </v-ov-dialog>
</template>

<script setup lang="ts">
import { ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

type Collection = Pick<
  components['schemas']['KnobaListCollectionsItemsItem'],
  'id' | 'collectionName' | 'description' | 'active'
>
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const table = useTemplateRef('table')
const editing = ref(false)
const confirmDelete = ref(false)
const rolesOpen = ref(false)
const saving = ref(false)
const selected = ref<Collection>()
const name = ref('')
const description = ref('')
const active = ref(true)

const options: OvTableOptions = {
  key: 'id',
  canRefresh: true,
  search: { placeholder: 'knoba.searchCollections' },
  actions: [
    {
      name: 'knoba.createCollection',
      title: 'knoba.createCollection',
      format: { icon: '$mdiPlus' },
    },
  ],
  columns: [
    { name: 'collectionName', label: 'knoba.collectionName' },
    { name: 'description', label: 'knoba.collectionDescription' },
    { name: 'active', label: 'knoba.collectionActive' },
    {
      name: 'actions',
      label: 'knoba.actions',
      align: 'right',
      actions: [
        {
          name: 'knoba.editCollection',
          title: 'knoba.editCollection',
          format: { icon: '$mdiPencil' },
        },
        {
          name: 'knoba.collectionRoles',
          title: 'knoba.collectionRoles',
          format: { icon: '$mdiAccountKey' },
        },
        {
          name: 'knoba.deleteCollection',
          title: 'knoba.deleteCollection',
          format: { icon: '$mdiDelete' },
        },
      ],
    },
  ],
}
const roleOptions: OvTableOptions = {
  key: 'role',
  search: { placeholder: 'knoba.searchRoles' },
  columns: [
    { name: 'role', label: 'knoba.role' },
    { name: 'description', label: 'knoba.collectionDescription' },
    {
      name: 'actions',
      label: 'knoba.actions',
      align: 'right',
      actions: [
        {
          name: 'knoba.grantRead',
          title: 'knoba.grantRead',
          key: 'assigned',
          format: [{ rules: { type: 'equals', params: 0 }, icon: '$mdiPlus' }, { hidden: true }],
        },
        {
          name: 'knoba.revokeRead',
          title: 'knoba.revokeRead',
          key: 'assigned',
          format: [{ rules: { type: 'equals', params: 1 }, icon: '$mdiMinus' }, { hidden: true }],
        },
      ],
    },
  ],
}

async function fetchCollections({ cursor, limit, search, signal, complete }: OvTableFetchRequest) {
  const result = await ui.action('knoba.collections', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaListCollectionsResponse']>(
      '/knoba/collections',
      { query: { cursor, limit, search }, signal },
    )
    if (signal.aborted) return
    if (error || !data) throw error ?? new Error('knoba.collectionsError')
    return data
  })
  complete(result.ok ? result.data : undefined)
}

function collectionAction(action: string, _rows: unknown, row?: unknown) {
  if (saving.value) return
  if (action === 'knoba.createCollection') {
    selected.value = undefined
    name.value = ''
    description.value = ''
    active.value = true
    editing.value = true
    return
  }
  if (
    !row ||
    typeof row !== 'object' ||
    !('id' in row) ||
    typeof row.id !== 'string' ||
    !('collectionName' in row) ||
    typeof row.collectionName !== 'string' ||
    !('active' in row) ||
    typeof row.active !== 'boolean'
  ) {
    ui.error('knoba.collectionsError')
    return
  }
  selected.value = {
    id: row.id,
    collectionName: row.collectionName,
    active: row.active,
    description:
      'description' in row && typeof row.description === 'string' ? row.description : null,
  }
  if (action === 'knoba.editCollection') {
    name.value = row.collectionName
    description.value = selected.value.description ?? ''
    active.value = row.active
    editing.value = true
  } else if (action === 'knoba.deleteCollection') {
    confirmDelete.value = true
  } else if (action === 'knoba.collectionRoles') {
    rolesOpen.value = true
  }
}

async function saveCollection() {
  if (!name.value.trim() || saving.value) return
  saving.value = true
  try {
    const result = await ui.action('knoba.saveCollection', async () => {
      const payload = {
        name: name.value.trim(),
        description: description.value,
        active: active.value,
      }
      const response = selected.value
        ? await http.put(`/knoba/collections/${encodeURIComponent(selected.value.id)}`, payload)
        : await http.post('/knoba/collections', payload)
      if (response.error) throw response.error
    })
    if (result.ok) {
      editing.value = false
      ui.success('knoba.collectionSaved')
      emit('changed')
      await table.value?.fetch('first')
    }
  } finally {
    saving.value = false
  }
}

async function deleteCollection() {
  const collection = selected.value
  if (!collection || saving.value) return
  saving.value = true
  try {
    const result = await ui.action('knoba.deleteCollection', async () => {
      const { error } = await http.delete(`/knoba/collections/${encodeURIComponent(collection.id)}`)
      if (error) throw error
    })
    if (result.ok) {
      ui.success('knoba.collectionDeleted')
      emit('changed')
      await table.value?.fetch('first')
    }
  } finally {
    saving.value = false
  }
}

async function fetchRoles({ cursor, limit, search, signal, complete }: OvTableFetchRequest) {
  const collection = selected.value
  if (!collection) return complete()
  const result = await ui.action('knoba.collectionRoles', async () => {
    const { data, error } = await http.get<
      components['schemas']['KnobaListCollectionRolesResponse']
    >(`/knoba/collections/${encodeURIComponent(collection.id)}/roles`, {
      query: { cursor, limit, search },
      signal,
    })
    if (signal.aborted) return
    if (error || !data) throw error ?? new Error('knoba.collectionRolesError')
    return data
  })
  complete(result.ok ? result.data : undefined)
}

async function roleAction(action: string, _rows: unknown, row?: unknown) {
  const collection = selected.value
  if (saving.value || !collection || !['knoba.grantRead', 'knoba.revokeRead'].includes(action))
    return
  if (!row || typeof row !== 'object' || !('role' in row) || typeof row.role !== 'string') {
    ui.error('knoba.collectionRolesError')
    return
  }
  const role = row.role
  saving.value = true
  try {
    const result = await ui.action('knoba.collectionRoles', async () => {
      const { error } = await http.put(
        `/knoba/collections/${encodeURIComponent(collection.id)}/roles`,
        {
          role,
          assigned: action === 'knoba.grantRead',
        },
      )
      if (error) throw error
    })
    if (result.ok) {
      rolesOpen.value = false
      ui.success('knoba.collectionRoleSaved')
    }
  } finally {
    saving.value = false
  }
}
</script>
