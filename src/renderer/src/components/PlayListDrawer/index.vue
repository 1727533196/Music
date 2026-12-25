<script setup lang="ts">
import SongList from '@/components/SongList/index.vue'
import { computed, nextTick, ref, useId, watch } from 'vue'
import { columns } from '@/components/PlayListDrawer/config'
import { useMusicAction } from '@/store/music'
import { useFlags } from '@/store/flags'
import LocalQueue from './LocalQueue.vue'
import { isLocalTrack, type TrackId } from '@/utils/playbackTrack'
import type { GetMusicDetailData } from '@/api/musicList'

interface Props {
  modelValue: boolean
}
const props = defineProps<Props>()
const emit = defineEmits(['update:modelValue'])
const music = useMusicAction()
const flags = useFlags()
const hasLocalTracks = computed(() => music.state.runtimeList?.tracks.some(isLocalTrack))
const onlineTracks = computed(() =>
  queueTracks.value.filter((track): track is GetMusicDetailData => !isLocalTrack(track))
)
const onlineIds = computed(() =>
  music.state.runtimeIds.filter((id): id is number => typeof id === 'number')
)
const localQueue = ref<InstanceType<typeof LocalQueue>>()
const queueTracks = computed(() => {
  const tracks = music.state.runtimeList?.tracks
  return Array.isArray(tracks) ? tracks : []
})
const drawer = ref<HTMLElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const clearButton = ref<HTMLButtonElement | null>(null)
const undoClearButton = ref<HTMLButtonElement | null>(null)
const queueClearMessage = computed(() =>
  music.state.songs.id && music.state.musicUrl && window.$audio?.isPlay
    ? '待播已清空，当前歌曲播完后停止。'
    : '待播已清空。'
)
const playNextHeading = useId()
let opener: HTMLElement | null = null
const close = () => emit('update:modelValue', false)
const clearQueue = async () => {
  const hadFocus = document.activeElement === clearButton.value
  if (!music.clearWaitingQueue()) return
  await nextTick()
  if (hadFocus && props.modelValue) undoClearButton.value?.focus({ preventScroll: true })
}
watch(
  () => music.canUndoQueueClear,
  async (available) => {
    if (available || !undoClearButton.value || document.activeElement !== undoClearButton.value)
      return
    await nextTick()
    if (!props.modelValue) return
    const target = music.canClearQueue ? clearButton.value : closeButton.value
    target?.focus({ preventScroll: true })
  }
)
const cancelPlayNext = async (id: TrackId, index: number) => {
  music.removePlayNext(id)
  await nextTick()
  const buttons = drawer.value?.querySelectorAll<HTMLButtonElement>('.play-next-remove')
  const next = buttons?.item(index) ?? buttons?.item(index - 1) ?? closeButton.value
  next?.focus({ preventScroll: true })
}
const regularQueueRows = () =>
  Array.from(drawer.value?.querySelectorAll<HTMLElement>('.song-sort-row') ?? [])
const removeRegularTrack = async (id: TrackId) => {
  const index = regularQueueRows().findIndex((row) => row.dataset.songId === String(id))
  if (!music.removeFromQueue(id)) return
  await nextTick()
  if (!props.modelValue) return
  const rows = regularQueueRows().filter((row) => row.dataset.songId !== String(id))
  const row = rows[index] ?? rows[index - 1]
  const control =
    row?.querySelector<HTMLButtonElement>('.song-more, .queue-track-remove:not(:disabled)') ??
    row?.querySelector<HTMLButtonElement>('button.list:not(:disabled)') ??
    closeButton.value
  control?.focus({ preventScroll: true })
}
const locatePlayingSong = () => {
  if (hasLocalTracks.value) {
    localQueue.value?.locate()
    return
  }
  const container = drawer.value?.querySelector<HTMLElement>('.song-list-container')
  const row = container?.querySelector<HTMLElement>('.song-sort-row:has(.list.is-playing)')
  if (!container || !row) return
  const containerRect = container.getBoundingClientRect()
  const rowRect = row.getBoundingClientRect()
  container.scrollTo({
    top:
      container.scrollTop +
      rowRect.top -
      containerRect.top -
      (container.clientHeight - rowRect.height) / 2,
    behavior: 'instant'
  })
}
watch(
  () => props.modelValue,
  async (open) => {
    if (open) {
      opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
      await nextTick()
      if (!props.modelValue) return
      locatePlayingSong()
      closeButton.value?.focus({ preventScroll: true })
    } else if (drawer.value?.contains(document.activeElement)) {
      opener?.focus({ preventScroll: true })
    }
  },
  { immediate: true }
)
const handleKey = (event: KeyboardEvent) => {
  if (
    event.key === 'Escape' &&
    !event.defaultPrevented &&
    !(event.target as HTMLElement).closest('[role="dialog"]')
  ) {
    event.preventDefault()
    event.stopPropagation()
    close()
  }
}
</script>

