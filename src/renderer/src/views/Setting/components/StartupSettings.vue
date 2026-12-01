<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { StartupStatus } from '../../../../../shared/startup'
import SettingItem from './SettingItem.vue'

const props = withDefaults(defineProps<{ active?: boolean }>(), { active: true })
const api = window.startup
const status = ref<StartupStatus | null>(null)
const busy = ref(false)
const error = ref('')
const description = computed(() => {
  if (!api || status.value?.available === false) return '仅 Windows 安装版支持此功能。'
  if (status.value?.available && status.value.disabledBySystem)
    return 'Windows 启动应用中已禁用 Tinglan，可以在此重新开启。'
  return '登录 Windows 后自动打开 Tinglan。此开关不影响本地 API 服务。'
})

async function refresh() {
  if (!props.active || !api || busy.value) return
  busy.value = true
  error.value = ''
  try {
    status.value = await api.getStatus()
  } catch {
    status.value = null
    error.value = '无法读取 Windows 启动项，请重新打开设置后重试。'
  } finally {
    busy.value = false
  }
}

async function updateEnabled(enabled: boolean | null) {
  if (!api || !status.value?.available || busy.value || typeof enabled !== 'boolean') return
  busy.value = true
  error.value = ''
  try {
    status.value = await api.setEnabled(enabled)
  } catch {
    error.value = '未能更新开机启动项，请在 Windows 的「启动应用」中检查。'
    try {
      status.value = await api.getStatus()
    } catch {
      status.value = null
    }
  } finally {
    busy.value = false
  }
}

watch(() => props.active, refresh, { immediate: true })
onMounted(() => window.addEventListener('focus', refresh))
onUnmounted(() => window.removeEventListener('focus', refresh))
</script>

<template>
  <section class="settings-section" aria-labelledby="startup-title">
    <h2 id="startup-title" class="section-title">启动</h2>
    <div class="setting-item setting-item-compact">
      <SettingItem label="开机自动启动" :description="description" />
      <v-switch
        :model-value="status?.enabled ?? false"
        :loading="busy"
        :disabled="busy || !status?.available"
        aria-label="开机自动启动"
        hide-details
        density="compact"
        @update:model-value="updateEnabled"
      />
    </div>
    <p v-if="error" class="startup-error" role="status">{{ error }}</p>
  </section>
</template>

<style lang="less" scoped>
@import '../index.less';

.startup-error {
  margin: 8px 0 0;
  color: var(--app-danger-text);
  font-size: 12px;
}
</style>
