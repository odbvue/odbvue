<template>
  <p class="mb-3">{{ t('knoba.indexingDescription') }}</p>
  <p v-if="status?.reindexing" class="text-medium-emphasis">{{ t('knoba.reindexPending') }}</p>
  <v-ov-table ref="modelsTable" :options="options" @fetch="fetchModels" @action="modelAction" />
  <v-ov-dialog
    v-model="confirm"
    :title="t('knoba.startReindex')"
    :content="t('knoba.confirmReindex')"
    :actions="['knoba.cancel', 'knoba.startReindex']"
    action-cancel="knoba.cancel"
    action-submit="knoba.startReindex"
    @submit="reindex"
  />
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

const props = defineProps<{
  status?: components['schemas']['KnobaReadStatusResponse']
  statusLoading: boolean
}>()
const emit = defineEmits<{ refreshStatus: [] }>()
const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const modelsTable = useTemplateRef('modelsTable')
const activeModel = ref<string | null>()
const selectedModel = ref('')
const confirm = ref(false)
const working = ref(false)
const busy = computed(
  () =>
    working.value ||
    props.statusLoading ||
    !props.status ||
    !!props.status.reindexing ||
    props.status.indexingCount > 0,
)

const options = computed<OvTableOptions>(() => ({
  key: 'modelName',
  canRefresh: true,
  columns: [
    {
      name: 'modelName',
      label: 'knoba.modelName',
      format: activeModel.value
        ? {
            rules: { type: 'equals', params: activeModel.value },
            text: `${activeModel.value} (${t('knoba.activeModel')})`,
          }
        : undefined,
    },
    {
      name: 'actions',
      actions: [
        {
          name: 'knoba.startReindex',
          title: 'knoba.startReindex',
          key: 'modelName',
          format: busy.value
            ? [{ hidden: true }]
            : [
                ...(activeModel.value
                  ? [
                      {
                        rules: { type: 'equals' as const, params: activeModel.value },
                        icon: '$mdiRefresh',
                      },
                    ]
                  : []),
                { hidden: true },
              ],
        },
        {
          name: 'knoba.selectModel',
          title: 'knoba.selectModel',
          key: 'modelName',
          format: busy.value
            ? [{ hidden: true }]
            : [
                ...(activeModel.value
                  ? [
                      {
                        rules: { type: 'equals' as const, params: activeModel.value },
                        hidden: true,
                      },
                    ]
                  : []),
                { icon: '$mdiCheckCircle' },
              ],
        },
      ],
    },
  ],
}))

async function fetchModels({ cursor, limit, signal, complete }: OvTableFetchRequest) {
  const result = await ui.action('knoba.models', async () => {
    const { data, error } = await http.get<components['schemas']['KnobaListModelsResponse']>(
      '/knoba/models',
      { query: { cursor, limit }, signal },
    )
    if (signal.aborted) return
    if (error || !data) throw error ?? new Error('knoba.modelsError')
    return data
  })
  if (result.ok && result.data) activeModel.value = result.data.activeModel
  complete(result.ok ? result.data : undefined)
  if (!signal.aborted) emit('refreshStatus')
}

function modelAction(action: string, _rows: unknown, row?: unknown) {
  if (action !== 'knoba.selectModel' && action !== 'knoba.startReindex') return
  if (busy.value) return
  if (
    !row ||
    typeof row !== 'object' ||
    !('modelName' in row) ||
    typeof row.modelName !== 'string'
  ) {
    ui.error('knoba.modelSelectError')
    return
  }
  selectedModel.value = row.modelName
  confirm.value = true
}

async function reindex() {
  if (busy.value) return
  const selecting = selectedModel.value !== activeModel.value
  working.value = true
  const result = await ui.action('knoba.reindex', async () => {
    const response = selecting
      ? await http.put('/knoba/models/active', { modelName: selectedModel.value })
      : await http.post('/knoba/reindex')
    if (response.error) throw response.error
  })
  working.value = false
  if (result.ok) {
    ui.success(selecting ? 'knoba.modelSelected' : 'knoba.reindexRequested')
    if (selecting) await modelsTable.value?.fetch()
    else emit('refreshStatus')
  }
}
</script>
