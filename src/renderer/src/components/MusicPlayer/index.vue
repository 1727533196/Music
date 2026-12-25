<script setup lang="ts">
import { ref, shallowRef, onMounted, onBeforeUnmount, nextTick, reactive, watch } from 'vue'
import { useUserInfo } from '@/store'
import { useMusicAction } from '@/store/music'
import ProgressBar from '@/components/MusicPlayer/ProgressBar.vue'
import { isLocalTrack, type PlaybackTrack, type TrackId } from '@/utils/playbackTrack'
import DetailLeft from '@/components/MusicPlayer/DetailLeft.vue'
import DetailCenter from '@/components/MusicPlayer/DetailCenter.vue'
import DetailRight from '@/components/MusicPlayer/DetailRight.vue'
import DetailControls from '@/components/MusicPlayer/DetailControls.vue'
import { useListener } from '@/components/MusicPlayer/listener'
import usePlayList, { playListState } from '@/layout/BaseAside/usePlayList'
import '@lrc-player/core/dist/style.css'
import Player from '@lrc-player/core'
import { useFlags } from '@/store/flags'
import { reloadAudioSource } from '@/utils/musicSource'
import { message } from '@/utils/message'
import { useSettings } from '@/store/settings'
import { connectDesktopLyrics } from '@/utils/desktopLyrics'
import { watchMediaEvents } from '@/utils/mediaEvents'
import { bindFluidOutput } from '@/utils/fluidBeat'
import { createPlaybackClock, supportsPlaybackClock } from '@/utils/playbackClock'
import { playable, waitForPlayable } from '@/utils/standby'
import { playbackSeconds, sameAudioSource } from '@/utils/playbackPosition'
import { cancelSleepTimerOnTrackChange, finishSleepTimerOnTrackEnd } from '@/utils/sleepTimer'

const orderStatus = ['icon-xihuan5', 'icon-xunhuan', 'icon-suijibofang', 'icon-danquxunhuan']

export interface MusicPlayerInstanceType {
  el: HTMLAudioElement
  isPlay: boolean
  preload: typeof preload
  hasPreload: typeof hasPreload
  waitForPreload: typeof waitForPreload
  preloadFailed: typeof preloadFailed
  activatePreload: typeof activatePreload
  reset: (val: boolean) => void
  pause: typeof pause
  play: typeof play
  time: number
  oldTime: number
  transitionIsPlay: boolean
  addListener: typeof addListener
  cutSongHandler: () => void
}
interface Props {
  src: string
  ids?: TrackId[]
  songs: PlaybackTrack
}
const store = useUserInfo()
const props = defineProps<Props>()
const emit = defineEmits(['playEnd', 'cutSong'])
const isPlay = ref(false)
const firstDeck = shallowRef<HTMLAudioElement>()
const secondDeck = shallowRef<HTMLAudioElement>()
const audio = shallowRef<HTMLAudioElement>()
const standby = shallowRef<HTMLAudioElement>()
const clock = createPlaybackClock()
const unbindFluid = bindFluidOutput(() => {
  const current = audio.value
  return current && !current.paused && !current.ended ? clock.analysisOutput(current) : undefined
})
const routedDeck = new WeakMap<HTMLAudioElement, HTMLAudioElement>()
let canPrime: (() => boolean) | undefined
const music = useMusicAction()
const settings = useSettings()
const flags = useFlags()
const transitionIsPlay = ref(false)
let stopDesktopLyrics: (() => void) | undefined
const { addListener, executeListener } = useListener()
const { getPlayListDetailFn } = usePlayList()
const player = new Player({
  click
})
function click(time: number) {
  setPlaybackTime(time)
  if (!isPlay.value) {
    void play()
  }
}
function seeked() {
  applyRestoredPosition()
  if (
    timeState.stop ||
    !isPlay.value ||
    !music.state.lyric?.length ||
    music.state.lyric.notSupportedScroll
  )
    return
  player.syncIndex()
}
let pendingPlay: Promise<undefined> | null = null
let playController: AbortController | null = null
let resumeTime: number | null = null
let playbackRevision = 0

