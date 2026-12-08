<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'
import { useMusicAction } from '@/store/music'
import { audioCacheScope, offlineCoverUrl } from '@/utils/audioSource'
import { isLocalTrack, isOfflineTrack, type OfflineTrack } from '@/utils/playbackTrack'
import type { LocalTrack } from '../../../../../shared/localMusic'
import { useDeviceSearchResults } from '../useDeviceSearchResults'

type DeviceTrack = LocalTrack | OfflineTrack
type Source = 'local' | 'offline'

const props = defineProps<{ keyword: string }>()
const music = useMusicAction()
const {
  localTracks,
  offlineTracks,
  localLoading,
  offlineLoading,
  localError,
  offlineError,
  retryLocal,
  retryOffline
} = useDeviceSearchResults(() => props.keyword)

const headingId = useId()
const pageSize = 6
const pages = ref<Record<Source, number>>({ local: 1, offline: 1 })
const starting = ref(false)
const failedSource = ref<Source | null>(null)
const failedCovers = ref(new Set<string>())
let contextRevision = 0
let disposed = false

const sections = computed(() => {
  const sources = [
    {
      source: 'local',
      label: '本地音乐',
      badge: '本地',
      tracks: localTracks.value,
      loading: localLoading.value,
      error: localError.value,
      retry: retryLocal
    },
    {
      source: 'offline',
      label: '离线缓存',
      badge: '缓存',
      tracks: offlineTracks.value,
      loading: offlineLoading.value,
      error: offlineError.value,
      retry: retryOffline
    }
  ] as const

  return sources
    .filter(({ tracks, loading, error }) => tracks.length || loading || error)
    .map((section) => {
      const totalPages = Math.max(1, Math.ceil(section.tracks.length / pageSize))
      const page = Math.min(pages.value[section.source], totalPages)
      const offset = (page - 1) * pageSize
      return {
        ...section,
        totalPages,
        page,
        items: section.tracks.slice(offset, offset + pageSize)
      }
    })
})

watch(
  [() => props.keyword, audioCacheScope],
  () => {
    contextRevision++
    failedSource.value = null
    failedCovers.value.clear()
    pages.value = { local: 1, offline: 1 }
  },
  { flush: 'sync' }
)
onBeforeUnmount(() => {
  disposed = true
})

function artistNames(track: DeviceTrack) {
  return track.ar
    .map((artist) => artist.name)
    .filter(Boolean)
    .join(' / ')
}

function current(track: DeviceTrack) {
  const active = music.state.songs
  if (isLocalTrack(track)) return isLocalTrack(active) && track.id === active.id
  return (
    isOfflineTrack(active) &&
    track.id === active.id &&
    track.cacheScopeHash === active.cacheScopeHash
  )
}

function trackCover(track: DeviceTrack) {
  const src = isOfflineTrack(track) ? offlineCoverUrl(track.al.picUrl) : ''
  return failedCovers.value.has(src) ? '' : src
}

function onCoverError(event: Event) {
  const src = offlineCoverUrl((event.currentTarget as HTMLImageElement).getAttribute('src'))
  if (src) failedCovers.value.add(src)
}

async function play(track: DeviceTrack) {
  if (starting.value) return
  const revision = contextRevision
  const local = isLocalTrack(track)
  const source = local ? 'local' : 'offline'
  starting.value = true
  failedSource.value = null
  try {
    const success = local
      ? await music.playLocalTracks([...localTracks.value], track.id)
      : await music.playOfflineTracks([...offlineTracks.value], track.id)
    if (!success && !disposed && revision === contextRevision) failedSource.value = source
  } catch {
    if (!disposed && revision === contextRevision) failedSource.value = source
  } finally {
    if (!disposed) starting.value = false
  }
}
</script>

