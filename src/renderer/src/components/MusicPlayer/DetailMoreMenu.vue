<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useDesktopLyrics } from '@/store/desktopLyrics'
import { useFlags } from '@/store/flags'
import { getSongCommentLabel, loadSongCommentCount } from '@/utils/songComments'
import {
  cancelSleepTimer,
  scheduleSleepTimer,
  scheduleSleepTimerForTrack,
  sleepTimerPresets,
  sleepTimerRemaining,
  sleepTimerTrack
} from '@/utils/sleepTimer'

const props = defineProps<{ songId?: number | string }>()
const desktop = useDesktopLyrics()
const flags = useFlags()
const router = useRouter()
const menuId = useId()
const trigger = ref<HTMLButtonElement>()
const menu = ref<HTMLDivElement>()
const opened = ref(false)
const timerOptions = ref(false)
const timerEntry = ref<HTMLButtonElement>()
const onlineSongId = computed(() =>
  typeof props.songId === 'number' && props.songId > 0 ? props.songId : undefined
)
const canShowComments = computed(() => typeof props.songId !== 'string')
const commentLabel = computed(() => getSongCommentLabel(onlineSongId.value || 0))
const timerText = computed(() => {
  const seconds = sleepTimerRemaining.value
  return seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : ''
})
const timerStatus = computed(() => (sleepTimerTrack.value !== null ? '本首结束' : timerText.value))
const timerDescription = computed(() => {
  if (sleepTimerTrack.value !== null) return '听完本首后暂停'
  return timerText.value ? '剩余 ' + timerText.value : ''
})

function close(restoreFocus = false) {
  menu.value?.hidePopover()
  if (restoreFocus) trigger.value?.focus({ preventScroll: true })
}

function placeMenu(event: Event) {
  if ((event as ToggleEvent).newState !== 'open' || !trigger.value || !menu.value) return
  const rect = trigger.value.getBoundingClientRect()
  const width = Math.min(216, window.innerWidth - 24)
  const above = rect.top > window.innerHeight - rect.bottom
  menu.value.style.width = `${width}px`
  menu.value.style.left = `${Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))}px`
  menu.value.style.top = above ? 'auto' : `${rect.bottom + 8}px`
  menu.value.style.bottom = above ? `${window.innerHeight - rect.top + 8}px` : 'auto'
  menu.value.style.maxHeight = `${Math.max(0, (above ? rect.top : window.innerHeight - rect.bottom) - 20)}px`
}

function menuItems() {
  return [...(menu.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || [])]
}

async function onToggle(event: Event) {
  opened.value = (event as ToggleEvent).newState === 'open'
  if (!opened.value) {
    timerOptions.value = false
    return
  }
  if (onlineSongId.value) void loadSongCommentCount(onlineSongId.value)
  await nextTick()
  if (menu.value?.matches(':popover-open')) menuItems()[0]?.focus({ preventScroll: true })
}

async function showTimerOptions(show: boolean) {
  timerOptions.value = show
  await nextTick()
  if (!menu.value?.matches(':popover-open')) return
  const target = show ? menuItems()[0] : timerEntry.value
  target?.focus({ preventScroll: true })
}

function setTimer(minutes: number) {
  scheduleSleepTimer(minutes)
  close(true)
}

function stopAfterCurrentTrack() {
  if (sleepTimerTrack.value !== null && sleepTimerTrack.value === props.songId) {
    clearTimer()
    return
  }
  if (scheduleSleepTimerForTrack(props.songId)) close(true)
}

function clearTimer() {
  cancelSleepTimer()
  close(true)
}

function navigate(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close(true)
    return
  }
  if (event.key === 'Tab') {
    close(true)
    return
  }
  const items = menuItems()
  if (!items.length) return
  const index = items.indexOf(document.activeElement as HTMLButtonElement)
  let next: number
  if (event.key === 'ArrowDown') next = (index + 1) % items.length
  else if (event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = items.length - 1
  else return
  event.preventDefault()
  event.stopPropagation()
  items[next]?.focus({ preventScroll: true })
}

function openFromKeyboard(event: KeyboardEvent) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  event.preventDefault()
  menu.value?.showPopover()
}

function toggleDesktopLyrics() {
  void desktop.configure({ enabled: !desktop.state.enabled })
  close(true)
}

function openComments() {
  if (!onlineSongId.value) return
  close()
  void router.push({ path: '/comment', query: { id: onlineSongId.value } })
  flags.isOpenDetail = false
}

function onResize() {
  close()
}

function onScroll(event: Event) {
  // 歌词自动滚动不影响菜单；仅在按钮所在容器滚动时收起。
  if (event.target instanceof Node && trigger.value && event.target.contains(trigger.value)) close()
}

watch([() => flags.isOpenDetail, () => flags.isOpenDrawer, () => props.songId], () => close())
onMounted(() => {
  window.addEventListener('resize', onResize)
  document.addEventListener('scroll', onScroll, true)
})
onBeforeUnmount(() => {
  close()
  window.removeEventListener('resize', onResize)
  document.removeEventListener('scroll', onScroll, true)
})
</script>