function cancelPendingPlay() {
  playbackRevision++
  playController?.abort()
  playController = null
  pendingPlay = null
}

watch(
  () => music.state.songs.id,
  (id) => {
    cancelSleepTimerOnTrackChange(id)
    cancelPendingPlay()
    resumeTime = null
    timeState.stop = true
  },
  { flush: 'sync' }
)

function clearSource(element: HTMLAudioElement) {
  element.removeAttribute('src')
  element.load()
}

function setSource(deck: typeof audio, url: string) {
  const previous = deck.value
  if (!previous || (previous.getAttribute('src') || '') === url) return
  if (!url) {
    clearSource(previous)
    return
  }
  // MediaElementSource 一旦绑定便不可撤销。第三方直链只能交给未绑定的元素。
  const routed = supportsPlaybackClock(url)
  let element = previous
  if (routed) element = routedDeck.get(previous) ?? previous
  else if (clock.routed(previous)) {
    element = new Audio()
    element.preload = 'auto'
    routedDeck.set(element, previous)
  }
  if (element !== previous) {
    element.oncanplay = previous.oncanplay
    previous.oncanplay = null
    clearSource(previous)
    deck.value = element
  }
  clock.direct(element)
  if (routed) element.crossOrigin = 'anonymous'
  else element.removeAttribute('crossorigin')
  element.src = url
}

function preload(url: string, valid?: () => boolean) {
  clock.cancel()
  canPrime = valid
  setSource(standby, url)
}

function hasPreload(url: string) {
  return !!standby.value && playable(standby.value, url)
}

function preloadFailed() {
  return !!standby.value?.error
}

function waitForPreload(url: string, signal: AbortSignal) {
  return waitForPlayable(standby.value!, url, signal)
}

function armClock() {
  const current = audio.value
  const next = standby.value
  if (!current || !next || !canPrime || !isPlay.value || timeState.stop) return
  clock.arm(
    current,
    next,
    () =>
      isPlay.value &&
      !timeState.stop &&
      current === audio.value &&
      next === standby.value &&
      !!canPrime?.() &&
      playable(next, next.getAttribute('src') || '')
  )
}

function activatePreload() {
  const previous = audio.value!
  const next = standby.value!
  canPrime = undefined
  clock.promote(previous, next)
  clearInterval(timer)
  finishTransition?.()
  player.pause()
  previous.oncanplay = null
  previous.pause()
  next.muted = previous.muted
  next.playbackRate = previous.playbackRate
  audio.value = next
  standby.value = previous
  setSource(standby, '')
  if (next.readyState >= 2) executeListener('changeSong')
}

watch(
  () => props.src,
  (src) => {
    music.mediaDuration = 0
    if (audio.value?.getAttribute('src') !== src) clock.cancel()
    setSource(audio, src)
    updateMediaDuration()
  },
  { flush: 'sync' }
)

function setPlaybackTime(time: number) {
  if (!Number.isFinite(time) || time < 0) return
  clock.cancel()
  if (audio.value) clock.direct(audio.value)
  if (music.pendingPosition) {
    music.replacePositionRestore(time)
    time = music.pendingPosition?.time ?? time
  }
  if (
    resumeTime !== null ||
    !audio.value?.readyState ||
    audio.value.currentSrc !== music.state.musicUrl
  ) {
    resumeTime = time
    music.state.currentTime = time
  }
  try {
    audio.value!.currentTime = time
  } catch (error) {
    console.error('设置time时出现了错误: ', error, ',time: ', time)
  }
}