<template>
  <div v-if="sections.length" class="device-search-results">
    <section
      v-for="section in sections"
      :key="section.source"
      class="device-result-section"
      :data-source="section.source"
      :aria-labelledby="`${headingId}-${section.source}`"
      :aria-busy="section.loading"
    >
      <header class="device-heading">
        <h2 :id="`${headingId}-${section.source}`">{{ section.label }}</h2>
        <span v-if="section.tracks.length">{{ section.tracks.length.toLocaleString() }} 首</span>
      </header>
      <p v-if="section.loading && !section.items.length" class="device-feedback" role="status">
        正在读取{{ section.label }}…
      </p>
      <div v-if="section.error" class="device-feedback device-feedback-row" role="status">
        <span>暂时无法读取{{ section.label }}。</span>
        <button
          type="button"
          class="device-action"
          :disabled="section.loading"
          @click="section.retry"
        >
          重新读取{{ section.label }}
        </button>
      </div>
      <p v-if="failedSource === section.source" class="device-feedback" role="status">
        无法播放这首歌，{{
          section.source === 'local' ? '请确认原文件仍在。' : '缓存可能已被清理。'
        }}
      </p>
      <ul v-if="section.items.length" class="device-track-list">
        <li v-for="track in section.items" :key="track.id">
          <button
            type="button"
            class="device-track"
            :aria-label="`播放 ${track.name} · ${section.label}`"
            :aria-current="current(track) ? 'true' : undefined"
            :disabled="starting"
            @click="play(track)"
          >
            <span class="device-artwork" aria-hidden="true">
              <img
                v-if="trackCover(track)"
                class="device-cover"
                :src="trackCover(track)"
                alt=""
                loading="lazy"
                decoding="async"
                @error="onCoverError"
              />
              <v-icon
                v-if="!trackCover(track) || current(track)"
                :class="{ 'device-cover-playing': trackCover(track) && current(track) }"
                :icon="current(track) ? 'mdi-volume-high' : 'mdi-play'"
                size="19"
              />
            </span>
            <span class="device-track-text">
              <span class="device-track-title" :title="track.name">{{ track.name }}</span>
              <span class="device-track-caption">
                {{ artistNames(track) || '未知歌手'
                }}{{ track.al.name ? ' · ' + track.al.name : '' }}
              </span>
            </span>
            <span class="device-source-badge" aria-hidden="true">{{ section.badge }}</span>
          </button>
        </li>
      </ul>
      <div v-if="section.totalPages > 1" class="device-pager" :aria-label="`${section.label}分页`">
        <button
          type="button"
          class="device-action"
          :disabled="section.page <= 1"
          :aria-label="`${section.label}上一组`"
          @click="pages[section.source] = section.page - 1"
        >
          上一组
        </button>
        <span role="status">{{ section.page }} / {{ section.totalPages }}</span>
        <button
          type="button"
          class="device-action"
          :disabled="section.page >= section.totalPages"
          :aria-label="`${section.label}下一组`"
          @click="pages[section.source] = section.page + 1"
        >
          下一组
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped lang="less">
.device-search-results {
  display: grid;
  min-width: 0;
  gap: 20px;
  margin: 0 0 26px;
}
.device-result-section {
  min-width: 0;
}
.device-heading,
.device-feedback-row,
.device-pager {
  display: flex;
  align-items: center;
  gap: 10px;
}
.device-heading {
  margin-bottom: 8px;
  h2 {
    margin: 0;
    color: var(--app-text);
    font-size: 16px;
    font-weight: 600;
  }
  span {
    color: var(--app-muted);
    font-size: 12px;
  }
}
.device-track-list {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 250px), 1fr));
}
.device-track {
  display: flex;
  width: 100%;
  min-width: 0;
  min-height: 50px;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border: 1px solid var(--app-border);
  border-radius: var(--app-control-radius, 9px);
  color: var(--app-text);
  background: var(--app-surface);
  text-align: left;
  cursor: pointer;
}
.device-artwork {
  position: relative;
  display: grid;
  flex: 0 0 32px;
  width: 32px;
  height: 32px;
  overflow: hidden;
  place-items: center;
  border-radius: 7px;
  color: var(--app-muted);
  background: var(--app-surface-strong);
}
.device-cover {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.device-cover-playing {
  position: absolute;
  right: 1px;
  bottom: 1px;
  border-radius: 5px;
  color: #fff;
  background: #0007;
}
.device-track[aria-current='true'] {
  .device-track-title,
  .device-artwork {
    color: var(--app-accent);
  }
  .device-cover-playing {
    color: #fff;
  }
}
.device-track-text {
  display: grid;
  min-width: 0;
  flex: 1;
  gap: 2px;
}
.device-track-title,
.device-track-caption {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.device-track-title {
  font-size: 14px;
  font-weight: 550;
}
.device-track-caption,
.device-source-badge,
.device-feedback,
.device-pager {
  color: var(--app-muted);
  font-size: 12px;
}
.device-source-badge {
  padding: 2px 5px;
  border: 1px solid var(--app-border);
  border-radius: 5px;
  white-space: nowrap;
}
.device-feedback {
  margin: 0 0 8px;
}
.device-pager {
  justify-content: flex-end;
  margin-top: 8px;
}
.device-action {
  padding: 4px 8px;
  border: 1px solid var(--app-border);
  border-radius: 6px;
  color: var(--app-text);
  background: transparent;
  font: inherit;
  cursor: pointer;
}
.device-track,
.device-action {
  &:hover:not(:disabled) {
    background: var(--app-hover);
  }
  &:focus-visible {
    outline: 2px solid var(--app-accent);
    outline-offset: 2px;
  }
  &:disabled {
    opacity: 0.65;
    cursor: default;
  }
}
</style>
