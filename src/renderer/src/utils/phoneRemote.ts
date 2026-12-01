import { watch } from 'vue'
import {
  getMusicDetail,
  getPlayListDetail,
  getUserPlayList,
  type GetMusicDetailData,
  type PlayList
} from '@/api/musicList'
import { useUserInfo } from '@/store'
import { useMusicAction } from '@/store/music'
import { isLocalTrack, type PlaybackTrack } from '@/utils/playbackTrack'
import { sameAudioSource } from '@/utils/playbackPosition'
import type {
  RemoteClock,
  RemoteCommand,
  RemotePlaylist,
  RemoteResult,
  RemoteState,
  RemoteTrack
} from '../../../shared/phoneRemote'

const fail = (message: string): RemoteResult => ({ ok: false, message })
const ok: RemoteResult = { ok: true }
const maxPlaylistTracks = 20_000
const visibleRemoteTracks = 5_000

function artwork(value?: string, size = '96y96'): string {
  try {
    const url = new URL(value || '')
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !/(^|\.)music\.126\.net$/i.test(url.hostname)
    )
      return ''
    // 只向手机提供公开 CDN 封面，移除凭据、来源参数以及本地资源地址。
    return `https://${url.hostname}${url.pathname}?param=${size}`
  } catch {
    return ''
  }
}

const text = (value: string | undefined, fallback: string) => value?.slice(0, 240) || fallback
const seconds = (value: number) => (Number.isFinite(value) ? Math.max(0, value) : 0)
function showTrack(track: PlaybackTrack, coverSize?: string): RemoteTrack {
  return {
    id: String(track.id),
    title: text(track.name, '未知歌曲'),
    artist: text(track.ar?.map((artist) => artist.name).join(' / '), '未知歌手'),
    artwork: artwork(track.al?.picUrl, coverSize),
    duration: seconds(track.dt / 1000)
  }
}

function showPlaylist(playlist: PlayList): RemotePlaylist {
  return {
    id: String(playlist.id),
    title: text(playlist.name, '未命名歌单'),
    artwork: artwork(playlist.coverImgUrl),
    count: playlist.trackCount
  }
}