<template>
  <aside
    ref="drawer"
    class="queue-drawer"
    :class="{ 'is-open': modelValue, 'over-detail': flags.isOpenDetail }"
    :inert="!modelValue"
    :aria-hidden="!modelValue"
    aria-label="播放队列"
    @click.stop
    @keydown="handleKey"
  >
    <header class="queue-heading">
      <div>
        <h2>播放队列</h2>
        <span>{{ music.state.runtimeIds.length }} 首歌曲</span>
      </div>
      <div class="queue-heading-actions">
        <button
          ref="clearButton"
          type="button"
          class="queue-clear-button"
          :disabled="!music.canClearQueue"
          @click="clearQueue"
        >
          清空待播
        </button>
        <button
          ref="closeButton"
          type="button"
          class="close-queue"
          aria-label="关闭播放队列"
          @click="close"
        >
          <v-icon icon="mdi-close" size="20" />
        </button>
      </div>
    </header>
    <div v-if="modelValue && music.canUndoQueueClear" class="queue-clear-notice">
      <span role="status">{{ queueClearMessage }}</span>
      <button
        ref="undoClearButton"
        type="button"
        class="queue-undo-button"
        aria-label="撤销清空待播"
        @click="music.undoQueueClear()"
      >
        撤销
      </button>
    </div>
    <section
      v-if="modelValue && music.playNextTracks.length"
      class="play-next-queue"
      :aria-labelledby="playNextHeading"
    >
      <h3 :id="playNextHeading">手动点播</h3>
      <ol class="play-next-tracks">
        <li v-for="(track, index) in music.playNextTracks" :key="track.id">
          <span class="play-next-index" aria-hidden="true">{{ index + 1 }}</span>
          <span class="play-next-name" :title="track.name">{{ track.name }}</span>
          <button
            type="button"
            class="play-next-remove"
            :aria-label="`取消点播 ${track.name}`"
            title="取消点播"
            @click="cancelPlayNext(track.id, index)"
          >
            <v-icon icon="mdi-close" size="17" aria-hidden="true" />
          </button>
        </li>
      </ol>
    </section>
    <LocalQueue
      v-if="modelValue && hasLocalTracks"
      ref="localQueue"
      @remove-from-queue="removeRegularTrack"
    />
    <SongList
      v-else-if="modelValue && music.state.runtimeIds.length"
      @play="music.getMusicUrlHandler"
      @remove-from-queue="removeRegularTrack"
      playback-queue
      :columns="columns"
      :loading="false"
      :songs="music.state.songs"
      :ids="onlineIds"
      :list="onlineTracks"
      :list-info="music.state.runtimeList"
      :is-search="music.state.runtimeIds.length > 10"
      :is-paging="false"
      :lazy="true"
      :is-need-title="false"
      :scroll="true"
    />
    <div v-else-if="modelValue && !music.playNextTracks.length" class="queue-empty">
      <v-icon icon="mdi-playlist-music-outline" size="36" />
      <h3>队列还是空的</h3>
      <p>播放一首歌曲，从这里接着听。</p>
    </div>
  </aside>
</template>

