<template>
  <v-ov-preview
    v-model="open"
    :title="t('knoba.preview')"
    :loading="loading"
    :blob="blob"
    :text="text"
  />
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
const blob = ref<Blob>()
const text = ref('')
let request = 0

function clear() {
  blob.value = undefined
  text.value = ''
}

watch(
  [open, () => props.document],
  async ([visible, document], _previous, onCleanup) => {
    const current = ++request
    clear()
    if (!visible || !document) {
      loading.value = false
      return
    }

    loading.value = true
    const controller = new AbortController()
    const { signal } = controller
    onCleanup(() => controller.abort())
    const result = await ui.action('knoba.preview', async () => {
      const url = `/knoba/documents/${encodeURIComponent(document.id)}`
      const mimeType = document.mimeType.toLowerCase().split(';', 1)[0]?.trim()
      const textType = ['text/plain', 'text/markdown', 'text/csv'].includes(mimeType ?? '')
      if (textType || (mimeType === 'application/pdf' && navigator.pdfViewerEnabled)) {
        const { data, error } = await http.get<Blob>(`${url}/download`, {
          responseType: 'blob',
          signal,
        })
        if (signal.aborted) return
        if (error || !data) throw error ?? new Error('knoba.previewFailed')
        return { blob: new Blob([data], { type: textType ? 'text/plain' : mimeType }) }
      }
      const { data, error } = await http.get<components['schemas']['KnobaPreviewDocumentResponse']>(
        `${url}/text`,
        { signal },
      )
      if (signal.aborted) return
      if (error || !data) throw error ?? new Error('knoba.previewFailed')
      return { text: data.items[0]?.text || t('knoba.noExtractedText') }
    })
    if (signal.aborted || current !== request) return
    loading.value = false
    if (!result.ok || !result.data) {
      open.value = false
    } else if (result.data.blob) {
      blob.value = result.data.blob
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
