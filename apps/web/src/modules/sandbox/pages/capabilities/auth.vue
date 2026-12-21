<template>
  <v-container>
    <v-row align="center">
      <v-col cols="12" md>
        <h3>{{ t('sandbox.authLaboratory') }}</h3>
        <p class="text-medium-emphasis">{{ t('sandbox.authDescription') }}</p>
      </v-col>
      <v-col cols="auto">
        <v-chip
          :color="auth.authenticated.value ? 'success' : 'secondary'"
          prepend-icon="$mdiShieldAccount"
        >
          {{
            auth.authenticated.value ? auth.user.value?.username : t('sandbox.authIdentityMissing')
          }}
        </v-chip>
      </v-col>
    </v-row>
    <v-alert type="warning" variant="tonal" class="mt-3">{{ t('sandbox.liveWarning') }}</v-alert>

    <v-row class="mt-2">
      <v-col cols="12" md="6">
        <v-card :title="t('sandbox.authSession')" prepend-icon="$mdiKey">
          <v-card-text>
            <v-list density="compact">
              <v-list-item :title="t('sandbox.authReady')" :subtitle="String(auth.ready.value)" />
              <v-list-item
                :title="t('sandbox.sessionToken')"
                :subtitle="
                  t(
                    auth.accessToken.value
                      ? 'sandbox.sessionTokenPresent'
                      : 'sandbox.sessionTokenAbsent',
                  )
                "
              />
              <v-list-item
                :title="t('sandbox.authRoles')"
                :subtitle="auth.user.value?.roles?.join(', ') ?? t('sandbox.authRolesMissing')"
              />
            </v-list>
          </v-card-text>
          <v-card-actions>
            <v-btn
              v-if="!auth.authenticated.value"
              :to="{ path: '/login', query: { redirect: route.fullPath } }"
            >
              {{ t('sandbox.authLogin') }}
            </v-btn>
            <v-btn
              :loading="ui.loading.has('auth.refresh')"
              prepend-icon="$mdiRefresh"
              @click="restore"
              >{{ t('sandbox.authRestore') }}</v-btn
            >
            <v-btn :loading="callingState" prepend-icon="$mdiAccountSearch" @click="refreshUser">{{
              t('sandbox.authCallMe')
            }}</v-btn>
            <v-btn
              :disabled="!auth.accessToken.value"
              :loading="ui.loading.has('auth.logout')"
              color="error"
              prepend-icon="$mdiLogout"
              @click="logout"
              >{{ t('sandbox.authLogout') }}</v-btn
            >
          </v-card-actions>
        </v-card>
      </v-col>
      <v-col cols="12" md="6">
        <v-card :title="t('sandbox.authLifecycle')" prepend-icon="$mdiTimelineClock">
          <v-card-text>
            <pre class="result">{{ events.join('\n') || t('sandbox.authInitialResult') }}</pre>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup lang="ts">
import { useAuth } from '@/capabilities/auth'
import { useUi } from '@/capabilities/ui'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

definePage({
  meta: {
    title: 'sandbox.capability.auth.title',
    icon: '$mdiShieldAccount',
    access: ['admin'],
    navigation: true,
  },
})

const events = ref<string[]>([])
const { t } = useI18n()
const auth = useAuth()
const ui = useUi()
const callingState = ref(false)
const route = useRoute()
async function restore() {
  events.value.push('POST /auth/refresh')
  await auth.restore()
}
async function refreshUser() {
  callingState.value = true
  try {
    await auth.refreshUser()
    events.value.push('GET /auth/me -> 200')
  } catch (error) {
    events.value.push(`GET /auth/me -> ${error instanceof Error ? error.message : 'network error'}`)
  } finally {
    callingState.value = false
  }
}
async function logout() {
  await auth.logout()
  events.value.push('POST /auth/logout')
}
</script>

<style scoped>
.result {
  min-height: 8rem;
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
}
</style>