// 恢复只负责定位，不调用 play；按歌曲和实际资源校验，过期媒体事件不能覆盖新歌。
function updateMediaDuration() {
  const element = audio.value
  if (
    element &&
    sameAudioSource(element.currentSrc, music.state.musicUrl) &&
    Number.isFinite(element.duration) &&
    element.duration > 0
  )
    music.mediaDuration = element.duration
}
function applyRestoredPosition() {
  updateMediaDuration()
  const pending = music.pendingPosition
  const element = audio.value
  if (!pending || !element) return
  timeState.stop = true
  if (
    pending.id !== props.songs.id ||
    pending.id !== music.state.songs.id ||
    !sameAudioSource(element.currentSrc, props.src) ||
    !sameAudioSource(element.currentSrc, music.state.musicUrl) ||
    element.readyState < 1
  )
    return
  const target = playbackSeconds(pending.time, element.duration)
  music.state.currentTime = target
  try {
    if (Math.abs(element.currentTime - target) > 0.05) element.currentTime = target
    if (!element.seeking && Math.abs(element.currentTime - target) <= 0.05) {
      music.completePositionRestore(pending.token)
      timeState.stop = false
      music.savePlaybackPosition()
    }
  } catch {
    /* 某些格式要等 loadeddata/canplay 才能 seek，保留目标以便下个事件重试。 */
  }
}
function captureProgress() {
  const element = audio.value
  if (
    !music.pendingPosition &&
    element &&
    !timeState.stop &&
    sameAudioSource(element.currentSrc, music.state.musicUrl) &&
    element.readyState >= 1
  ) {
    music.state.currentTime = element.ended
      ? 0
      : playbackSeconds(clock.time(element), element.duration)
  }
  music.savePlaybackPosition(!!element?.ended && !music.pendingPosition)
  music.persistPlayback()
}
watch(() => [props.songs.id, props.src, music.pendingPosition?.token], applyRestoredPosition, {
  flush: 'post'
})

function onAudioError() {
  if (isLocalTrack(music.state.songs) && !pendingPlay) {
    music.state.musicUrlExpiresAt = 0
    isPlay.value = false
    transitionIsPlay.value = false
    player.pause()
    message.error('无法读取本地音频，请检查文件是否存在或格式是否受支持')
    return
  }
  if (music.state.musicUrl.startsWith('tinglan-audio:')) {
    music.state.musicUrlExpiresAt = 0
    // 音质切换中的失败由切换流程处理，避免并发重载同一音频元素。
    if (playController && !pendingPlay) return
    const id = music.state.songs.id
    void (pendingPlay || Promise.resolve()).then(() => {
      if (
        music.state.songs.id === id &&
        (isPlay.value || !!audio.value?.oncanplay) &&
        audio.value?.error &&
        music.state.musicUrl.startsWith('tinglan-audio:')
      ) {
        resumeTime ??= audio.value.currentTime
        void play()
      }
    })
  }
}

let firstLoad = true
onMounted(() => {
  audio.value = firstDeck.value!
  standby.value = secondDeck.value!
  // 只有正在播放的元素驱动进度、错误和切歌，预加载不会提前推进歌词或队列。
  watchMediaEvents(() => audio.value, {
    timeupdate,
    loadedmetadata: () => {
      applyRestoredPosition()
      if (firstLoad) {
        firstLoad = false
        executeListener('handleFirstLoad')
      }
    },
    loadeddata: () => {
      applyRestoredPosition()
      executeListener('changeSong')
    },
    canplay: applyRestoredPosition,
    durationchange: applyRestoredPosition,
    ended: end,
    waiting: clock.cancel,
    seeking: clock.cancel,
    ratechange: clock.cancel,
    seeked,
    error: onAudioError
  })
  watchMediaEvents(() => standby.value, { canplay: armClock })
  setSource(audio, props.src)
  window.addEventListener('beforeunload', captureProgress)
  applyRestoredPosition()
  stopDesktopLyrics = connectDesktopLyrics(() => audio.value!)
  player.mount(document.querySelector('.lyric-container') as HTMLDivElement, {
    get currentTime() {
      return audio.value ? clock.time(audio.value) : 0
    },
    get seeking() {
      return audio.value?.seeking ?? false
    }
  })
})
onBeforeUnmount(() => {
  captureProgress()
  window.removeEventListener('beforeunload', captureProgress)
  stopDesktopLyrics?.()
  cancelPendingPlay()
  clearInterval(timer)
  finishTransition?.()
  music.cancelPreload()
  audio.value!.oncanplay = null
  unbindFluid()
  clock.dispose()
  setSource(audio, '')
  preload('')
  player.uninstall()
})

