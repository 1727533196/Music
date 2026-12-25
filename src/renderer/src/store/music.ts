import { defineStore } from 'pinia'
import {
  CurrentItem,
  type GetMusicDetailData,
  getCloudlyric,
  getDynamicCover,
  getIntelliganceList,
  getLyric,
  updateScrobble
} from '@/api/musicList'
import { computed, watch, ref, reactive, shallowRef, onScopeDispose } from 'vue'
import { parseLrc, parseYrc } from '@lrc-player/parse'
import { randomNum } from '@/utils'
import { useUserInfo } from '@/store/index'
import {
  resolveAudioSource,
  resolveOfflineAudioSource,
  audioCacheKey,
  audioCacheScope,
  audioCacheScopeHash,
  audioTrackMetadata,
  offlineCoverUrl
} from '@/utils/audioSource'
import { sleepTimerTrack } from '@/utils/sleepTimer'
import { useSettings } from '@/store/settings'
import type { AudioQuality } from '../../../shared/audioCache'
import { message } from '@/utils/message'
import {
  isLocalTrack,
  isOfflineTrack,
  type OfflineTrack,
  type PlaybackQueue,
  type PlaybackTrack,
  type TrackId
} from '@/utils/playbackTrack'
import type { LocalTrack } from '../../../shared/localMusic'
import {
  playbackSeconds,
  readPlaybackPosition,
  writePlaybackPosition
} from '@/utils/playbackPosition'

export type Lyric = ReturnType<typeof parseYrc>[number]
const OFFLINE_QUEUE_ID = 'local:offline-cache'
export type PlaybackLyrics = (ReturnType<typeof parseYrc> | ReturnType<typeof parseLrc>) & {
  notSupportedScroll?: boolean
}
interface State {
  musicUrl: string
  actualQuality: AudioQuality | null
  sourceCached: boolean
  sourceTrial: boolean
  musicUrlExpiresAt: number
  songs: any
  currentItem: Partial<CurrentItem> | null
  runtimeList: PlaybackQueue | null
  runtimeIds: TrackId[]
  playingFromPlayNext: boolean
  lyric: PlaybackLyrics
  currentTime: number
  lrcMode: 0 | 1
  bgColor: Array<Array<string>>
  videoPlayUrl: string | null
  // 0心动 1列表循环 2随机播放 3单曲循环
  orderStatusVal: 0 | 1 | 2 | 3
  load: boolean
  index: number
  lastIndexList: number[]
  searchList: any[]
}

const CLEAR_QUEUE_UNDO_MS = 6000
type QueueClearSnapshot = Pick<State, 'runtimeList' | 'runtimeIds' | 'index' | 'lastIndexList'> & {
  playNext: PlaybackTrack[]
  shuffleVisited: TrackId[]
  songId: TrackId | undefined
  expiresAt: number
}

const normalizePlaybackQueue = (
  tracks: PlaybackTrack[],
  previousIds: TrackId[],
  songId: TrackId | undefined,
  currentIndex: number,
  history: number[]
) => {
  const playableTracks = tracks.filter(
    (song) => isLocalTrack(song) || !((song.privilege?.st ?? 0) < 0)
  )
  const ids = playableTracks.map((song) => song.id)
  const positions = new Map<TrackId, number>()
  ids.forEach((id, index) => {
    if (!positions.has(id)) positions.set(id, index)
  })
  const focusedSongId = positions.has(songId!) ? songId : previousIds[currentIndex]
  return {
    tracks: playableTracks,
    ids,
    index: positions.get(focusedSongId!) ?? Math.max(0, Math.min(currentIndex, ids.length - 1)),
    history: history
      .map((index) => positions.get(previousIds[index]) ?? -1)
      .filter((index) => index !== -1)
  }
}

