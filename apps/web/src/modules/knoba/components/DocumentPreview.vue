<template>
  <v-ov-dialog v-model="open" :title="t('knoba.preview')" closeable scrollable>
    <template #content>
      <v-progress-circular v-if="loading" indeterminate />
      <iframe
        v-else-if="objectUrl"
        :src="objectUrl"
        :title="t('knoba.preview')"
        sandbox=""
        class="document-preview"
      />
      <pre v-else class="document-preview-text">{{ text }}</pre>
    </template>
  </v-ov-dialog>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import type { components } from '@/api/openapi.generated'

const open = defineModel<boolean>({ required: true })
const props = defineProps<{ document?: { id: string; mimeType: string } }>()
const { t } = useI18n()
const http = useHttp()
const ui = useUi()
const loading = ref(false)
const objectUrl = ref('')
const text = ref('')
let request = 0

function clear() {
  if (objectUrl.value) URL.revokeObjectURL(objectUrl.value)
  objectUrl.value = ''
  text.value = ''
}

watch(
  [open, () => props.document],
  async ([visible, document]) => {
    const current = ++request
    clear()
    if (!visible || !document) {
      loading.value = false
      return
    }

    loading.value = true
    const result = await ui.action('knoba.preview', async () => {
      const url = `/knoba/documents/${encodeURIComponent(document.id)}`
      const mimeType = document.mimeType.toLowerCase().split(';', 1)[0]?.trim()
      const textType = ['text/plain', 'text/markdown', 'text/csv'].includes(mimeType ?? '')
      if (textType || (mimeType === 'application/pdf' && navigator.pdfViewerEnabled)) {
        const { data, error } = await http.get<Blob>(`${url}/download`, { responseType: 'blob' })
        if (error || !data) throw error ?? new Error('knoba.previewFailed')
        return { blob: new Blob([data], { type: textType ? 'text/plain' : mimeType }) }
      }
      const { data, error } = await http.get<components['schemas']['KnobaPreviewDocumentResponse']>(
        `${url}/text`,
      )
      if (error || !data) throw error ?? new Error('knoba.previewFailed')
      return { text: data.items[0]?.text || t('knoba.noExtractedText') }
    })
    if (current !== request) return
    loading.value = false
    if (!result.ok || !result.data) {
      open.value = false
    } else if (result.data.blob) {
      objectUrl.value = URL.createObjectURL(result.data.blob)
    } else {
      text.value = result.data.text ?? ''
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  request++
  clear()
})
</script>

<style scoped>
.document-preview {
  width: 100%;
  height: 65vh;
  border: 0;
}

.document-preview-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