function play(lengthen: boolean = false, seamless = false): Promise<undefined> {
  music.setPendingPlayback(true)
  if (pendingPlay) return pendingPlay
  playController?.abort()
  playbackRevision++
  clearInterval(timer)
  finishTransition?.()
  const controller = new AbortController()
  playController = controller
  isPlay.value = true
  const task = startPlayback(lengthen, controller.signal, seamless).finally(() => {
    if (playController === controller) {
      pendingPlay = null
      playController = null
    }
  })
  pendingPlay = task
  return task
}

async function startPlayback(
  lengthen: boolean,
  signal: AbortSignal,
  seamless: boolean,
  retriedSource = false
): Promise<undefined> {
  let element = audio.value!
  const songId = music.state.songs.id
  const isCurrent = () =>
    !signal.aborted && audio.value === element && music.state.songs.id === songId
  try {
    const expired = music.isMusicUrlExpired()
    const restoring = expired || resumeTime !== null
    if (restoring) {
      resumeTime ??= music.state.load ? music.state.currentTime : element.currentTime
      timeState.stop = true
      element.oncanplay = null
      if (
        expired &&
        !(await music.refreshMusicUrl(
          signal,
          !music.state.load && !!element.error && music.state.musicUrl.startsWith('tinglan-audio:')
        ))
      )
        return
      await nextTick()
      if (signal.aborted || music.state.songs.id !== songId) return
      // 缓存回退到跨域直链时，会切换到未绑定 Web Audio 的元素。
      element = audio.value!
      await reloadAudioSource(element, () => resumeTime ?? element.currentTime, signal)
      if (!isCurrent()) return
    }
    if (music.state.load) {
      cutSongHandler()
      music.state.load = false
    }
    clock.connect(element)
    element.volume = seamless ? Math.min(1, Math.max(0, Number(store.volume) || 0)) : 0
    // 已经预启动的元素不再 play 第二次。先让本轮歌词和绑定完成切换。
    if (seamless && !element.paused && !element.ended) await nextTick()
    else await element.play()
    if (!isCurrent()) return
    resumeTime = null
    timeState.stop = false
    music.state.currentTime = clock.time(element)
    if (music.state.lyric?.length && !music.state.lyric.notSupportedScroll) {
      // 暂停期间也可能调整进度，恢复时统一按当前音频时间校准歌词。
      player.play()
    }
    transitionIsPlay.value = true
    if (!seamless) await transitionVolume(store.volume, true, lengthen)
  } catch (error) {
    if (!isCurrent()) return
    // 用户可能在预加载还没收到首包时切歌。此后才失败，也只刷新一次，不重复计入播放。
    const cacheSource = music.state.musicUrl.startsWith('tinglan-audio:')
    const failedHandoff = seamless && element.error && !isLocalTrack(music.state.songs)
    if (!retriedSource && (cacheSource || failedHandoff)) {
      resumeTime ??= element.currentTime
      try {
        if (await music.refreshMusicUrl(signal, cacheSource))
          return await startPlayback(lengthen, signal, false, true)
      } catch {
        /* 远程回退也失败时显示统一播放错误。 */
      }
      if (!isCurrent()) return
    }
    isPlay.value = false
    transitionIsPlay.value = false
    player.pause()
    element.pause()
    if (resumeTime !== null) music.state.musicUrlExpiresAt = 0
    console.error('恢复播放失败:', error)
    message.error(
      isLocalTrack(music.state.songs)
        ? '无法播放本地音频，请检查文件位置或音频格式'
        : '播放失败，请稍后重试'
    )
  }
  return undefined
}

