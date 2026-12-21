<template>
  <v-container fluid>
    <v-alert v-if="eventKey" :type="mediaError ? 'error' : 'info'" class="mb-3" aria-live="polite">
      {{ t(eventKey) }}<template v-if="mediaError">: {{ mediaError }}</template>
    </v-alert>
    <v-defaults-provider :defaults="{ VCol: { class: 'pa-6' } }">
      <v-row>
        <v-col cols="12" md="6" lg="4">
          <h3>PLAYBACK VIDEO</h3>
          <v-ov-media
            video
            :autoplay="false"
            format="blob"
            src="https://lachy.id.au/dev/markup/examples/video/bus.mp4"
          />
        </v-col>
        <v-col cols="12" md="6" lg="4">
          <h3>RECORD VIDEO</h3>
          <v-ov-media
            video
            @loading="cameraLoading"
            @device="cameraDevice"
            @started="cameraStarted"
            @paused="cameraPaused"
            @resumed="cameraResumed"
            @stopped="cameraStopped"
            @snapped="cameraSnapped"
            @recorded="cameraRecorded"
            @error="cameraError"
          />
        </v-col>
        <v-col cols="12" md="6" lg="4">
          <h3>TAKE A SNAP</h3>
          <v-ov-media
            video
            snap
            format="blob"
            @loading="cameraLoading"
            @device="cameraDevice"
            @started="cameraStarted"
            @paused="cameraPaused"
            @resumed="cameraResumed"
            @stopped="cameraStopped"
            @snapped="cameraSnapped"
            @recorded="cameraRecorded"
            @error="cameraError"
          />
        </v-col>
      </v-row>
      <v-row>
        <v-col cols="12" md="6" lg="4">
          <h3>PLAYBACK AUDIO FULL</h3>
          <v-ov-media
            audio
            :autoplay="false"
            src="https://onlinetestcase.com/wp-content/uploads/2023/06/100-KB-MP3.mp3"
            @loading="cameraLoading"
            @device="cameraDevice"
            @started="cameraStarted"
            @paused="cameraPaused"
            @resumed="cameraResumed"
            @stopped="cameraStopped"
            @snapped="cameraSnapped"
            @recorded="cameraRecorded"
            @error="cameraError"
          />
        </v-col>
        <v-col cols="12" md="6" lg="4">
          <h3>PLAYBACK AUDIO COMPACT</h3>
          <v-ov-media
            class="mt-4"
            audio
            compact
            :autoplay="false"
            variant="outlined"
            density="compact"
            src="https://onlinetestcase.com/wp-content/uploads/2023/06/100-KB-MP3.mp3"
            @loading="cameraLoading"
            @device="cameraDevice"
            @started="cameraStarted"
            @paused="cameraPaused"
            @resumed="cameraResumed"
            @stopped="cameraStopped"
            @snapped="cameraSnapped"
            @recorded="cameraRecorded"
            @error="cameraError"
          />
        </v-col>
        <v-col cols="12" md="6" lg="4">
          <h3>RECORD AUDIO FULL</h3>
          <v-ov-media
            audio
            @loading="cameraLoading"
            @device="cameraDevice"
            @started="cameraStarted"
            @paused="cameraPaused"
            @resumed="cameraResumed"
            @stopped="cameraStopped"
            @snapped="cameraSnapped"
            @recorded="cameraRecorded"
            @error="cameraError"
          />
        </v-col>
        <v-col cols="12" md="6" lg="4">
          <h3>RECORD AUDIO COMPACT</h3>
          <v-ov-media
            audio
            compact
            @loading="cameraLoading"
            @device="cameraDevice"
            @started="cameraStarted"
            @paused="cameraPaused"
            @resumed="cameraResumed"
            @stopped="cameraStopped"
            @snapped="cameraSnapped"
            @recorded="cameraRecorded"
            @error="cameraError"
          />
        </v-col>
      </v-row>
    </v-defaults-provider>
  </v-container>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

definePage({
  meta: {
    title: 'sandbox.component.media',
    access: ['admin'],
    navigation: true,
  },
})

const { t } = useI18n()
const eventKey = ref('')
const mediaError = ref('')
function event(key: string) {
  eventKey.value = `sandbox.media.${key}`
  mediaError.value = ''
}

function cameraLoading(loading: boolean) {
  event(loading ? 'loading' : 'ready')
}

function cameraDevice() {
  event('device')
}

function cameraStarted() {
  event('started')
}

function cameraPaused() {
  event('paused')
}

function cameraResumed() {
  event('resumed')
}

function cameraStopped() {
  event('stopped')
}

function cameraSnapped(snap: Blob) {
  event('snapshot')
  const url = URL.createObjectURL(snap)
  const a = document.createElement('a')
  a.href = url
  a.download = 'image/png'
  a.click()
  URL.revokeObjectURL(url)
}

function cameraRecorded(video: string | Blob) {
  event('recorded')
  if (typeof video === 'string') {
    return
  } else {
    const url = URL.createObjectURL(video)
    const a = document.createElement('a')
    a.href = url
    a.download = 'recording.webm'
    a.click()
    URL.revokeObjectURL(url)
  }
}

function cameraError(error: Error) {
  event('error')
  mediaError.value = error.message
}
</script>
