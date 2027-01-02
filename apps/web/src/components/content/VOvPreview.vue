<template>
  <v-ov-dialog v-model="open" :title="title" closeable scrollable>
    <template #content>
      <v-progress-circular v-if="loading" indeterminate />
      <iframe v-else-if="objectUrl" :src="objectUrl" :title="title" sandbox="" class="preview" />
      <pre v-else class="preview-text">{{ text }}</pre>
    </template>
  </v-ov-dialog>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'

const open = defineModel<boolean>({ required: true })
const props = defineProps<{ title: string; loading?: boolean; blob?: Blob; text?: string }>()
const objectUrl = ref('')

function clear() {
  if (objectUrl.value) URL.revokeObjectURL(objectUrl.value)
  objectUrl.value = ''
}

watch(
  [open, () => props.blob],
  ([visible, blob]) => {
    clear()
    if (visible && blob) objectUrl.value = URL.createObjectURL(blob)
  },
  { immediate: true },
)
onBeforeUnmount(clear)
</script>

<style scoped>
.preview {
  width: 100%;
  height: 65vh;
  border: 0;
}

.preview-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