watch(
  () => settings.state.audioQuality,
  async () => {
    if (music.deferQualityChange() || isLocalTrack(music.state.songs)) return
    if (!audio.value || !music.state.songs.id || !music.state.musicUrl) return
    clock.cancel()
    const wasPlaying = isPlay.value
    resumeTime ??= audio.value.currentTime
    cancelPendingPlay()
    finishTransition?.()
    clearInterval(timer)
    audio.value.pause()
    audio.value.oncanplay = null
    player.pause()
    transitionIsPlay.value = false
    timeState.stop = true
    const controller = new AbortController()
    playController = controller
    try {
      if (!(await music.refreshMusicUrl(controller.signal))) return
      await nextTick()
      if (controller.signal.aborted) return
      try {
        await reloadAudioSource(audio.value, () => resumeTime ?? 0, controller.signal)
      } catch (error) {
        if (controller.signal.aborted || !music.state.musicUrl.startsWith('tinglan-audio:'))
          throw error
        if (!(await music.refreshMusicUrl(controller.signal, true))) return
        await nextTick()
        if (controller.signal.aborted) return
        await reloadAudioSource(audio.value, () => resumeTime ?? 0, controller.signal)
      }
      if (controller.signal.aborted) return
      music.state.currentTime = audio.value.currentTime
      resumeTime = null
      timeState.stop = false
      if (playController === controller) playController = null
      if (wasPlaying) void play()
    } catch {
      if (!controller.signal.aborted) {
        isPlay.value = false
        music.state.musicUrlExpiresAt = 0
        message.error('切换音质失败，请重试播放')
      }
    } finally {
      if (playController === controller) playController = null
    }
  }
)

function pause(isNeed: boolean = true, lengthen: boolean = false) {
  clock.cancel()
  if (isNeed) music.setPendingPlayback(false)
  cancelPendingPlay()
  const revision = playbackRevision
  audio.value!.oncanplay = null
  const volume = store.volume
  // 是否需要更新暂停标识， 什么时候不需要，就比如切换下一首歌的时候:
  // 这个时候会先调用pause暂停上一首进行过渡，然后在调用play播放，这个时候就不需要更新暂停标识
  isNeed && (isPlay.value = false)
  if (audio.value!.ended) {
    clearInterval(timer)
    finishTransition?.()
    player.pause()
    transitionIsPlay.value = false
    return Promise.resolve(undefined)
  }
  return transitionVolume(volume, false, lengthen).then(() => {
    if (revision !== playbackRevision) return undefined
    player.pause()
    // 暂停时应该等待音量过渡完成在改变，让逐字歌词也有一个暂停过渡效果
    transitionIsPlay.value = false
    captureProgress()
    return undefined
  })
}
let timer: ReturnType<typeof setInterval>
let finishTransition: (() => void) | undefined
// 当过渡完成时会返回Promise
function transitionVolume(
  volume: number,
  target: boolean = true,
  lengthen: boolean = false
): Promise<undefined> {
  clearInterval(timer)
  finishTransition?.()
  const playVolume = lengthen ? 40 : 15
  const pauseVolume = lengthen ? 20 : 10
  return new Promise((resolve) => {
    finishTransition = () => resolve(undefined)
    if (target) {
      timer = setInterval(() => {
        const latest = Math.min(1, Math.max(0, Number(store.volume) || 0))
        audio.value!.volume = Math.min(audio.value!.volume + latest / playVolume, latest)
        if (audio.value!.volume >= latest) {
          resolve(undefined)
          clearInterval(timer)
        }
      }, 50)
      return
    }
    timer = setInterval(() => {
      audio.value!.volume = Math.max(audio.value!.volume - Math.max(volume / pauseVolume, 0.01), 0)
      if (audio.value!.volume <= 0) {
        clearInterval(timer)
        audio.value!.pause()
        audio.value!.volume = Math.min(1, Math.max(0, Number(store.volume) || 0))
        resolve(undefined)
      }
    }, 50)
  })
}

const timeState = reactive({
  stop: false,
  previousTime: 0 // 新增属性来保存旧的 currentTime
})

const timeupdate = () => {
  updateMediaDuration()
  if (music.pendingPosition) {
    applyRestoredPosition()
    if (music.pendingPosition) return
  }
  const element = audio.value
  if (
    timeState.stop ||
    !element ||
    !Number.isFinite(element.duration) ||
    !sameAudioSource(element.currentSrc, music.state.musicUrl)
  )
    return
  // 首先保证当前歌曲的缓冲。短曲、拖到末段时不再等稳定播放三秒。
  if (isPlay.value && !element.paused && !element.seeking && element.currentTime > 0) {
    if (
      element.duration - element.currentTime <= 20 ||
      (element.currentTime >= 3 && element.readyState === HTMLMediaElement.HAVE_ENOUGH_DATA)
    )
      music.armPreload()
    armClock()
  }
  timeState.previousTime = music.state.currentTime
  music.state.currentTime = element.ended
    ? 0
    : playbackSeconds(clock.time(element), element.duration)
}