<style scoped lang="less">
.queue-drawer {
  --queue-glass-tint: color-mix(in srgb, var(--app-panel) 72%, transparent);
  position: fixed;
  z-index: 2001;
  top: calc(var(--app-header-height, 76px) + 12px);
  right: 16px;
  bottom: calc(var(--app-player-height, 75px) + 14px);
  display: flex;
  flex-direction: column;
  width: ~'min(390px, calc(100vw - 32px))';
  overflow: hidden;
  border: 1px solid var(--app-border);
  border-radius: 14px;
  background: linear-gradient(145deg, #ffffff14, #ffffff00 60%), var(--queue-glass-tint);
  -webkit-backdrop-filter: blur(28px) saturate(160%);
  backdrop-filter: blur(28px) saturate(160%);
  color: var(--app-text);
  box-shadow:
    inset 0 1px 0 #ffffff24,
    var(--app-shadow);
  opacity: 0;
  transform: translateX(calc(100% + 24px));
  pointer-events: none;
  transition:
    transform 240ms cubic-bezier(0.2, 0.75, 0.2, 1),
    opacity 180ms ease;
  &.is-open {
    opacity: 1;
    transform: translateX(0);
    pointer-events: auto;
  }
  &.over-detail {
    --app-text: #fffffff2;
    --app-secondary: #ffffffd1;
    --app-muted: #ffffffad;
    --app-border: #ffffff33;
    --app-surface: #ffffff0d;
    --app-hover: #ffffff1a;
    --app-accent: #fff;
    --app-accent-border: #ffffff66;
    --app-accent-soft: #ffffff14;
    --app-playing: #fff;
    --app-warning-text: #ffe0b3;
    --app-warning-border: #ffe0b34d;
    --app-scrollbar: #ffffff38;
    --queue-glass-tint: #18181c38;
    color-scheme: dark;
    background: linear-gradient(145deg, #ffffff24, #ffffff08 65%), var(--queue-glass-tint);
    box-shadow:
      inset 0 1px 0 #ffffff38,
      inset 0 -1px 0 #ffffff0a,
      0 12px 36px #00000026;
    :deep(.list.is-playing) {
      background: #ffffff14;
    }
  }
}
.queue-heading {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 76px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--app-border);
  h2 {
    margin: 0 0 4px;
    color: var(--app-text);
    font-size: 17px;
    font-weight: 600;
    line-height: 1.4;
  }
  span {
    color: var(--app-muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
}
.queue-heading-actions,
.queue-clear-notice {
  display: flex;
  align-items: center;
  gap: 8px;
}
.queue-heading-actions {
  flex-shrink: 0;
}
.queue-clear-notice {
  flex-shrink: 0;
  justify-content: space-between;
  padding: 8px 16px 8px 20px;
  border-bottom: 1px solid var(--app-border);
  background: var(--app-surface);
  color: var(--app-secondary);
  font-size: 12px;
}
.queue-clear-button,
.queue-undo-button {
  flex-shrink: 0;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--app-text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  &:disabled {
    opacity: 0.45;
    cursor: default;
  }
  &:not(:disabled):hover {
    background: var(--app-hover);
  }
  &:focus-visible {
    outline: 2px solid var(--app-accent);
    outline-offset: 2px;
  }
}
.queue-undo-button {
  color: var(--app-accent);
}
.close-queue,
.play-next-remove {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 8px;
  color: var(--app-muted);
  background: transparent;
  cursor: pointer;
  &:hover {
    color: var(--app-text);
    background: var(--app-surface);
  }
  &:focus-visible {
    outline: 2px solid var(--app-accent);
    outline-offset: 3px;
  }
}
.play-next-queue {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 6px;
  padding: 12px 16px 10px;
  border-bottom: 1px solid var(--app-border);
  h3 {
    margin: 0 0 0 4px;
    color: var(--app-muted);
    font-size: 12px;
    font-weight: 600;
  }
}
.play-next-tracks {
  max-height: min(24vh, 156px);
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  list-style: none;
  li {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 38px;
    padding: 2px 4px;
  }
}
.play-next-index {
  flex: 0 0 20px;
  color: var(--app-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.play-next-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
:deep(.song-list-container) {
  min-height: 0;
  padding: 10px 8px 12px;
  overscroll-behavior: contain;
  .search-container {
    margin: 2px 8px 8px;
  }
  .v-field {
    color: var(--app-text);
  }
  .v-field__input::placeholder {
    color: var(--app-muted);
    opacity: 0.8;
  }
  .list {
    min-height: 60px;
    padding: 8px 10px;
    gap: 12px;
  }
  .song-artwork {
    flex-basis: 40px;
    width: 40px;
    height: 40px;
  }
  .title-box {
    gap: 10px;
  }
  .song-title {
    font-size: 13px;
  }
  .name-container {
    font-size: 11px;
  }
  .time {
    font-size: 11px;
  }
  .search-count {
    display: none;
  }
}
.queue-empty {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  color: var(--app-muted);
  text-align: center;
  h3 {
    color: var(--app-text);
    font-size: 16px;
    font-weight: 550;
  }
  p {
    font-size: 12px;
    line-height: 1.6;
  }
}
@media (max-width: 650px) {
  .queue-drawer {
    right: 12px;
    width: calc(100vw - 24px);
  }
}
@media (prefers-reduced-motion: reduce) {
  .queue-drawer {
    transition: none;
  }
}
</style>
