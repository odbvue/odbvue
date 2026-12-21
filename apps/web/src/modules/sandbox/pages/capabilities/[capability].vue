<template>
  <v-container>
    <v-btn to="/sandbox" prepend-icon="$mdiArrowLeft" variant="text">{{
      t('sandbox.overview')
    }}</v-btn>
    <CapabilityDetails v-if="capability" :capability="capability" class="mt-3" />
    <v-alert
      v-else
      type="warning"
      class="mt-3"
      :title="t('sandbox.unknownCapability')"
      :text="t('sandbox.unknownCapabilityDescription')"
    />
  </v-container>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { odbVueCapabilities } from '@/modules/sandbox/catalog'
import CapabilityDetails from '../../components/CapabilityDetails.vue'

definePage({
  meta: {
    access: ['admin'],
    navigation: true,
  },
})

const { t } = useI18n()
const route = useRoute()
const capability = computed(() =>
  odbVueCapabilities.find((item) => item.name === route.params.capability),
)
</script>