export function connectPhoneRemote(): (() => void) | undefined {
  const api = window.phoneRemote
  if (!api) return
  const music = useMusicAction()
  const user = useUserInfo()
  const player = window.$audio
  const media = player.el
  const queueTracks = () =>
    (music.state.runtimeList?.tracks ?? []).filter(
      (track) => !isLocalTrack(track) || !track.local.missing
    )
  const clock = (): RemoteClock => ({
    currentId: music.state.songs.id ? String(music.state.songs.id) : null,
    playing: !!music.state.musicUrl && !media.paused && !media.ended,
    position: seconds(music.state.currentTime),
    duration: seconds(music.mediaDuration) || seconds(music.state.songs.dt / 1000)
  })
  let queueRevision = 0
  let queueId = 'queue-0'
  let running = false
  let live = true
  let attached = 0
  let generation = 0
  let seenStatus = false
  let lastTick = 0

  const publishState = () => {
    if (!running) return
    const timing = clock()
    const tracks = queueTracks()
    const currentIndex = tracks.findIndex((track) => String(track.id) === timing.currentId)
    const start = Math.max(0, currentIndex - visibleRemoteTracks + 1)
    const state: RemoteState = {
      ...timing,
      canPlay: !!music.state.musicUrl,
      current: timing.currentId ? showTrack(music.state.songs, '512y512') : null,
      queueId,
      queueTitle: text(music.state.runtimeList?.name, '待播队列'),
      queue: tracks.slice(start, start + visibleRemoteTracks).map((track) => showTrack(track))
    }
    api.publish({ type: 'state', state })
  }
  const publishClock = () => {
    if (!running) return
    lastTick = Date.now()
    api.publish({ type: 'clock', clock: clock() })
  }
  const stopQueue = watch(
    () => [music.state.runtimeList, music.state.runtimeList?.tracks, music.state.runtimeIds],
    () => {
      queueId = `queue-${++queueRevision}`
      publishState()
    },
    { flush: 'post' }
  )
  const stopTrack = watch(
    () => [music.state.songs, music.state.songs.dt, music.state.musicUrl, player.isPlay],
    publishState,
    { flush: 'post' }
  )
  const events = ['playing', 'pause', 'seeked', 'ended', 'loadedmetadata']
  events.forEach((name) => media.addEventListener(name, publishClock))
  const onTime = () => {
    if (Date.now() - lastTick >= 1500) publishClock()
  }
  media.addEventListener('timeupdate', onTime)

  function onStatus(status: { running: boolean; connected: number }) {
    if ((!status.running && running) || (attached > 0 && status.connected === 0)) generation++
    const initial = !running && status.running
    running = status.running
    attached = status.connected
    if (initial) publishState()
  }
  const offStatus = api.onStatus((status) => {
    seenStatus = true
    onStatus(status)
  })
  void api
    .status()
    .then((status) => {
      if (live && !seenStatus) onStatus(status)
    })
    .catch(() => {})

  const run = async (command: RemoteCommand, allowed: () => boolean): Promise<RemoteResult> => {
    if (!allowed()) return fail('手机遥控已断开。')
    if (command.action === 'pause') {
      if (music.state.musicUrl) await player.pause()
      return ok
    }
    if (command.action === 'play') {
      if (!music.state.musicUrl) return fail('请先选择要播放的歌曲。')
      if (media.paused) await player.play()
      return !media.paused ? ok : fail('暂时无法继续播放。')
    }
    if (command.action === 'seek') {
      if (String(music.state.songs.id) !== command.trackId)
        return fail('当前歌曲已切换，请重新拖动。')
      const duration = seconds(music.mediaDuration)
      if (!duration || !sameAudioSource(media.currentSrc, music.state.musicUrl))
        return fail('音频还未加载好，请稍后再拖动。')
      const target = Math.min(duration, command.position)
      player.time = target
      if (Math.abs(player.time - target) > 0.5) return fail('暂时无法定位到该进度。')
      music.state.currentTime = player.time
      publishClock()
      if (media.paused) await player.play()
      return ok
    }
    if (command.action === 'previous' || command.action === 'next') {
      if (!queueTracks().length) return fail('当前队列没有可播放的歌曲。')
      return (await music.cutSongHandler(command.action === 'next')) ? ok : fail('暂时无法切歌。')
    }
    if (command.action === 'playTrack') {
      if (queueId !== command.queueId) {
        publishState()
        return fail('待播队列已更新，请重新选择。')
      }
      const track = queueTracks().find((entry) => String(entry.id) === command.trackId)
      if (!track) return fail('这首歌已不在待播队列中。')
      return (await music.getMusicUrlHandler(track)) ? ok : fail('暂时无法播放这首歌。')
    }
    const uid = user.profile?.userId
    if (!user.isLogin || !uid) return fail('请先在电脑上的 Tinglan 登录，以查看个人歌单。')
    const sameAccount = () => allowed() && user.isLogin && user.profile?.userId === uid
    if (command.action === 'listPlaylists') {
      let lists = user.userPlayListInfo
      try {
        const response = await getUserPlayList(uid)
        if (!sameAccount()) return fail('电脑的登录状态已变更。')
        if (Array.isArray(response.playlist)) lists = response.playlist
      } catch {
        if (!lists.length) return fail('加载歌单失败，请检查电脑网络。')
      }
      if (!sameAccount()) return fail('电脑的登录状态已变更。')
      user.updateUserPlayList(lists)
      return { ok: true, playlists: lists.map(showPlaylist) }
    }
    if (command.action !== 'getPlaylist' && command.action !== 'playPlaylist')
      return fail('不支持这项操作。')
    const known = user.userPlayListInfo.find((value) => String(value.id) === command.playlistId)
    if (!known) return fail('请重新打开歌单列表。')
    const { playlist } = await getPlayListDetail(known.id)
    const ids = playlist.trackIds.map(({ id }) => id)
    if (ids.length > maxPlaylistTracks) return fail('歌单太大，请在电脑上打开。')
    const tracksById = new Map<number, GetMusicDetailData>()
    for (let offset = 0; offset < ids.length; offset += 500) {
      if (!sameAccount()) return fail('电脑的登录状态已变更。')
      const { songs } = await getMusicDetail(ids.slice(offset, offset + 500).join(','))
      songs.forEach((song) => tracksById.set(song.id, song))
    }
    if (!sameAccount()) return fail('电脑的登录状态已变更。')
    const tracks = ids
      .map((id) => tracksById.get(id))
      .filter((song): song is GetMusicDetailData => !!song)
    if (command.action === 'getPlaylist') {
      return {
        ok: true,
        playlist: {
          ...showPlaylist(playlist),
          count: tracks.length,
          tracks: tracks.slice(0, visibleRemoteTracks).map((track) => showTrack(track))
        }
      }
    }
    const selected = command.trackId
      ? tracks.find((value) => String(value.id) === command.trackId)
      : tracks[0]
    if (!selected) return fail('这首歌已不在歌单中，或歌单为空。')
    return (await music.playRemotePlaylist(
      { ...playlist, tracks, trackCount: tracks.length },
      selected,
      sameAccount
    ))
      ? ok
      : fail('未能切换歌单，当前队列未替换。')
  }

  const offCommand = api.onCommand(({ id, command }) => {
    const version = generation
    const allowed = () => live && running && attached > 0 && version === generation
    void run(command, allowed)
      .then((result) => {
        publishState()
        api.complete(id, result)
      })
      .catch(() => {
        api.complete(id, fail('操作未完成，请检查电脑上的播放器或网络。'))
      })
  })

  return () => {
    live = false
    stopQueue()
    stopTrack()
    offStatus()
    offCommand()
    events.forEach((name) => media.removeEventListener(name, publishClock))
    media.removeEventListener('timeupdate', onTime)
  }
}
