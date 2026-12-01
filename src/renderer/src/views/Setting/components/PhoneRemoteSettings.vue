<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { toDataURL } from 'qrcode'
import AppSelect from '@/components/AppSelect/index.vue'
import type { SelectValue } from '@/components/AppSelect/types'
import type {
  RemoteNetwork,
  RemoteServiceStatus,
  RemoteStartIssue
} from '../../../../../shared/phoneRemote'
import SettingItem from './SettingItem.vue'

const props = defineProps<{ active: boolean }>()
const api = window.phoneRemote
const state = ref<RemoteServiceStatus>()
const networks = ref<RemoteNetwork[]>([])
const address = ref('')
const busy = ref(false)
const notice = ref('')
const startMessages: Record<RemoteStartIssue, string> = {
  'port-in-use':
    '手机遥控端口已被占用。请关闭另一份 Tinglan 的手机遥控，或退出占用端口的程序后重试。',
  'network-unavailable': '所选的局域网地址已不可用。请确认电脑已连接家庭网络，再重新选择。',
  'port-permission': '系统未允许监听手机遥控端口。请检查本机的端口限制后重试。',
  'assets-unavailable': import.meta.env.DEV
    ? '缺少手机遥控页面资源。请在项目目录执行 pnpm build 后重试。'
    : '安装包内的手机遥控页面资源不完整，请重新安装 Tinglan。',
  'settings-unwritable': '无法保存手机遥控设置。请检查 Tinglan 数据目录的写入权限。',
  'start-failed': '手机遥控启动失败，请重试。'
}
const startErrorText = computed(() => {
  const issue = state.value?.startError
  return issue ? startMessages[issue] : ''
})
const qr = ref('')
const now = ref(Date.now())
const remaining = computed(() =>
  Math.max(0, Math.ceil(((state.value?.inviteExpiresAt ?? 0) - now.value) / 1000))
)
const options = computed(() =>
  networks.value.map((entry) => ({
    label: entry.name,
    value: entry.address,
    description: entry.address
  }))
)
const select = (value: SelectValue) => {
  if (typeof value === 'string') address.value = value
}

async function refreshNetworks() {
  if (!api) return
  try {
    const next = await api.networks()
    networks.value = next
    if (!next.some((entry) => entry.address === address.value))
      address.value = next.length === 1 ? next[0].address : ''
  } catch {
    notice.value = '无法读取网络地址。'
  }
}

async function operate(action: 'start' | 'stop' | 'regenerate' | 'disconnect') {
  if (!api || busy.value) return
  notice.value = ''
  busy.value = true
  try {
    state.value = action === 'start' ? await api.start(address.value) : await api[action]()
    now.value = Date.now()
    if (action === 'start' && state.value.startError === 'network-unavailable')
      await refreshNetworks()
    if (action === 'disconnect') notice.value = '已撤销所有手机会话。'
  } catch {
    notice.value = action === 'start' ? '手机遥控未能启动，请稍后再试。' : '操作失败，请稍后重试。'
    if (action === 'start') await refreshNetworks()
  } finally {
    busy.value = false
  }
}

async function copyRemoteLink(pairing: boolean) {
  const url = pairing ? state.value?.inviteUrl : state.value?.url
  if (!url || (pairing && !remaining.value)) return
  try {
    await navigator.clipboard.writeText(url)
    notice.value = pairing ? '已复制一次性配对链接。' : '已复制遥控地址。请用手机浏览器收藏。'
  } catch {
    notice.value = pairing ? '无法复制链接，请用手机扫描二维码。' : '无法复制，请手动输入遥控地址。'
  }
}

watch(
  () => state.value?.inviteUrl,
  async (value, _previous, onCleanup) => {
    let stale = false
    onCleanup(() => {
      stale = true
    })
    qr.value = ''
    if (!value) return
    try {
      const url = await toDataURL(value, { width: 232, margin: 3, errorCorrectionLevel: 'M' })
      if (!stale) qr.value = url
    } catch {
      if (!stale) notice.value = '二维码生成失败，可复制配对链接。'
    }
  }
)
watch(
  () => props.active,
  (active, _previous, onCleanup) => {
    if (!active) return
    void refreshNetworks()
    now.value = Date.now()
    const timer = window.setInterval(() => {
      now.value = Date.now()
    }, 1000)
    onCleanup(() => window.clearInterval(timer))
  },
  { immediate: true }
)
let detach: (() => void) | undefined
onMounted(() => {
  if (!api) return
  let changed = false
  detach = api.onStatus((value) => {
    changed = true
    state.value = value
  })
  void api
    .status()
    .then((value) => {
      if (!changed) state.value = value
    })
    .catch(() => {
      notice.value = '暂时无法读取遥控状态。'
    })
})
onUnmounted(() => detach?.())
</script>