<template>
  <div class="detail-more">
    <button
      ref="trigger"
      type="button"
      class="more-trigger"
      :class="{ 'timer-active': timerStatus }"
      :popovertarget="menuId"
      :aria-controls="menuId"
      :aria-expanded="opened"
      aria-haspopup="menu"
      aria-label="更多操作"
      :title="timerDescription ? '更多操作 · 定时停止：' + timerDescription : '更多操作'"
      @keydown="openFromKeyboard"
    >
      <v-icon icon="mdi-dots-horizontal" size="22" />
    </button>
    <div
      :id="menuId"
      ref="menu"
      popover="auto"
      class="more-menu"
      role="menu"
      aria-label="更多操作"
      @beforetoggle="placeMenu"
      @toggle="onToggle"
      @keydown="navigate"
    >
      <template v-if="timerOptions">
        <button
          type="button"
          class="more-item"
          role="menuitem"
          tabindex="-1"
          @click="showTimerOptions(false)"
        >
          <v-icon icon="mdi-chevron-left" size="18" />
          <span class="item-label">定时停止</span>
        </button>
        <p class="timer-caption">
          {{ timerDescription || '到点暂停播放，保留队列' }}
        </p>
        <button
          type="button"
          class="more-item"
          role="menuitemcheckbox"
          :aria-checked="sleepTimerTrack !== null"
          :disabled="!props.songId"
          tabindex="-1"
          @click="stopAfterCurrentTrack"
        >
          <span class="item-label">听完本首就停</span>
          <v-icon v-if="sleepTimerTrack !== null" icon="mdi-check" size="16" />
        </button>
        <button
          v-for="minutes in sleepTimerPresets"
          :key="minutes"
          type="button"
          class="more-item"
          role="menuitem"
          tabindex="-1"
          @click="setTimer(minutes)"
        >
          {{ minutes }} 分钟
        </button>
        <button
          v-if="timerStatus"
          type="button"
          class="more-item"
          role="menuitem"
          tabindex="-1"
          @click="clearTimer"
        >
          取消定时
        </button>
      </template>
      <template v-else>
        <button
          v-if="desktop.available"
          type="button"
          class="more-item"
          role="menuitemcheckbox"
          :aria-checked="desktop.state.enabled"
          tabindex="-1"
          @click="toggleDesktopLyrics"
        >
          <span class="lyrics-icon" aria-hidden="true">词</span>
          <span class="item-label">桌面歌词</span>
          <v-icon v-if="desktop.state.enabled" icon="mdi-check" size="16" />
        </button>
        <button
          v-if="canShowComments"
          type="button"
          class="more-item"
          role="menuitem"
          :disabled="!onlineSongId"
          tabindex="-1"
          @click="openComments"
        >
          <v-icon icon="mdi-comment-text-outline" size="18" />
          <span class="item-label">{{ commentLabel }}</span>
          <v-icon icon="mdi-chevron-right" size="16" class="item-chevron" />
        </button>
        <button
          ref="timerEntry"
          type="button"
          class="more-item"
          role="menuitem"
          tabindex="-1"
          @click="showTimerOptions(true)"
        >
          <v-icon icon="mdi-timer-outline" size="18" />
          <span class="item-label">定时停止</span>
          <span v-if="timerStatus" class="timer-remaining">{{ timerStatus }}</span>
          <v-icon v-else icon="mdi-chevron-right" size="16" class="item-chevron" />
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.detail-more {
  display: inline-flex;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
}
.more-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  color: rgba(255, 255, 255, 0.6);
  background: transparent;
  cursor: pointer;
  transition:
    background-color 150ms ease,
    color 150ms ease;
}
.more-trigger.timer-active::after {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #fff;
  content: '';
}
.more-trigger:hover,
.more-trigger[aria-expanded='true'] {
  color: #fff;
  background: rgba(255, 255, 255, 0.08);
}
.more-trigger:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.8);
  outline-offset: 3px;
}
.more-menu {
  position: fixed;
  margin: 0;
  padding: 6px;
  overflow-y: auto;
  overscroll-behavior: contain;
  border: 1px solid #ffffff33;
  border-radius: 12px;
  color: #fffffff2;
  background: linear-gradient(145deg, #ffffff24, #ffffff08 65%), #18181c38;
  -webkit-backdrop-filter: blur(24px) saturate(160%);
  backdrop-filter: blur(24px) saturate(160%);
  box-shadow:
    inset 0 1px 0 #ffffff38,
    inset 0 -1px 0 #ffffff0a,
    0 12px 36px #00000026;
  font-family: inherit;
  -webkit-app-region: no-drag;
}
.more-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 38px;
  padding: 8px 10px;
  border: 0;
  border-radius: 7px;
  color: inherit;
  background: transparent;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
}
.more-item + .more-item {
  margin-top: 4px;
}
.more-item:hover:not(:disabled),
.more-item:focus-visible {
  outline: none;
  background: #ffffff1a;
}
.more-item:disabled {
  opacity: 0.35;
  cursor: default;
}
.item-label {
  flex: 1;
  white-space: nowrap;
}
.lyrics-icon {
  display: inline-flex;
  justify-content: center;
  width: 18px;
  font-size: 15px;
}
.item-chevron {
  color: #ffffffad;
}
.timer-caption {
  margin: 4px 10px 6px;
  color: #ffffffb8;
  font-size: 12px;
}
.timer-remaining {
  color: #ffffffb8;
  font-variant-numeric: tabular-nums;
}
@media (prefers-reduced-motion: reduce) {
  .more-trigger {
    transition: none;
  }
}
</style>