const reset = (val: boolean) => {
  cancelPendingPlay()
  resumeTime = null
  music.state.currentTime = 0
  isPlay.value = val
  transitionIsPlay.value = val
  // 这里需要停止timeupdate的事件监视，因为在暂停音乐时会过渡结束（就相当于还是在播放一段时间），
  //  这样会导致进度条进度重置不及时
  timeState.stop = true // 在每次play方法时都会重置stop值
}
const end = async () => {
  // 暂停与自然结束几乎同时发生时，已经排队的 ended 事件不应重新开播。
  if (!isPlay.value) return
  const element = audio.value
  const endedCurrentTrack =
    !timeState.stop && element?.ended && sameAudioSource(element.currentSrc, props.src)
  if (!endedCurrentTrack) return
  const tail = clock.tailMs(element, standby.value!)
  if (tail > 0) {
    const revision = playbackRevision
    await new Promise((resolve) => setTimeout(resolve, tail))
    if (
      revision !== playbackRevision ||
      audio.value !== element ||
      !element.ended ||
      !isPlay.value ||
      timeState.stop
    )
      return
  }
  timeState.stop = true
  resumeTime = null
  player.pause()
  music.markPlaybackEnded()
  // 先消耗本首定时，再分派下一首、单曲循环或临时待播。
  if (finishSleepTimerOnTrackEnd(props.songs.id)) return
  if (!music.canClearQueue) {
    // 队列被清空时不会再开始下一首，播放按钮和歌词也要回到停止状态。
    cancelPendingPlay()
    clearInterval(timer)
    finishTransition?.()
    isPlay.value = false
    transitionIsPlay.value = false
  }
  emit('playEnd')
}
const setOrderHandler = () => {
  const runtimeList = music.state.runtimeList

  const newValue = (music.state.orderStatusVal + 1) % orderStatus.length

  // 如果上一次是心动模式并且当前播放的列表是”我喜欢的“，这次切换为其他，则重新获取”我喜欢的“列表,并更新进行时列表
  if (
    runtimeList?.specialType === 5 &&
    typeof runtimeList.id === 'number' &&
    music.state.orderStatusVal === 0 &&
    newValue !== 0
  ) {
    getPlayListDetailFn(runtimeList.id, '', false)
    music.updateTracks(
      playListState.playList,
      playListState.playList.map((item) => item.id)
    )
  }

  // 如果当前播放歌单不是”我喜欢的“列表，则心动模式不可用
  music.state.orderStatusVal =
    newValue === 0 && (runtimeList?.specialType !== 5 || runtimeList.tracks.some(isLocalTrack))
      ? 1
      : (newValue as typeof music.state.orderStatusVal)

  music.getIntelliganceListHandler()
}

function updateLyrics() {
  const lines = music.state.lyric
  if (!lines?.length || lines.notSupportedScroll) {
    player.pause()
    return
  }
  const type = music.state.lrcMode === 1 ? 'lrc' : 'yrc'
  let timeline = lines as Parameters<typeof player.updateAudioLrc>[0]
  const last = timeline[timeline.length - 1]
  if (type === 'yrc' && !last.duration) {
    // 逐行解析器将末句时长留为 0，渲染器却仍会跳到下一行。仅延长显示副本，
    // 给 ended 留出余量，避免改写缓存、桌面歌词或逐字动画的时间轴。
    const end = music.mediaDuration || Number(music.state.songs.dt) / 1000
    const duration = end > last.time ? end - last.time + 1 : 24 * 60 * 60
    timeline = timeline.slice()
    timeline[timeline.length - 1] = { ...last, duration }
  }
  // updateAudioLrc 会把旧 index 当作新歌词的上一行，新歌可能更短。
  player.index = 0
  player.updateAudioLrc(timeline, type)
  if (!isPlay.value || audio.value?.paused) player.pause()
}