<template>
  <section class="settings-section" aria-labelledby="phone-remote-heading">
    <h2 id="phone-remote-heading" class="section-title">手机遥控</h2>
    <div class="setting-item remote-setting">
      <SettingItem
        label="允许手机遥控 Tinglan"
        description="手机配对后可控制这台电脑的播放。仅在你信任的家庭局域网开启，不会传输音频。"
      />
      <div class="remote-actions">
        <template v-if="state && !state.enabled">
          <AppSelect
            v-if="options.length"
            class="remote-network"
            :model-value="address"
            :options="options"
            aria-label="遥控网络"
            placeholder="选择家庭网络"
            size="small"
            :disabled="busy"
            @update:model-value="select"
          />
          <button
            v-else
            type="button"
            class="settings-apply-button"
            :disabled="busy"
            @click="refreshNetworks"
          >
            刷新网络
          </button>
        </template>
        <button
          type="button"
          class="settings-apply-button"
          :disabled="!state || busy || (!state.enabled && !address)"
          @click="operate(state?.enabled ? 'stop' : 'start')"
        >
          {{ state?.enabled ? '关闭遥控' : '开启遥控' }}
        </button>
        <button
          v-if="!state?.running && state?.remembered"
          type="button"
          class="settings-apply-button"
          :disabled="busy"
          @click="operate('disconnect')"
        >
          撤销配对
        </button>
      </div>
    </div>
    <p v-if="startErrorText && !state?.running" class="remote-muted" role="status">
      {{ startErrorText }}
    </p>
    <p v-else-if="state?.enabled && !state.running" class="remote-muted">
      正在等待原家庭网络。若电脑的局域网地址已更换，请关闭遥控后重新选择网络。
    </p>
    <p v-else-if="state && !state.enabled && !options.length" class="remote-muted">
      未找到可用的局域网地址，请先让电脑连接家庭网络。
    </p>
    <div v-if="state?.running" class="remote-card">
      <img v-if="qr && remaining" :src="qr" class="remote-qr" alt="手机遥控配对二维码" />
      <div class="remote-details">
        <strong>用手机扫码，或在遥控页面输入一次性配对码</strong>
        <p class="remote-muted">手机和电脑需在同一家庭网络。本连接未加密，请勿用于公共 Wi-Fi。</p>
        <p class="remote-muted">
          遥控地址：<code>{{ state.url }}</code>
        </p>
        <div v-if="remaining && state.inviteCode" class="remote-invite-code">
          <span>一次性配对码</span>
          <code>{{ state.inviteCode }}</code>
        </div>
        <p v-else-if="remaining" class="remote-muted">配对码尝试次数已用完，可扫码或重新生成。</p>
        <p class="remote-muted">iPhone 主屏幕网页 App 请打开后输入配对码，无需回 Safari 扫码。</p>
        <p class="remote-muted">
          {{ state.remembered }} 台已配对 · {{ state.connected }} 台在线 ·
          {{ remaining ? `配对信息剩余 ${remaining} 秒` : '请重新生成配对信息' }}
        </p>
        <div class="remote-actions">
          <button
            type="button"
            class="settings-apply-button"
            :disabled="busy"
            @click="operate('regenerate')"
          >
            重新生成配对信息
          </button>
          <button
            type="button"
            class="settings-apply-button"
            :disabled="!remaining"
            @click="copyRemoteLink(true)"
          >
            复制配对链接
          </button>
          <button type="button" class="settings-apply-button" @click="copyRemoteLink(false)">
            复制遥控地址
          </button>
          <button
            type="button"
            class="settings-apply-button"
            :disabled="busy"
            @click="operate('disconnect')"
          >
            撤销配对
          </button>
        </div>
      </div>
    </div>
    <p v-if="notice" class="remote-muted" role="status">{{ notice }}</p>
  </section>
</template>

<style scoped lang="less">
@import '../index.less';

.remote-setting,
.remote-actions {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}

.remote-network {
  min-width: 160px;
}

.remote-card {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 18px;
  margin-top: 12px;
  padding: 16px;
  border: 1px solid var(--app-border);
  border-radius: 14px;
  background: var(--app-surface);
}

.remote-details {
  min-width: 0;
}

.remote-qr {
  width: 150px;
  height: 150px;
  border-radius: 9px;
}

.remote-invite-code {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  color: var(--app-muted);
  font-size: 12px;
}
.remote-invite-code code {
  padding: 3px 8px;
  border: 1px solid var(--app-border);
  border-radius: 6px;
  background: var(--app-surface-strong);
  color: var(--app-text);
  font-size: 17px;
  letter-spacing: 0.18em;
}

.remote-muted {
  margin: 8px 0;
  color: var(--app-muted);
  font-size: 12px;
}
</style>