// 会把用户当前正在播放的列表单独存储起来，以便切换歌单时没有播放切换的歌单不会被清空
export const useMusicAction = defineStore('musicActionId', () => {
  const state: State = reactive({
    actualQuality: null,
    sourceCached: false,
    sourceTrial: false,
    musicUrl: '', // 用户当前播放器播放的音乐url
    musicUrlExpiresAt: 0,
    songs: {}, // 用户当前播放器播放的音乐
    currentItem: null, // 用户当前选中的歌单列表，会随着用户选中的菜单变化
    runtimeList: null, // 用户当前正在播放音乐的列表
    runtimeIds: [], // 用户当前正在播放音乐的列表ids
    playingFromPlayNext: false,
    lyric: [],
    currentTime: 0,
    lrcMode: 1,
    bgColor: [], // 当前正在播放的音乐主题色
    videoPlayUrl: '',
    orderStatusVal: 0,
    load: false,
    lastIndexList: [],
    index: 0,
    searchList: []
  })
  const store = useUserInfo()
  const settings = useSettings()
  // 以歌曲 ID 记录本轮，队列重排或同一歌单增删时不丢失已播记录。
  const shuffleVisited = new Set<TrackId>()
  watch([() => state.runtimeList?.id, () => state.orderStatusVal], () => shuffleVisited.clear(), {
    flush: 'sync'
  })
  // 手动点播是独立的临时队列，不修改正在播放的歌单或播放模式。
  const playNextTracks = ref<PlaybackTrack[]>([])
  const canClearQueue = computed(
    () => state.runtimeIds.length > 0 || playNextTracks.value.length > 0
  )
  const canPlayNext = (track: PlaybackTrack) =>
    isLocalTrack(track)
      ? !track.local.missing
      : Number.isSafeInteger(track.id) && track.id > 0 && (track.privilege?.st ?? 0) >= 0
  const enqueuePlayNext = (track: PlaybackTrack): boolean => {
    if (
      !canPlayNext(track) ||
      track.id === state.songs.id ||
      playNextTracks.value.some((item) => item.id === track.id)
    )
      return false
    playNextTracks.value.push({ ...track })
    return true
  }
  const removePlayNext = (id: TrackId) => {
    const index = playNextTracks.value.findIndex((track) => track.id === id)
    if (index !== -1) playNextTracks.value.splice(index, 1)
  }
  // 加载中的空数组尚不能用于判断歌曲是否有歌词，不写入播放持久化状态。
  const lyricLoading = ref(false)
  const mediaDuration = ref(0)
  const pendingPosition = ref<{ id: TrackId; time: number; token: number } | null>(null)
  let positionToken = 0
  let lastPositionSaved = 0
  let restoringPosition = false
  const savePlaybackPosition = (ended = false) => {
    if (restoringPosition || !state.songs?.id) return
    writePlaybackPosition(state.songs.id, state.currentTime, Number(state.songs.dt) / 1000, ended)
    lastPositionSaved = Date.now()
  }
  const replacePositionRestore = (time: number) => {
    const pending = pendingPosition.value
    if (!pending || pending.id !== state.songs.id) return
    const target = playbackSeconds(time, Number(state.songs.dt) / 1000)
    pendingPosition.value = { ...pending, time: target, token: ++positionToken }
    state.currentTime = target
    savePlaybackPosition()
  }
  const completePositionRestore = (token: number) => {
    if (pendingPosition.value?.token === token) pendingPosition.value = null
  }
  const markPlaybackEnded = () => {
    pendingPosition.value = null
    state.currentTime = 0
    savePlaybackPosition(true)
  }
  watch(
    () => state.currentTime,
    () => {
      if (Date.now() - lastPositionSaved >= 2000) savePlaybackPosition()
    }
  )
  // 等待首包时只移动选择游标，不修改当前歌、播放历史或持久化队列。
  let selection:
    | {
        track: PlaybackTrack
        fromPlayNext: boolean
        controller: AbortController
        autoPlay: boolean
      }
    | undefined
  const persistPlayback = () => {
    if (selection || !state.songs?.id) return
    try {
      // 本地元数据由主进程索引持久化，队列只保存 ID，避免占满 localStorage。
      const tracks = state.runtimeList?.tracks.map((track) =>
        isLocalTrack(track) ? { id: track.id, source: 'local' } : track
      )
      localStorage.setItem(
        'MUSIC_CONFIG',
        JSON.stringify({
          ...state,
          load: true,
          runtimeList: state.runtimeList ? { ...state.runtimeList, tracks } : null
        })
      )
    } catch (error) {
      console.warn('保存播放队列失败', error)
    }
  }
  const saveBeforeClose = () => {
    savePlaybackPosition()
    persistPlayback()
  }
  window.addEventListener('beforeunload', saveBeforeClose)
  onScopeDispose(() => window.removeEventListener('beforeunload', saveBeforeClose))
  let reorderingQueue = false
  watch(
    () => state.index,
    (_value, oldValue) => {
      if (!reorderingQueue) state.lastIndexList.push(oldValue)
    },
    { flush: 'sync' }
  )
  const updateSearchList = (val: any) => {
    state.searchList = val
  }
  const updateCurrentItem = (val: CurrentItem) => {
    val.name = val.specialType === 5 ? '我喜欢的歌单' : val.name
    state.currentItem = val
  }
  const setPlaybackQueue = (
    list: PlaybackQueue | null,
    ids: TrackId[],
    index: number,
    history: number[]
  ) => {
    state.runtimeList = list
    state.runtimeIds = ids
    reorderingQueue = true
    try {
      state.index = index
    } finally {
      reorderingQueue = false
    }
    state.lastIndexList = history
  }
  const replacePlaybackQueue = (
    list: CurrentItem | PlaybackQueue,
    previousIds: TrackId[],
    history: number[],
    focusedId: TrackId | undefined = state.playingFromPlayNext ? undefined : state.songs.id
  ) => {
    const queue = normalizePlaybackQueue(
      Array.isArray(list.tracks) ? list.tracks : [],
      previousIds,
      focusedId,
      state.index,
      history
    )
    if (
      selection &&
      !selection.fromPlayNext &&
      state.runtimeIds.includes(selection.track.id) &&
      !queue.ids.includes(selection.track.id)
    ) {
      cancelPreload()
    }
    // 只过滤播放队列，避免修改与浏览歌单共享的对象。
    setPlaybackQueue(
      { ...list, tracks: queue.tracks } as PlaybackQueue,
      queue.ids,
      queue.index,
      queue.history
    )
  }
  const queueClearSnapshot = shallowRef<QueueClearSnapshot | null>(null)
  const canUndoQueueClear = computed(() => queueClearSnapshot.value !== null)
  let undoClearTimer: ReturnType<typeof setTimeout> | undefined
  const discardQueueClear = () => {
    clearTimeout(undoClearTimer)
    undoClearTimer = undefined
    queueClearSnapshot.value = null
  }
  const canRestoreClearedQueue = (snapshot: QueueClearSnapshot) =>
    !state.runtimeList &&
    !canClearQueue.value &&
    snapshot.songId === state.songs.id &&
    Date.now() < snapshot.expiresAt
  watch(
    [() => state.runtimeList, canClearQueue, () => state.songs.id],
    () => {
      if (queueClearSnapshot.value && !canRestoreClearedQueue(queueClearSnapshot.value))
        discardQueueClear()
    },
    { flush: 'sync' }
  )
  onScopeDispose(discardQueueClear)
  const clearWaitingQueue = (): boolean => {
    if (!canClearQueue.value) return false
    cancelPreload()
    discardQueueClear()
    const snapshot: QueueClearSnapshot = {
      runtimeList: state.runtimeList,
      runtimeIds: [...state.runtimeIds],
      index: state.index,
      lastIndexList: [...state.lastIndexList],
      playNext: [...playNextTracks.value],
      shuffleVisited: [...shuffleVisited],
      songId: state.songs.id,
      expiresAt: Date.now() + CLEAR_QUEUE_UNDO_MS
    }
    setPlaybackQueue(null, [], 0, [])
    playNextTracks.value = []
    queueClearSnapshot.value = snapshot
    undoClearTimer = setTimeout(discardQueueClear, CLEAR_QUEUE_UNDO_MS)
    persistPlayback()
    return true
  }
  const undoQueueClear = (): boolean => {
    const snapshot = queueClearSnapshot.value
    if (!snapshot) return false
    discardQueueClear()
    if (!canRestoreClearedQueue(snapshot)) return false
    // 恢复成新队列对象，避免清空前发出的心动推荐请求覆盖已恢复的内容。
    setPlaybackQueue(
      snapshot.runtimeList
        ? { ...snapshot.runtimeList, tracks: [...snapshot.runtimeList.tracks] }
        : null,
      snapshot.runtimeIds,
      snapshot.index,
      snapshot.lastIndexList
    )
    playNextTracks.value = snapshot.playNext
    if (state.orderStatusVal === 2) {
      for (const id of snapshot.shuffleVisited) shuffleVisited.add(id)
    }
    persistPlayback()
    return true
  }
  const updateRuntimeList = (list: CurrentItem | PlaybackQueue, ids: TrackId[]) => {
    if (list.specialType !== 5 && state.orderStatusVal === 0) {
      state.orderStatusVal = 1
    }
    const sameQueue = state.runtimeList?.id === list.id
    replacePlaybackQueue(
      list,
      sameQueue ? state.runtimeIds : ids,
      sameQueue ? state.lastIndexList : []
    )

    getIntelliganceListHandler()
  }
  const updateTracks = (tracks: PlaybackTrack[], ids: TrackId[]) => {
    if (state.runtimeList) {
      replacePlaybackQueue(
        { ...state.runtimeList, tracks },
        state.runtimeIds.length ? state.runtimeIds : ids,
        state.lastIndexList
      )
    }
  }

  // 只调整已有队列中的歌单歌曲，保留心动推荐和临时添加的歌曲及其位置。
  const reorderPlaylistTracks = (playlistId: number, orderedIds: number[]): void => {
    const order = new Map(orderedIds.map((id, index) => [id, index]))
    const reorderExisting = <T extends { id: TrackId }>(tracks: T[]): T[] => {
      const sorted = tracks
        .filter((track) => typeof track.id === 'number' && order.has(track.id))
        .sort((a, b) => order.get(a.id as number)! - order.get(b.id as number)!)
      let index = 0
      return tracks.map((track) =>
        typeof track.id === 'number' && order.has(track.id) ? sorted[index++] : track
      )
    }

    const reorderMetadata = (
      list: Partial<CurrentItem> | PlaybackQueue | null | undefined
    ): boolean => {
      if (list?.id !== playlistId) return false
      if (Array.isArray(list.trackIds)) list.trackIds = reorderExisting(list.trackIds)
      if (Array.isArray(list.tracks)) list.tracks = reorderExisting(list.tracks)
      return true
    }
    const reorderQueue = (
      tracks: PlaybackTrack[],
      songId: TrackId | undefined,
      currentIndex: number,
      history: number[]
    ) => {
      const previousIds = tracks.map((track) => track.id)
      return normalizePlaybackQueue(
        reorderExisting(tracks),
        previousIds,
        songId,
        currentIndex,
        history
      )
    }

    // 先保留旧位置；当前浏览的歌单和播放队列可能引用同一个对象。
    const runtimeList = state.runtimeList
    const queue =
      runtimeList?.id === playlistId && Array.isArray(runtimeList.tracks)
        ? reorderQueue(
            runtimeList.tracks,
            state.playingFromPlayNext ? undefined : state.songs.id,
            state.index,
            state.lastIndexList
          )
        : null
    reorderMetadata(state.currentItem)
    if (reorderMetadata(runtimeList) && queue && runtimeList) {
      runtimeList.tracks = queue.tracks
      state.runtimeIds = queue.ids
      reorderingQueue = true
      try {
        state.index = queue.index
      } finally {
        reorderingQueue = false
      }
      state.lastIndexList = queue.history
    }

    // 只更新已有播放缓存，重启后仍沿用保存后的顺序。
    try {
      const stored = localStorage.getItem('MUSIC_CONFIG')
      if (!stored) return
      const cached = JSON.parse(stored) as Partial<State> | null
      if (!cached || typeof cached !== 'object') return
      const cachedRuntime = cached.runtimeList
      const cachedQueue =
        cachedRuntime?.id === playlistId && Array.isArray(cachedRuntime.tracks)
          ? reorderQueue(
              cachedRuntime.tracks,
              cached.playingFromPlayNext ? undefined : cached.songs?.id,
              cached.index ?? 0,
              cached.lastIndexList ?? []
            )
          : null
      const currentUpdated = reorderMetadata(cached.currentItem)
      const runtimeUpdated = reorderMetadata(cachedRuntime)
      if (cachedQueue && cachedRuntime) {
        cachedRuntime.tracks = cachedQueue.tracks
        cached.runtimeIds = cachedQueue.ids
        cached.index = cachedQueue.index
        cached.lastIndexList = cachedQueue.history
      }
      if (currentUpdated || runtimeUpdated) {
        localStorage.setItem('MUSIC_CONFIG', JSON.stringify(cached))
      }
    } catch (error) {
      console.warn('更新播放队列缓存失败', error)
    }
  }

  // 获取歌词
  // 点击下一首只改变请求序号，当前歌曲的歌词在真正换源前仍然有效。
  let activeSourceId = 0
  const getLyricHandler = async (
    item,
    revision: number,
    quality: AudioQuality,
    silentError = false
  ) => {
    if (isLocalTrack(item)) return
    const { id, pc } = item
    if (revision !== activeSourceId || state.songs.id !== id) return
    lyricLoading.value = true
    try {
      if (pc?.privateCloud && store.profile.userId) {
        const { lrc } = (await getCloudlyric(store.profile.userId, id, silentError)) as {
          lrc: string
        }
        if (revision !== activeSourceId || state.songs.id !== id) return

        state.lyric = parseYrc(lrc)
        state.lrcMode = 0
        if (state.lyric.length === 1) {
          state.lyric = []
        }
        void window.audioCache
          ?.details(
            audioCacheKey(id, quality),
            JSON.stringify({ lyric: state.lyric, lrcMode: state.lrcMode })
          )
          .catch(() => {})
        return
      }
      const { lrc, yrc } = await getLyric(id, silentError)
      if (revision !== activeSourceId || state.songs.id !== id) return
      // 首先对歌词进行格式化处理
      // {time: number(s), text: string}
      if (yrc && yrc.lyric) {
        state.lyric = parseLrc(yrc.lyric)
        state.lrcMode = 1
      } else {
        state.lyric = parseYrc(lrc.lyric)
        state.lrcMode = 0
        if (state.lyric.length === 1) {
          state.lyric = []
        }
      }
      void window.audioCache
        ?.details(
          audioCacheKey(id, quality),
          JSON.stringify({ lyric: state.lyric, lrcMode: state.lrcMode })
        )
        .catch(() => {})
    } catch {
      /* 无歌词或离线时保留当前空状态。 */
    } finally {
      if (revision === activeSourceId && state.songs.id === id) lyricLoading.value = false
    }
  }
  const updateState = (data) => {
    const restored = { ...data, playingFromPlayNext: data.playingFromPlayNext === true }
    if (Array.isArray(data.runtimeList?.tracks)) {
      const queue = normalizePlaybackQueue(
        data.runtimeList.tracks,
        data.runtimeIds ?? data.runtimeList.tracks.map((song) => song.id),
        restored.playingFromPlayNext ? undefined : data.songs?.id,
        data.index ?? 0,
        data.lastIndexList ?? []
      )
      Object.assign(restored, {
        runtimeList: { ...data.runtimeList, tracks: queue.tracks },
        runtimeIds: queue.ids,
        index: queue.index,
        lastIndexList: queue.history
      })
    }
    reorderingQueue = true
    try {
      Object.assign(state, restored)
    } finally {
      reorderingQueue = false
    }
  }
  const restorePlayback = async (data: Partial<State>) => {
    const song = data?.songs
    if (
      !data ||
      typeof data !== 'object' ||
      !song ||
      typeof song !== 'object' ||
      !(
        (typeof song.id === 'number' && Number.isFinite(song.id) && song.id > 0) ||
        isLocalTrack(song)
      ) ||
      typeof song.name !== 'string' ||
      !Array.isArray(song.ar) ||
      !song.ar.every((artist) => artist && typeof artist.name === 'string') ||
      !song.al ||
      typeof song.al.name !== 'string' ||
      !Number.isFinite(song.dt) ||
      song.dt < 0 ||
      (isLocalTrack(song) && (!song.local || typeof song.local.filePath !== 'string'))
    )
      return
    const revision = sourceRequestId
    const savedTracks = Array.isArray(data.runtimeList?.tracks) ? data.runtimeList.tracks : []
    let offlineHash = ''
    if (isOfflineTrack(song) || savedTracks.some(isOfflineTrack)) {
      const scope = audioCacheScope()
      offlineHash = await audioCacheScopeHash(scope).catch(() => '')
      if (revision !== sourceRequestId || scope !== audioCacheScope()) return
      if (isOfflineTrack(song)) {
        if (!offlineHash || song.cacheScopeHash !== offlineHash) return
        const source = await resolveOfflineAudioSource(song, settings.state.audioQuality).catch(
          () => null
        )
        if (!source || revision !== sourceRequestId || scope !== audioCacheScope()) return
        data = {
          ...data,
          songs: { ...song, al: { ...song.al, picUrl: offlineCoverUrl(source.coverUrl) } },
          musicUrl: source.url,
          musicUrlExpiresAt: source.expiresAt,
          actualQuality: source.quality,
          sourceCached: true,
          sourceTrial: false
        }
      }
    }
    data = { ...data, musicUrl: typeof data.musicUrl === 'string' ? data.musicUrl : '' }
    if (data.runtimeList && Array.isArray(data.runtimeList.tracks)) {
      data = {
        ...data,
        runtimeList: {
          ...data.runtimeList,
          tracks: data.runtimeList.tracks.filter(
            (track) =>
              track &&
              typeof track === 'object' &&
              (!isOfflineTrack(track) || (!!offlineHash && track.cacheScopeHash === offlineHash)) &&
              (isLocalTrack(track) ||
                (typeof track.id === 'number' && Number.isFinite(track.id) && track.id > 0))
          )
        }
      }
    }
    const tracks = Array.isArray(data.runtimeList?.tracks) ? data.runtimeList.tracks : []
    const hasLocal = isLocalTrack(data.songs) || tracks.some(isLocalTrack)
    const id = data.songs.id as TrackId
    const time = readPlaybackPosition(id, data.currentTime, Number(data.songs.dt) / 1000)
    // 先恢复界面，再等待本地索引；媒体尚未加载时，初始 0 不能覆盖这个目标。
    restoringPosition = true
    mediaDuration.value = 0
    try {
      updateState({
        ...data,
        currentTime: time,
        load: true,
        ...(isLocalTrack(data.songs) ? { musicUrl: '', musicUrlExpiresAt: 0 } : {})
      })
      pendingPosition.value = { id, time, token: ++positionToken }
    } finally {
      restoringPosition = false
    }
    const previousQueue = state.runtimeList
    const isCurrent = () =>
      revision === sourceRequestId && previousQueue === state.runtimeList && state.songs.id === id
    if (hasLocal) {
      try {
        const library = await window.localMusic?.list()
        if (!library || !isCurrent()) return
        const indexed = new Map(library.tracks.map((track) => [track.id, track]))
        if (data.runtimeList)
          data = {
            ...data,
            runtimeList: {
              ...data.runtimeList,
              tracks: tracks.flatMap<PlaybackTrack>((track) =>
                isLocalTrack(track)
                  ? indexed.get(track.id)
                    ? [indexed.get(track.id)!]
                    : []
                  : [track]
              )
            }
          }
        if (isLocalTrack(data.songs)) {
          const track = indexed.get(data.songs.id)
          const current = track || { ...data.songs, local: { ...data.songs.local, missing: true } }
          data = { ...data, songs: current, musicUrl: '', musicUrlExpiresAt: 0 }
          if (track) {
            try {
              const resolved = await window.localMusic!.resolve(track.id)
              data.songs = resolved.track
              data.musicUrl = resolved.url
            } catch {
              current.local.missing = true
            }
          }
          if (!isCurrent()) return
        }
        if (!isCurrent()) return
        const restoredTime = playbackSeconds(time, Number(data.songs?.dt) / 1000)
        restoringPosition = true
        try {
          updateState({ ...data, currentTime: restoredTime, load: true })
          pendingPosition.value = { id, time: restoredTime, token: ++positionToken }
        } finally {
          restoringPosition = false
        }
      } catch {
        /* 无可用索引时仍保留已恢复的暂停界面，不覆盖用户的新操作。 */
      }
    }
  }
  // 获取动态封面
  const getDynamicCoverHandler = async (id: number) => {
    try {
      const { data } = (await getDynamicCover(id)) as { data?: { videoPlayUrl?: string | null } }
      if (state.songs.id !== id) return
      if (data?.videoPlayUrl) {
        state.videoPlayUrl = data.videoPlayUrl
      } else {
        state.videoPlayUrl = null
      }
    } catch (e) {
      state.videoPlayUrl = null
    }
  }
  // 设置媒体元数据
  const updateMediaSession = (song) => {
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: song.title, // 歌曲名
          artist: song.artist, // 歌手
          album: song.album, // 专辑名
          artwork: song.coverUrl ? [{ src: song.coverUrl, sizes: '512x512' }] : []
        })
      } catch {
        // 封面格式不受媒体中心支持时，仍然播放音频。
        navigator.mediaSession.metadata = null
      }
    }
  }
  let sourceRequestId = 0
  let automaticPlaybackRevision = 0
  const setPendingPlayback = (playing: boolean) => {
    if (!selection) return
    selection.autoPlay = playing
    if (!playing) automaticPlaybackRevision++
  }
  const pauseForSleepTimer = async () => {
    // 暂停现有音频，并阻止已发出但尚未完成的切歌请求重新自动播放。
    cancelPreload()
    automaticPlaybackRevision++
    try {
      await window.$audio?.pause()
    } catch {
      /* 播放器销毁时无需再暂停。 */
    }
  }
  watch(
    [() => settings.state.baseUrl, () => store.profile?.userId],
    () => {
      cancelPreload()
      // 已打开的离线队列也不能跨账号或跨 API 服务继续使用。
      const snapshot = queueClearSnapshot.value
      if (
        snapshot?.runtimeList?.tracks.some(isOfflineTrack) ||
        snapshot?.playNext.some(isOfflineTrack)
      )
        discardQueueClear()
      if (playNextTracks.value.some(isOfflineTrack))
        playNextTracks.value = playNextTracks.value.filter((track) => !isOfflineTrack(track))
      const activeOffline = isOfflineTrack(state.songs)
      if (activeOffline) {
        savePlaybackPosition()
        sourceRequestId++
        pendingPosition.value = null
        mediaDuration.value = 0
        lyricLoading.value = false
        void Promise.resolve(window.$audio?.pause()).catch(() => {})
        state.songs = {}
        state.musicUrl = ''
        state.musicUrlExpiresAt = 0
        state.currentTime = 0
        state.load = false
        state.lyric = []
        state.videoPlayUrl = null
        state.actualQuality = null
        state.sourceCached = state.sourceTrial = state.playingFromPlayNext = false
      }
      const queue = state.runtimeList
      if (queue?.tracks.some(isOfflineTrack)) {
        const tracks = queue.tracks.filter((track) => !isOfflineTrack(track))
        if (tracks.length)
          replacePlaybackQueue({ ...queue, tracks }, state.runtimeIds, state.lastIndexList)
        else setPlaybackQueue(null, [], 0, [])
        if (!activeOffline) persistPlayback()
      }
    },
    { flush: 'sync' }
  )
  const resolveLocalSource = async (track: LocalTrack) => {
    if (!window.localMusic) throw new Error('本地音乐仅在桌面应用中可用')
    const resolved = await window.localMusic.resolve(track.id)
    // 解析器假定末尾有空行，补齐文件末尾换行以保留最后一句。
    const lyrics = resolved.lyric
      ? parseYrc(resolved.lyric.replace(/\r\n?/g, '\n').trimEnd() + '\n')
      : []
    return {
      url: resolved.url,
      track: resolved.track,
      lyrics,
      duration: resolved.track.dt,
      quality: null,
      qualityVerified: false,
      cached: false,
      trial: false,
      expiresAt: Number.MAX_SAFE_INTEGER,
      details: JSON.stringify({
        lyric: lyrics,
        lrcMode: 0
      })
    }
  }
  const isMusicUrlExpired = () =>
    !state.musicUrlExpiresAt ||
    Date.now() >= state.musicUrlExpiresAt ||
    (state.load && (state.musicUrl.startsWith('tinglan-audio:') || isLocalTrack(state.songs)))

  const refreshMusicUrl = async (signal: AbortSignal, bypassCache = false): Promise<boolean> => {
    // 旧音源的错误恢复不能抢走正在切歌的请求序号。
    if (signal.aborted || selection) return false
    const activeTrack = state.songs
    const offline = isOfflineTrack(activeTrack)
    if (offline && bypassCache) return false
    const songId = state.songs.id
    if (isLocalTrack(state.songs)) {
      const requestId = ++sourceRequestId
      lyricLoading.value = true
      try {
        const source = await resolveLocalSource(state.songs)
        if (signal.aborted || requestId !== sourceRequestId || state.songs.id !== songId)
          return false
        state.songs = source.track
        state.musicUrl = source.url
        state.musicUrlExpiresAt = source.expiresAt
        state.actualQuality = null
        state.sourceCached = false
        state.sourceTrial = false
        state.lyric = source.lyrics
        state.lrcMode = 0
        return true
      } finally {
        if (requestId === sourceRequestId) lyricLoading.value = false
      }
    }
    const quality = settings.state.audioQuality
    const requestId = ++sourceRequestId
    if (!state.lyric?.length) lyricLoading.value = true
    if (bypassCache && state.actualQuality && state.actualQuality !== quality)
      await window.audioCache
        ?.invalidate(audioCacheKey(songId, state.actualQuality))
        .catch(() => {})
    let source: Awaited<ReturnType<typeof resolveAudioSource>>
    try {
      source = offline
        ? await resolveOfflineAudioSource(activeTrack, quality)
        : await resolveAudioSource(songId, quality, bypassCache)
    } catch (error) {
      if (requestId === sourceRequestId) lyricLoading.value = false
      throw error
    }
    if (
      signal.aborted ||
      requestId !== sourceRequestId ||
      state.songs.id !== songId ||
      quality !== settings.state.audioQuality
    ) {
      if (requestId === sourceRequestId) lyricLoading.value = false
      return false
    }
    if (offline) {
      const picUrl = offlineCoverUrl('coverUrl' in source ? source.coverUrl : undefined)
      if (picUrl !== activeTrack.al.picUrl)
        state.songs = { ...activeTrack, al: { ...activeTrack.al, picUrl } }
    }
    activeSourceId = requestId
    currentSourceKey = preloadKey(activeTrack)
    state.musicUrl = source.url
    state.musicUrlExpiresAt = source.expiresAt
    state.actualQuality = source.qualityVerified ? source.quality : null
    state.sourceCached = source.cached
    state.sourceTrial = source.trial
    if (!state.lyric?.length) {
      let restoredLyrics = false
      try {
        const details = JSON.parse(source.details || '{}')
        if (Array.isArray(details.lyric) && (details.lrcMode === 0 || details.lrcMode === 1)) {
          state.lyric = details.lyric
          state.lrcMode = details.lrcMode
          restoredLyrics = true
        }
      } catch {
        /* 无可用歌词快照。 */
      }
      if (restoredLyrics || offline) lyricLoading.value = false
      else void getLyricHandler(state.songs, requestId, source.quality, source.cached)
    } else
      void window.audioCache
        ?.details(
          audioCacheKey(songId, source.quality),
          JSON.stringify({ lyric: state.lyric, lrcMode: state.lrcMode })
        )
        .catch(() => {})
    return true
  }

  const resolveTrackSource = (
    track: PlaybackTrack,
    quality: AudioQuality,
    signal: AbortSignal,
    bypassCache = false
  ) =>
    isLocalTrack(track)
      ? resolveLocalSource(track)
      : isOfflineTrack(track)
        ? resolveOfflineAudioSource(track, quality)
        : resolveAudioSource(track.id, quality, bypassCache, signal)

  // 仅保留一个候选。音源、账号或音质变化时不能复用之前的缓冲。
  type TrackSource = Awaited<ReturnType<typeof resolveTrackSource>>
  const preloadKey = (track: PlaybackTrack) =>
    isLocalTrack(track)
      ? JSON.stringify([track.id, track.local.filePath])
      : JSON.stringify([
          track.id,
          isOfflineTrack(track) ? track.cacheScopeHash : 'online',
          settings.state.audioQuality,
          audioCacheScope()
        ])
  type PreloadSlot = {
    id: TrackId
    key: string
    shuffle: boolean
    controller: AbortController
    source: Promise<TrackSource | null>
    ready?: TrackSource
    failed: boolean
    retried: boolean
    started: number
  }
  let currentSourceKey: string | undefined
  let preload: PreloadSlot | undefined
  const preloadState = ref<'idle' | 'armed' | 'blocked'>('idle')

  const clearStandby = () => {
    preload?.controller.abort()
    preload = undefined
    window.$audio?.preload('')
  }
  const cancelPreload = (blockUntilNextTrack = false) => {
    preloadState.value = blockUntilNextTrack ? 'blocked' : 'idle'
    if (selection) {
      selection.controller.abort()
      selection = undefined
      sourceRequestId++
      // 若旧歌已自然结束，取消冷切歌时不能让界面还显示“播放中”。
      if (window.$audio?.el?.ended) void $audio.pause()
    }
    clearStandby()
  }
  // 切歌和切音质同时发生时，由切歌流程按最新音质取源。本地文件不受音质影响。
  const deferQualityChange = () => {
    if (!selection) return false
    if (!isLocalTrack(selection.track)) clearStandby()
    return true
  }
  onScopeDispose(cancelPreload)

  const reportPlay = (track: PlaybackTrack, cached: boolean) => {
    if (isLocalTrack(track) || isOfflineTrack(track)) return
    const playlistId = state.playingFromPlayNext ? undefined : state.runtimeList?.id
    void updateScrobble(
      track.id,
      typeof playlistId === 'number' ? playlistId : undefined,
      cached
    ).catch(() => {})
  }

  // 一次只等一个备用元素。URL 已就绪不代表首包已到；真正可播之前不动当前元素。
  const prepareHandoff = async (
    item: PlaybackTrack,
    signal: AbortSignal,
    pending: PreloadSlot | undefined,
    prepared: TrackSource | undefined,
    useStandby: boolean
  ) => {
    const ready = pending && (pending.ready ?? (await pending.source))
    signal.throwIfAborted()
    const candidate =
      ready &&
      pending === preload &&
      pending?.key === preloadKey(item) &&
      ready.expiresAt > Date.now() &&
      !$audio.preloadFailed()
        ? ready
        : undefined
    if (!candidate) clearStandby()
    let existing = candidate ?? prepared
    let retried = false
    let bypassCache = false
    while (!signal.aborted) {
      const key = preloadKey(item)
      const alreadyLoading = !!existing && existing === candidate
      let source: TrackSource
      try {
        source =
          existing ??
          (await resolveTrackSource(item, settings.state.audioQuality, signal, bypassCache))
      } catch (error) {
        if (!signal.aborted && key !== preloadKey(item)) continue
        throw error
      }
      signal.throwIfAborted()
      existing = undefined
      if (key !== preloadKey(item)) continue
      if (!useStandby) return source
      if (!alreadyLoading) $audio.preload(source.url)
      if ($audio.hasPreload(source.url)) return source
      const playable = await $audio.waitForPreload(source.url, signal)
      signal.throwIfAborted()
      if (key !== preloadKey(item)) continue
      if (playable && source.expiresAt > Date.now()) return source
      if (retried || isLocalTrack(item) || isOfflineTrack(item))
        throw new Error('下一首音频暂时无法播放')
      retried = true
      bypassCache = source.url.startsWith('tinglan-audio:')
      clearStandby()
    }
    throw signal.reason
  }

  const getMusicUrlHandler = async (
    item: PlaybackTrack,
    i?: number,
    prepared?: Awaited<ReturnType<typeof resolveAudioSource>>,
    fromPlayNext = false
  ) => {
    const pending = !prepared && preload?.key === preloadKey(item) ? preload : undefined
    const requestId = ++sourceRequestId
    selection?.controller.abort()
    const current = { track: item, controller: new AbortController(), autoPlay: true, fromPlayNext }
    selection = current
    preloadState.value = 'idle'
    const local = isLocalTrack(item)
    const offline = isOfflineTrack(item)
    const useStandby = !!state.musicUrl || !!pending
    try {
      const source = await prepareHandoff(
        item,
        current.controller.signal,
        pending,
        prepared,
        useStandby
      )
      if (requestId !== sourceRequestId) return false
      selection = undefined
      activeSourceId = requestId
      savePlaybackPosition()
      state.playingFromPlayNext = fromPlayNext
      if (!fromPlayNext) removePlayNext(item.id)
      pendingPosition.value = null
      mediaDuration.value = 0
      $audio.el.oncanplay = null
      $audio.reset(current.autoPlay)
      lyricLoading.value = true
      state.sourceTrial = false
      state.songs = item
      savePlaybackPosition()
      state.lyric = []
      state.videoPlayUrl = null
      const metadataScope =
        !local && !offline && window.audioCache?.rememberTrack ? audioCacheScope() : ''
      if ('track' in source) {
        state.songs = item = source.track
        state.lyric = source.lyrics
        state.lrcMode = 0
      } else if (isOfflineTrack(item)) {
        const picUrl = offlineCoverUrl('coverUrl' in source ? source.coverUrl : undefined)
        state.songs = item = { ...item, al: { ...item.al, picUrl } }
      }
      if (!local && !offline && typeof item.id === 'number') {
        if (
          metadataScope &&
          metadataScope === audioCacheScope() &&
          source.quality &&
          source.url.startsWith('tinglan-audio://track/')
        ) {
          void window.audioCache
            ?.rememberTrack(
              { scope: metadataScope, songId: item.id, quality: source.quality },
              audioTrackMetadata(item as GetMusicDetailData),
              item.al?.picUrl
            )
            .catch(() => {})
        }
      }
      reportPlay(item, source.cached)
      let restoredLyrics = 'track' in source
      if (!restoredLyrics && source.details) {
        try {
          const details = JSON.parse(source.details)
          if (Array.isArray(details.lyric) && (details.lrcMode === 0 || details.lrcMode === 1)) {
            state.lyric = details.lyric
            state.lrcMode = details.lrcMode
            restoredLyrics = true
          }
        } catch {
          /* 不可用的歌词快照会重新获取。 */
        }
      }
      if (restoredLyrics || offline) lyricLoading.value = false
      else if (!local && source.quality)
        void getLyricHandler(item, requestId, source.quality, source.cached)
      else lyricLoading.value = false
      if (!local && !offline && !source.cached && typeof item.id === 'number')
        void getDynamicCoverHandler(item.id).catch(() => {})
      if (source.duration > 0) state.songs.dt = source.duration
      // 请求过程中可能已拖动排序，使用歌曲 ID 定位最新队列中的位置。
      if (!fromPlayNext) {
        const currentIndex = state.runtimeIds.indexOf(item.id)
        state.index = currentIndex === -1 ? (i === undefined ? state.index : i) : currentIndex
      }
      if (useStandby) {
        preload = undefined
        $audio.activatePreload()
      }
      state.load = false
      currentSourceKey = preloadKey(item)
      state.musicUrl = source.url
      state.musicUrlExpiresAt = source.expiresAt
      state.actualQuality = source.qualityVerified ? source.quality : null
      state.sourceCached = source.cached
      state.sourceTrial = source.trial
      // 可播的备用元素先提交到音频线程，不让长歌词的 DOM 重建阻塞首帧。
      const playback = useStandby && current.autoPlay ? $audio.play(false, true) : undefined
      $audio.cutSongHandler()
      if (state.orderStatusVal === 2 && current.autoPlay && state.runtimeIds.includes(item.id))
        shuffleVisited.add(item.id)
      // 备用元素可能早已触发 canplay，不能再等待它触发第二次。
      if (playback) {
        void playback.then(() => {
          if (requestId === sourceRequestId) persistPlayback()
        })
      } else {
        if (current.autoPlay) {
          const element = $audio.el
          const playWhenReady = () => {
            element.oncanplay = null
            if (requestId === sourceRequestId && current.autoPlay) void $audio.play()
          }
          if (element.getAttribute('src') === source.url && element.readyState >= 3) {
            element.currentTime = 0
            playWhenReady()
          } else {
            element.oncanplay = playWhenReady
            if (element.error && element.getAttribute('src') === source.url) element.load()
          }
        }
        persistPlayback()
      }

      updateMediaSession({
        title: item.name,
        artist: item.ar.map((item) => item.name).join('/ '),
        album: item.al.name,
        coverUrl: item.al.picUrl
      })
      return true
    } catch (error) {
      if (requestId !== sourceRequestId) return false
      if (selection === current) {
        selection = undefined
        clearStandby()
        // 新歌不可播时保留原来的歌曲、位置和暂停状态。
        if ($audio.el.ended) void $audio.pause()
      } else {
        lyricLoading.value = false
        void $audio.pause()
      }
      message.error(error instanceof Error ? error.message : '暂时无法播放这首歌曲')
      return false
    } finally {
      if (selection === current) selection = undefined
    }
  }

  const playRemotePlaylist = async (
    list: CurrentItem & { tracks: GetMusicDetailData[] },
    item: GetMusicDetailData,
    stillAllowed: () => boolean
  ) => {
    const revision = sourceRequestId
    const quality = settings.state.audioQuality
    const previousQueue = state.runtimeList
    try {
      // 先确认歌曲可播放，避免加载失败时清空原队列或打断当前歌曲。
      const source = await resolveAudioSource(item.id, quality)
      if (
        !stillAllowed() ||
        revision !== sourceRequestId ||
        previousQueue !== state.runtimeList ||
        quality !== settings.state.audioQuality
      )
        return false
      updateRuntimeList(
        list,
        list.tracks.map((track) => track.id)
      )
      return getMusicUrlHandler(item, undefined, source)
    } catch {
      return false
    }
  }
  const deviceQueue = (id: TrackId, name: string, tracks: PlaybackTrack[]): PlaybackQueue => ({
    id,
    name,
    coverImgUrl: '',
    userId: 0,
    updateTime: 0,
    createTime: 0,
    specialType: 300,
    playCount: 0,
    trackCount: tracks.length,
    tags: [],
    tracks,
    trackIds: tracks.map((track) => ({ id: track.id })),
    subscribed: false,
    ordered: false,
    subscribedCount: 0,
    creator: { nickname: '', userId: 0, avatarUrl: '', userType: 4, vipType: 11 }
  })
  const localQueue = (tracks: LocalTrack[]) => deviceQueue('local:library', '本地音乐', tracks)
  const playOfflineTracks = async (tracks: OfflineTrack[], startId?: number): Promise<boolean> => {
    const start = startId === undefined ? tracks[0] : tracks.find((item) => item.id === startId)
    if (!start) return false
    const revision = sourceRequestId
    const scope = audioCacheScope()
    const quality = settings.state.audioQuality
    const previousQueue = state.runtimeList
    try {
      // 先确认文件还能读取，再开始切歌；缓存被淘汰时不打断当前播放。
      const source = await resolveOfflineAudioSource(start, quality)
      if (
        revision !== sourceRequestId ||
        scope !== audioCacheScope() ||
        quality !== settings.state.audioQuality ||
        previousQueue !== state.runtimeList
      )
        return false
      const queue = tracks.filter((item) => item.cacheScopeHash === start.cacheScopeHash)
      updateRuntimeList(
        deviceQueue(OFFLINE_QUEUE_ID, '离线可播', queue),
        queue.map((item) => item.id)
      )
      return (await getMusicUrlHandler(start, undefined, source)) === true
    } catch {
      return false
    }
  }
  const removeOfflineTrackCache = async (item: OfflineTrack) => {
    const cache = window.audioCache
    if (!cache?.removeTrack) throw new Error('当前环境不支持移除离线缓存')
    const scope = audioCacheScope()
    if (item.cacheScopeHash !== (await audioCacheScopeHash(scope)) || scope !== audioCacheScope())
      return 'missing'
    if (state.songs.id === item.id) return 'in-use'

    if (selection?.track.id === item.id && isOfflineTrack(selection.track)) cancelPreload()
    if (preload?.id === item.id) clearStandby()
    const result = await cache.removeTrack(scope, item.id, state.musicUrl)
    if (result === 'in-use' || scope !== audioCacheScope()) return result

    // 只移除离线引用；同一首歌在普通待播列表中仍可以在线播放。
    const matches = (track: PlaybackTrack) =>
      isOfflineTrack(track) && track.id === item.id && track.cacheScopeHash === item.cacheScopeHash
    const snapshot = queueClearSnapshot.value
    if (snapshot?.runtimeList?.tracks.some(matches) || snapshot?.playNext.some(matches))
      discardQueueClear()
    if (playNextTracks.value.some(matches))
      playNextTracks.value = playNextTracks.value.filter((track) => !matches(track))
    const queue = state.runtimeList
    if (queue?.tracks.some(matches)) removeFromQueue(item.id)
    return result
  }
  const playLocalTracks = async (tracks: LocalTrack[], startId?: string) => {
    const playable = tracks.filter((track) => !track.local.missing)
    const start = startId ? playable.find((track) => track.id === startId) : playable[0]
    if (!start) {
      message.error('没有可播放的本地文件，请刷新或重新定位')
      return false
    }
    updateRuntimeList(
      localQueue(playable),
      playable.map((track) => track.id)
    )
    return getMusicUrlHandler(start)
  }
  const enqueueLocalTrack = (track: LocalTrack) => {
    if (track.local.missing) {
      message.error('文件不存在，请先重新定位')
      return false
    }
    if (state.orderStatusVal === 0) state.orderStatusVal = 1
    if (state.runtimeList) {
      if (state.runtimeIds.includes(track.id)) return false
      const tracks = [...state.runtimeList.tracks, track]
      updateTracks(
        tracks,
        tracks.map((item) => item.id)
      )
    } else updateRuntimeList(localQueue([track]), [track.id])
    persistPlayback()
    return true
  }
  const removeFromQueue = (id: TrackId): boolean => {
    const queue = state.runtimeList
    if (!queue || id === state.songs.id) return false
    const index = state.runtimeIds.indexOf(id)
    if (index < 0) return false

    const tracks = queue.tracks.filter((track) => track.id !== id)
    // 如果移除的是插播前的位置，顺序播放应接着播原本紧随其后的歌。
    const anchor =
      state.playingFromPlayNext && index === state.index && tracks.length
        ? tracks[(index + tracks.length - (state.orderStatusVal === 3 ? 0 : 1)) % tracks.length].id
        : undefined
    replacePlaybackQueue({ ...queue, tracks }, state.runtimeIds, state.lastIndexList, anchor)
    persistPlayback()
    return true
  }
  const removeLocalFromQueue = (id: LocalTrack['id']) => {
    const snapshot = queueClearSnapshot.value
    if (snapshot?.runtimeIds.includes(id) || snapshot?.playNext.some((track) => track.id === id))
      discardQueueClear()
    if (selection?.track.id === id) cancelPreload()
    removePlayNext(id)
    const queue = state.runtimeList
    if (!queue) return
    // 当前音频继续播放，结束或切歌时再离开；其余队列引用直接移除。
    const tracks = queue.tracks
      .filter((track) => track.id !== id || track.id === state.songs.id)
      .map((track) =>
        track.id === id && isLocalTrack(track)
          ? { ...track, local: { ...track.local, missing: true } }
          : track
      )
    replacePlaybackQueue({ ...queue, tracks }, state.runtimeIds, state.lastIndexList)
    persistPlayback()
  }

  // 0心动 1列表循环 2随机播放 3单曲循环
  const orderTarget = (i: 0 | 1 | 2 | 3, advance = false) => {
    const tracks = state.runtimeList?.tracks || []
    if (i !== 2) {
      // 顺序播放只需向前找到第一首可用歌曲，不必为预览和实际切歌各扫描一次整份歌单。
      const start = state.index + (i === 3 ? 0 : 1)
      for (let offset = 0; offset < tracks.length; offset++) {
        const index = (start + offset) % tracks.length
        const track = tracks[index]
        if (!isLocalTrack(track) || !track.local.missing) return index
      }
      return -1
    }
    const byId = new Map<TrackId, number>()
    tracks.forEach((track, index) => {
      if (isLocalTrack(track) && track.local.missing) return
      if (!byId.has(track.id)) byId.set(track.id, index)
    })
    if (!byId.size) return -1
    const current = state.songs.id as TrackId | undefined
    const alternatives = [...byId].filter(([id]) => id !== current)
    const remaining = alternatives.filter(([id]) => !shuffleVisited.has(id))
    const newRound = !remaining.length
    // 开新一轮时仍避开刚结束的歌；只有一首可播放时正常循环。
    const candidates = newRound ? (alternatives.length ? alternatives : [...byId]) : remaining
    // 预览不消费随机历史，真正切歌时优先使用仍在候选集中的同一首。
    const reserved = preload?.shuffle ? candidates.find(([id]) => id === preload?.id) : undefined
    const [nextId, nextIndex] = reserved ?? candidates[randomNum(0, candidates.length - 1)]
    if (advance) {
      if (newRound) shuffleVisited.clear()
      else if (current !== undefined && byId.has(current)) shuffleVisited.add(current)
      // 自动选中的歌即使加载失败，本轮也不立即重试同一个源。
      shuffleVisited.add(nextId)
    }
    return nextIndex
  }
  const offlineQueue = () =>
    state.runtimeList?.id === OFFLINE_QUEUE_ID || isOfflineTrack(state.songs)
  const nextCandidate = () => {
    if (
      preloadState.value !== 'armed' ||
      !state.musicUrl ||
      sleepTimerTrack.value === state.songs.id
    )
      return
    const queued = !offlineQueue() && playNextTracks.value.find(canPlayNext)
    const track = queued || state.runtimeList?.tracks[orderTarget(state.orderStatusVal)]
    if (!track || track.id === state.songs.id || !canPlayNext(track)) return
    return { track, key: preloadKey(track), shuffle: !queued && state.orderStatusVal === 2 }
  }

  const startPreload = (
    candidate: NonNullable<ReturnType<typeof nextCandidate>>,
    retried = false
  ) => {
    clearStandby()
    const { track, key, shuffle } = candidate
    const controller = new AbortController()
    const source = resolveTrackSource(track, settings.state.audioQuality, controller.signal).catch(
      () => null
    )
    const slot: PreloadSlot = {
      id: track.id,
      key,
      shuffle,
      controller,
      source,
      failed: false,
      retried,
      started: Date.now()
    }
    preload = slot
    void source.then((value) => {
      if (slot !== preload) return
      if (!value || value.expiresAt <= Date.now()) {
        slot.failed = true
        return
      }
      slot.ready = value
      window.$audio?.preload(
        value.url,
        () =>
          slot === preload &&
          preloadState.value === 'armed' &&
          value.expiresAt > Date.now() &&
          sleepTimerTrack.value !== state.songs.id &&
          key === preloadKey(track)
      )
    })
  }

  const armPreload = () => {
    if (selection || preloadState.value === 'blocked') return
    if (preloadState.value === 'idle') {
      preloadState.value = 'armed'
      return
    }
    // 仅在尾段对失败或过期的候选再预取一次，不打断当前曲目，不循环请求。
    const element = window.$audio?.el
    const slot = preload
    if (
      !element ||
      !slot ||
      slot.retried ||
      element.duration - element.currentTime > 20 ||
      Date.now() - slot.started < 1000
    )
      return
    if (
      !slot.failed &&
      !(slot.ready && (slot.ready.expiresAt <= Date.now() || $audio.preloadFailed()))
    )
      return
    const candidate = nextCandidate()
    if (candidate?.key === slot.key) startPreload(candidate, true)
  }

  watch(nextCandidate, (candidate) => {
    if (preloadState.value !== 'armed') return
    if (!candidate) return clearStandby()
    if (preload?.key === candidate.key) {
      preload.shuffle = candidate.shuffle
      return
    }
    startPreload(candidate)
  })

  const playRegularEnd = () => {
    if (!state.runtimeIds.length || !state.runtimeList?.tracks.length) return
    const nextIndex = orderTarget(state.orderStatusVal, true)
    if (nextIndex < 0) {
      void window.$audio?.pause()
      return
    }
    const next = state.runtimeList.tracks[nextIndex]
    if (!next) return
    // 单曲循环或只剩一首时，复用可用的当前元素，不额外请求或预载另一份。
    if (
      next.id === state.songs.id &&
      !state.playingFromPlayNext &&
      currentSourceKey === preloadKey(next) &&
      $audio.el.ended &&
      !$audio.el.error &&
      !isMusicUrlExpired()
    ) {
      $audio.reset(true)
      $audio.time = 0
      $audio.cutSongHandler()
      void $audio.play(false, true)
      reportPlay(next, state.sourceCached)
      return Promise.resolve(true)
    }
    return getMusicUrlHandler(next)
  }
  const cutRegularSong = (target: boolean) => {
    if (!state.runtimeIds.length || !state.runtimeList?.tracks.length) return
    const pendingIndex =
      selection && !selection.fromPlayNext ? state.runtimeIds.indexOf(selection.track.id) : -1
    if (!target && state.playingFromPlayNext && pendingIndex < 0) {
      // 从临时队列返回时，上一首是插播前正在听的歌。
      const anchor = state.runtimeList.tracks[state.index]
      if (anchor && canPlayNext(anchor)) return getMusicUrlHandler(anchor)
    }
    if ([0, 1, 3].includes(state.orderStatusVal)) {
      const length = state.runtimeIds.length
      if (!length) return
      let index = pendingIndex >= 0 ? pendingIndex : state.index
      for (let count = 0; count < length; count++) {
        index = (index + (target ? 1 : -1) + length) % length
        const track = state.runtimeList.tracks[index]
        if (!isLocalTrack(track) || !track.local.missing) return getMusicUrlHandler(track)
      }
      return
    }
    if (!target) {
      let i = state.lastIndexList.pop() ?? orderTarget(state.orderStatusVal)
      const previous = state.runtimeList.tracks[i]
      if (!previous || (isLocalTrack(previous) && previous.local.missing)) i = orderTarget(2)
      if (i < 0) return
      return getMusicUrlHandler(state.runtimeList!.tracks[i])
    }
    return playRegularEnd()
  }
  type PlayNextAdvance = {
    revision: number
    automaticRevision: number
    promise?: Promise<boolean | undefined>
  }
  let playNextAdvance: PlayNextAdvance | null = null
  const advanceWithPlayNext = (fallback: () => Promise<boolean | undefined> | undefined) => {
    // 保留已有临时待播；在离线列表切歌时不插入可能需要联网的曲目。
    if (offlineQueue()) return fallback()
    if (
      playNextAdvance?.revision === sourceRequestId &&
      playNextAdvance.automaticRevision === automaticPlaybackRevision &&
      playNextAdvance.promise
    )
      return playNextAdvance.promise
    if (!playNextTracks.value.length) return fallback()
    const current: PlayNextAdvance = {
      revision: sourceRequestId,
      automaticRevision: automaticPlaybackRevision
    }
    playNextAdvance = current
    const advance = async () => {
      while (playNextTracks.value.length) {
        const track = playNextTracks.value.shift()!
        if (!canPlayNext(track)) continue
        const revision = (current.revision = sourceRequestId + 1)
        const played = await getMusicUrlHandler(track, undefined, undefined, true)
        // 旧插播在另一次切歌或定时暂停后不能继续推进。
        if (revision !== sourceRequestId || current.automaticRevision !== automaticPlaybackRevision)
          return false
        if (played) return true
      }
      return fallback()
    }
    current.promise = advance().finally(() => {
      if (playNextAdvance === current) playNextAdvance = null
    })
    return current.promise
  }
  // 手动切歌仍在等首包时，旧音频的 ended 不得再次推进队列。
  const playEnd = () => (selection ? undefined : advanceWithPlayNext(playRegularEnd))
  const cutSongHandler = (target: boolean) =>
    target ? advanceWithPlayNext(() => cutRegularSong(true)) : cutRegularSong(false)
  const registerMediaSessionHandlers = () => {
    if ('mediaSession' in navigator) {
      // 播放
      navigator.mediaSession.setActionHandler('play', () => {
        $audio.play()
      })

      // 暂停
      navigator.mediaSession.setActionHandler('pause', () => {
        $audio.pause()
      })

      // 上一首
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        cutSongHandler(false)
      })

      // 下一首
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        cutSongHandler(true)
      })

      // 拖动进度条 (macOS Big Sur+ 支持)
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (typeof details.seekTime === 'number') window.$audio.time = details.seekTime
      })
    }
  }
  registerMediaSessionHandlers()
  const updateBgColor = (colors: Array<Array<string>>) => {
    state.bgColor = colors
  }
  // 获取心动歌曲列表  只支持我喜欢的列表 pid: 歌单id   id: 歌曲id
  const getIntelliganceListHandler = async () => {
    const runtimeList = state.runtimeList

    if (
      state.orderStatusVal !== 0 ||
      !runtimeList ||
      runtimeList.specialType !== 5 ||
      typeof runtimeList.id !== 'number' ||
      runtimeList.tracks.some(isLocalTrack)
    ) {
      return
    }

    const songs = state.songs
    const { data } = await getIntelliganceList(runtimeList.id, songs.id, songs.id)
    // 队列已被编辑或切换时，不能用发出请求时的结果覆盖它。
    if (state.runtimeList !== runtimeList || state.orderStatusVal !== 0) return

    const tracks = data
      .filter((item) => !!item.songInfo)
      .map((item) => {
        return item.songInfo!
      })
    const ids = tracks.map((item) => {
      return item!.id
    })
    updateTracks(tracks, ids)
  }

  return {
    state,
    restorePlayback,
    pendingPosition,
    mediaDuration,
    completePositionRestore,
    replacePositionRestore,
    savePlaybackPosition,
    persistPlayback,
    markPlaybackEnded,
    playLocalTracks,
    playOfflineTracks,
    pauseForSleepTimer,
    setPendingPlayback,
    deferQualityChange,
    armPreload,
    cancelPreload,
    removeOfflineTrackCache,
    enqueueLocalTrack,
    removeFromQueue,
    removeLocalFromQueue,
    canClearQueue,
    clearWaitingQueue,
    canUndoQueueClear,
    undoQueueClear,
    playNextTracks,
    enqueuePlayNext,
    removePlayNext,
    lyricLoading,
    updateState,
    updateCurrentItem,
    updateRuntimeList,
    playRemotePlaylist,
    getLyricHandler,
    getMusicUrlHandler,
    isMusicUrlExpired,
    refreshMusicUrl,
    orderTarget,
    playEnd,
    cutSongHandler,
    updateBgColor,
    getIntelliganceListHandler,
    updateTracks,
    reorderPlaylistTracks,
    updateSearchList
  }
})