// 直接接播时音频可能比网络歌词先到。只补上本次切歌的歌词，不重复派发切歌事件。
let waitingLyricsFor: TrackId | undefined
const cutSongHandler = () => {
  waitingLyricsFor =
    music.lyricLoading && !music.state.lyric?.length ? music.state.songs.id : undefined
  updateLyrics()
  executeListener('cutSong')
}
watch(
  () => music.state.lyric,
  (lines) => {
    if (
      !lines?.length ||
      waitingLyricsFor === undefined ||
      waitingLyricsFor !== music.state.songs.id
    )
      return
    waitingLyricsFor = undefined
    updateLyrics()
    if (!lines.notSupportedScroll && isPlay.value && !audio.value?.paused) {
      player.syncIndex()
      player.play()
    }
  },
  { flush: 'post' }
)

const exposeObj = {
  el: audio,
  preload,
  hasPreload,
  waitForPreload,
  preloadFailed,
  activatePreload,
  isPlay,
  reset,
  play,
  pause,
  transitionIsPlay,
  addListener,
  cutSongHandler
}
Object.defineProperty(exposeObj, 'time', {
  get(): number {
    return clock.time(audio.value!)
  },
  set(time: number) {
    setPlaybackTime(time)
  }
})
Object.defineProperty(exposeObj, 'oldTime', {
  get(): number {
    return timeState.previousTime
  }
})
defineExpose(exposeObj)
</script>

<template>
  <div class="bottom-container" :class="{ 'detail-player': flags.isOpenDetail }">
    <audio ref="firstDeck" class="plyr-audio" preload="auto" />
    <audio ref="secondDeck" class="plyr-audio" preload="auto" />
    <DetailControls
      v-show="flags.isOpenDetail"
      :songs="props.songs"
      :isPlay="isPlay"
      @play="play"
      @pause="pause"
      @cutSong="(val) => emit('cutSong', val)"
      @setOrderHandler="setOrderHandler"
    />
    <div v-show="!flags.isOpenDetail" class="compact-player">
      <DetailLeft :songs="props.songs" />
      <DetailCenter
        :orderStatus="orderStatus"
        :isPlay="isPlay"
        :orderStatusVal="music.state.orderStatusVal"
        @play="play"
        @pause="pause"
        @cutSong="(val) => emit('cutSong', val)"
        @setOrderHandler="setOrderHandler"
      />
      <DetailRight :currentTime="music.state.currentTime" :songs="props.songs" :audio="audio" />
    </div>
  </div>
  <div v-if="!flags.isOpenDetail" class="plan-container">
    <ProgressBar :songs="props.songs" />
  </div>
</template>

<style lang="less">
.plan-container {
  display: flex;
  align-items: center;
  height: 15px;
  position: absolute;
  top: -8.5px;
  width: 100%;
}
.el-overlay {
  .music-drawer {
    background-image: url('../../assets/defaultBg.png');
    .bgSetting();
  }
}
</style>
<style lang="less" scoped>
:deep(.el-drawer) {
  height: 100%;
}
.bottom-container {
  display: flex;
  justify-content: space-between;
  align-items: center;
  height: 100%;
  padding: 0 15px;
}
.bottom-container.detail-player {
  display: block;
  height: auto;
  padding: 0;
  backdrop-filter: none;
}
.compact-player {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 24px;
  width: 100%;
  height: 100%;
}
@media (max-width: 800px) {
  .compact-player {
    gap: 12px;
  }
}
@media (max-width: 560px) {
  :global(html:root) {
    --app-player-height: 112px;
  }
  .bottom-container:not(.detail-player) {
    padding: 8px 12px;
  }
  .compact-player {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-rows: 48px 40px;
    gap: 4px 10px;
    align-content: center;
  }
  .compact-player > :deep(.left) {
    grid-column: 1;
    grid-row: 1;
  }
  .compact-player > :deep(.center) {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .compact-player > :deep(.right) {
    grid-column: 2;
    grid-row: 1;
  }
}
</style>
