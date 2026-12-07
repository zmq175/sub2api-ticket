<script setup lang="ts">
import {
  AGENT_VISIBILITIES,
  type AgentVisibility,
  type WorkspaceSettings,
} from '@sub2api-ticket/shared'
import { ref } from 'vue'
import FormStatus from '../components/FormStatus.vue'
import { useSettingsForm } from '../settings-form'

const visibility = ref<AgentVisibility>('all')
const OPTIONS: { value: AgentVisibility; id: string; label: string; hint: string }[] =
  AGENT_VISIBILITIES.map((v) =>
    v === 'all'
      ? { value: v, id: 'vis-all', label: 'visibility.all', hint: 'visibility.allHint' }
      : {
          value: v,
          id: 'vis-limited',
          label: 'visibility.limited',
          hint: 'visibility.limitedHint',
        },
  )

const { error, loadFailed, loaded, saved, busy, load, save, edited } = useSettingsForm<
  WorkspaceSettings,
  WorkspaceSettings
>({
  url: '/api/admin/settings/workspace',
  fill: (d) => {
    visibility.value = d.agentVisibility
  },
  body: () => ({ agentVisibility: visibility.value }),
})
</script>

<template>
  <section class="mx-auto max-w-2xl space-y-4">
    <h1 class="text-xl font-semibold">{{ $t('visibility.title') }}</h1>
    <FormStatus :error="error" :load-failed="loadFailed" :saved="saved" @retry="load" />
    <form
      id="workspace-form"
      class="card space-y-4 p-4"
      @submit.prevent="save"
      @input="edited"
      @change="edited"
    >
      <fieldset class="space-y-3">
        <legend class="sr-only">{{ $t('visibility.title') }}</legend>
        <label v-for="o in OPTIONS" :key="o.value" class="flex items-start gap-2 text-sm">
          <input
            :id="o.id"
            v-model="visibility"
            type="radio"
            name="visibility"
            :value="o.value"
            class="mt-1"
          />
          <span>
            <span class="font-medium">{{ $t(o.label) }}</span>
            <span class="block text-xs text-gray-500">{{ $t(o.hint) }}</span>
          </span>
        </label>
      </fieldset>
      <button class="btn-primary" data-test="save-workspace" :disabled="busy || !loaded">
        {{ $t('common.save') }}
      </button>
    </form>
  </section>
</template>
