import { computed, onBeforeUnmount, onMounted, ref, shallowRef, toValue, watch } from 'vue'
import type { MaybeRefOrGetter } from 'vue'
import type { LocalLibrarySnapshot, LocalTrack } from '../../../../shared/localMusic'
import { audioCacheScope, listOfflineTracks } from '@/utils/audioSource'
import type { OfflineTrack } from '@/utils/playbackTrack'

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase()
const trackText = (track: LocalTrack | OfflineTrack, fileName = '') =>
  normalize([track.name, track.al.name, ...track.ar.map(({ name }) => name), fileName].join('\n'))

export function useDeviceSearchResults(keyword: MaybeRefOrGetter<string>) {
  const library = shallowRef<LocalTrack[]>([])
  const cache = shallowRef<OfflineTrack[]>([])
  const localLoading = ref(false)
  const offlineLoading = ref(false)
  const localError = ref(false)
  const offlineError = ref(false)
  let localRevision = 0
  let offlineRevision = 0
  let stopLocalUpdates: (() => void) | undefined
  const terms = computed(() => normalize(toValue(keyword)).trim().split(/\s+/).filter(Boolean))
  // 只在索引变化时准备搜索文本，输入关键词不会触发 IPC 或扫描磁盘。
  const localIndex = computed(() =>
    library.value
      .filter((track) => !track.local.missing)
      .map((track) => ({
        track,
        text: trackText(track, track.local.filePath.split(/[\\/]/).pop())
      }))
  )
  const offlineIndex = computed(() =>
    cache.value.map((track) => ({ track, text: trackText(track) }))
  )
  const filter = <T>(index: { track: T; text: string }[]) => {
    const query = terms.value
    return query.length
      ? index
          .filter(({ text }) => query.every((term) => text.includes(term)))
          .map(({ track }) => track)
      : []
  }
  const localTracks = computed(() => filter(localIndex.value))
  const offlineTracks = computed(() => filter(offlineIndex.value))

  const applyLocal = (snapshot: LocalLibrarySnapshot) => {
    library.value = snapshot.tracks
    localError.value = Boolean(snapshot.error)
    localLoading.value = false
  }
  const retryLocal = async () => {
    const api = window.localMusic
    if (!api) return
    const revision = ++localRevision
    localError.value = false
    localLoading.value = true
    try {
      const snapshot = await api.list()
      if (revision === localRevision) applyLocal(snapshot)
    } catch {
      if (revision === localRevision) localError.value = true
    } finally {
      if (revision === localRevision) localLoading.value = false
    }
  }
  const retryOffline = async () => {
    if (!window.audioCache?.list) return
    const revision = ++offlineRevision
    const scope = audioCacheScope()
    const isCurrent = () => revision === offlineRevision && scope === audioCacheScope()
    offlineError.value = false
    offlineLoading.value = true
    try {
      const items = await listOfflineTracks()
      if (isCurrent()) cache.value = items
    } catch {
      if (isCurrent()) offlineError.value = true
    } finally {
      if (isCurrent()) offlineLoading.value = false
    }
  }

  if (window.audioCache?.list) {
    watch(
      audioCacheScope,
      () => {
        cache.value = []
        void retryOffline()
      },
      { immediate: true, flush: 'sync' }
    )
  }
  onMounted(() => {
    stopLocalUpdates = window.localMusic?.onChange((snapshot) => {
      ++localRevision
      applyLocal(snapshot)
    })
    void retryLocal()
  })
  onBeforeUnmount(() => {
    ++localRevision
    ++offlineRevision
    stopLocalUpdates?.()
  })

  return {
    localTracks,
    offlineTracks,
    localLoading,
    offlineLoading,
    localError,
    offlineError,
    retryLocal,
    retryOffline
  }
}
