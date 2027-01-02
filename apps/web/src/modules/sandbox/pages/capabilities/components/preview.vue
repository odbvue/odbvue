<template>
  <v-container fluid>
    <v-btn class="mr-2" @click="show('text')">{{ t('sandbox.previewText') }}</v-btn>
    <v-btn @click="show('blob')">{{ t('sandbox.previewBlob') }}</v-btn>
    <v-ov-preview
      v-model="open"
      :title="t('sandbox.component.preview')"
      :text="t('sandbox.previewSample')"
      :blob="blob"
    />
  </v-container>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

definePage({
  meta: {
    title: 'sandbox.component.preview',
    access: ['admin'],
    navigation: true,
  },
})

const { t } = useI18n()
const open = ref(false)
const mode = ref<'text' | 'blob'>('text')
const blob = computed(() =>
  mode.value === 'blob'
    ? new Blob([t('sandbox.previewSample')], { type: 'text/plain' })
    : undefined,
)

function show(type: 'text' | 'blob') {
  mode.value = type
  open.value = true
}
</script>
