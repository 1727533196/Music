<script setup lang="ts">
import { onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type { RemoteApproval } from '../../../shared/phoneRemote'

const api = window.phoneRemote
const dialog = ref<HTMLDialogElement>()
const rejectButton = ref<HTMLButtonElement>()
const request = shallowRef<RemoteApproval | null>(null)
const busy = ref(false)
let dispose: (() => void) | undefined
let live = true

watch(
  request,
  (value) => {
    const element = dialog.value
    if (!element?.isConnected) return
    busy.value = false
    if (value && !element.open) {
      element.showModal()
      rejectButton.value?.focus()
    } else if (!value && element.open) {
      element.close()
    }
  },
  { flush: 'post' }
)

async function answer(allow: boolean) {
  const current = request.value
  if (!api || !current || busy.value) return
  busy.value = true
  try {
    await api.answerApproval(current.id, allow)
  } catch {
    // The main process times out and denies a request if IPC has gone away.
  } finally {
    if (request.value === current) request.value = null
  }
}

onMounted(() => {
  if (!api) return
  let changed = false
  dispose = api.onApproval((value) => {
    changed = true
    request.value = value
  })
  void api
    .getApproval()
    .then((value) => {
      if (live && !changed) request.value = value
    })
    .catch(() => {})
})
onUnmounted(() => {
  live = false
  dispose?.()
  if (request.value) void api?.answerApproval(request.value.id, false).catch(() => {})
})
</script>

<template>
  <dialog
    v-if="api"
    ref="dialog"
    class="phone-approval"
    aria-labelledby="remote-approval-title"
    aria-describedby="remote-approval-description"
    @cancel.prevent="answer(false)"
  >
    <header class="phone-approval-header">
      <span class="phone-approval-icon" aria-hidden="true"
        ><v-icon icon="mdi-cellphone" size="24"
      /></span>
      <div>
        <span class="phone-approval-kicker">手机遥控</span>
        <h2 id="remote-approval-title">允许这部手机控制 Tinglan？</h2>
      </div>
    </header>
    <p id="remote-approval-description">
      允许后，这部手机可以控制播放、切歌和进度。请只在你刚刚扫码或输入配对码时选择允许。
    </p>
    <footer class="phone-approval-actions">
      <button ref="rejectButton" type="button" :disabled="busy" @click="answer(false)">拒绝</button>
      <button type="button" data-approve :disabled="busy" @click="answer(true)">允许配对</button>
    </footer>
  </dialog>
</template>

<style scoped lang="less">
.phone-approval {
  inset: 0;
  width: min(430px, calc(100% - 36px));
  max-width: none;
  padding: 22px;
  border: 1px solid var(--app-border);
  border-radius: 18px;
  margin: auto;
  box-shadow: 0 20px 64px rgba(0, 0, 0, 0.26);
  background: var(--app-panel);
  color: var(--app-text);

  &::backdrop {
    background: rgba(8, 9, 12, 0.58);
  }
}

.phone-approval-header {
  display: flex;
  align-items: center;
  gap: 12px;

  h2 {
    margin: 2px 0 0;
    font-size: 19px;
    font-weight: 650;
    line-height: 1.4;
  }
}

.phone-approval-icon {
  display: grid;
  flex: 0 0 44px;
  height: 44px;
  place-items: center;
  border-radius: 12px;
  background: var(--app-accent-soft);
  color: var(--app-accent);
}

.phone-approval-kicker {
  color: var(--app-muted);
  font-size: 12px;
}

.phone-approval p {
  margin: 15px 0 20px;
  color: var(--app-secondary);
  font-size: 13px;
  line-height: 1.65;
}

.phone-approval-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;

  button {
    min-width: 70px;
    min-height: 36px;
    padding: 6px 13px;
    border: 1px solid var(--app-border);
    border-radius: 9px;
    background: var(--app-surface);
    color: var(--app-text);
    font-size: 13px;
    cursor: pointer;

    &:hover:not(:disabled) {
      background: var(--app-surface-strong);
    }
    &:focus-visible {
      outline: 2px solid var(--app-accent);
      outline-offset: 2px;
    }
    &:disabled {
      opacity: 0.55;
      cursor: default;
    }
    &[data-approve] {
      border-color: transparent;
      background: var(--app-accent);
      color: var(--app-on-accent);
      &:hover:not(:disabled) {
        background: var(--app-accent-hover);
      }
    }
  }
}
</style>
