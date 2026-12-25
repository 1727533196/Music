import { getMusicDetail, getMusicUrl, type GetMusicDetailData } from '@/api/musicList'
import { useUserInfo } from '@/store'
import { useSettings } from '@/store/settings'
import {
  audioQualities,
  isAudioQuality,
  type AudioQuality,
  type AudioCacheKey,
  type AudioCacheTrackMetadata,
  type OfflineAudioEntry
} from '../../../shared/audioCache'
import { getMusicUrlExpiresAt } from './musicSource'
import type { OfflineTrack } from './playbackTrack'
import { homeCacheKey, readHomeCache } from './homeCache'

export function audioCacheScope(): string {
  const settings = useSettings()
  const user = useUserInfo()
  return JSON.stringify([settings.state.baseUrl, user.profile?.userId || 'anonymous'])
}

export function audioCacheKey(songId: number, quality: AudioQuality): AudioCacheKey {
  return { songId, quality, scope: audioCacheScope() }
}

export async function audioCacheScopeHash(scope: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function audioTrackMetadata(track: GetMusicDetailData): AudioCacheTrackMetadata {
  return {
    name: typeof track.name === 'string' ? track.name : '',
    artists:
      (Array.isArray(track.ar) &&
        track.ar
          .map((artist) => artist?.name)
          .filter(Boolean)
          .join(' / ')) ||
      (typeof track.artist === 'string' ? track.artist : ''),
    album: track.al?.name || (typeof track.album === 'string' ? track.album : '')
  }
}

export function offlineCoverUrl(value: unknown): string {
  return typeof value === 'string' && /^tinglan-audio:\/\/cover\/[a-f0-9]{32,128}$/.test(value)
    ? value
    : ''
}

const cachedQualityOrder = (preferred: AudioQuality) => [
  preferred,
  ...audioQualities
    .map(({ value }) => value)
    .reverse()
    .filter((quality) => quality !== preferred)
]

export async function listOfflineTracks(): Promise<OfflineTrack[]> {
  const cache = window.audioCache
  if (!cache?.list) return []
  const scope = audioCacheScope()
  const [server, account] = JSON.parse(scope) as [string, string | number]
  const [entries, cacheScopeHash] = await Promise.all([
    cache.list(scope),
    audioCacheScopeHash(scope)
  ])
  if (scope !== audioCacheScope()) return []

  // 旧缓存的索引只有歌曲 ID；能从同一账号现成的首页快照补上名字时，无需联网。
  const knownMetadata = new Map<number, AudioCacheTrackMetadata>()
  for (const section of ['recent', 'songs']) {
    const snapshot = readHomeCache<GetMusicDetailData[]>(
      homeCacheKey(server, String(account), section),
      (data): data is GetMusicDetailData[] => Array.isArray(data)
    )
    for (const track of snapshot?.data ?? []) {
      if (track && Number.isSafeInteger(track.id) && typeof track.name === 'string') {
        try {
          knownMetadata.set(track.id, audioTrackMetadata(track))
        } catch {
          /* 忽略不完整的历史快照。 */
        }
      }
    }
  }
  const order = cachedQualityOrder(useSettings().state.audioQuality)
  const grouped = new Map<
    number,
    {
      best: OfflineAudioEntry
      used: number
      bytes?: number
      metadata?: AudioCacheTrackMetadata
      coverUrl: string
    }
  >()
  for (const entry of entries) {
    const bytes = Number.isSafeInteger(entry.bytes) && entry.bytes > 0 ? entry.bytes : undefined
    const coverUrl = offlineCoverUrl(entry.coverUrl)
    const group = grouped.get(entry.songId)
    if (!group) {
      grouped.set(entry.songId, {
        best: entry,
        used: entry.used,
        bytes,
        metadata: entry.metadata,
        coverUrl
      })
    } else {
      if (order.indexOf(entry.quality) < order.indexOf(group.best.quality)) group.best = entry
      group.used = Math.max(group.used, entry.used)
      group.bytes =
        group.bytes !== undefined && bytes !== undefined ? group.bytes + bytes : undefined
      group.metadata ??= entry.metadata
      group.coverUrl ||= coverUrl
    }
  }
  return [...grouped.values()]
    .sort((a, b) => b.used - a.used)
    .map(({ best, bytes, metadata, coverUrl }) => {
      const info = metadata ?? knownMetadata.get(best.songId)
      const artist = info?.artists || ''
      const album = info?.album || ''
      return {
        id: best.songId,
        name: info?.name || `歌曲 #${best.songId}`,
        artist,
        album,
        ar: artist ? [{ id: 0, name: artist, alias: [], tns: [] }] : [],
        al: { id: 0, name: album, pic: 0, picUrl: coverUrl },
        dt: best.duration,
        fee: 0,
        playCount: 0,
        pop: 0,
        pc: null,
        source: 'offline-cache',
        cacheScopeHash,
        cachedQuality: best.quality,
        cachedBytes: bytes
      }
    })
}

// 旧版没有保存远程封面来源；仅用户主动补齐时才查询歌曲资料。
export async function backfillOfflineCovers(tracks: OfflineTrack[], signal?: AbortSignal) {
  const cache = window.audioCache
  if (!cache?.rememberTrack) return
  const scope = audioCacheScope()
  const isCurrent = () => !signal?.aborted && scope === audioCacheScope()
  const hash = await audioCacheScopeHash(scope)
  if (!isCurrent()) return
  const missing = new Map(
    tracks
      .filter((track) => track.cacheScopeHash === hash && !offlineCoverUrl(track.al.picUrl))
      .map((track) => [track.id, track])
  )
  const ids = [...missing.keys()]
  for (let offset = 0; offset < ids.length && isCurrent(); offset += 16) {
    const batch = ids.slice(offset, offset + 16)
    const result = await getMusicDetail(batch.join(','), {
      signal,
      silentError: true,
      timeout: 8000
    })
    if (!isCurrent()) return
    const songs = new Map(
      (Array.isArray(result.songs) ? result.songs : []).map((song) => [song.id, song])
    )
    for (let start = 0; start < batch.length && isCurrent(); start += 4) {
      await Promise.allSettled(
        batch.slice(start, start + 4).map(async (songId) => {
          const song = songs.get(songId)
          const track = missing.get(songId)
          if (!song?.al?.picUrl || !track || !isCurrent()) return
          await cache.rememberTrack(
            { scope, songId, quality: track.cachedQuality },
            audioTrackMetadata(song),
            song.al.picUrl
          )
        })
      )
    }
  }
}

export async function resolveOfflineAudioSource(track: OfflineTrack, quality: AudioQuality) {
  const cache = window.audioCache
  const scope = audioCacheScope()
  if (!cache || track.cacheScopeHash !== (await audioCacheScopeHash(scope)))
    throw new Error('离线歌曲不可用于当前账号或服务')
  for (const fallback of cachedQualityOrder(quality)) {
    if (scope !== audioCacheScope()) break
    const hit = await cache.find({ scope, songId: track.id, quality: fallback }).catch(() => null)
    if (scope === audioCacheScope() && hit?.cached && hit.url.startsWith('tinglan-audio://track/'))
      return {
        ...hit,
        coverUrl: offlineCoverUrl(hit.coverUrl),
        trial: false,
        qualityVerified: true,
        expiresAt: Number.MAX_SAFE_INTEGER
      }
  }
  throw new Error('这首歌的离线缓存已不可用，请刷新列表')
}
export async function resolveAudioSource(
  songId: number,
  quality: AudioQuality,
  bypassCache = false,
  preloadSignal?: AbortSignal
) {
  const key = audioCacheKey(songId, quality)
  if (!bypassCache) {
    const hit = await window.audioCache?.find(key).catch(() => null)
    if (hit)
      return { ...hit, trial: false, qualityVerified: true, expiresAt: Number.MAX_SAFE_INTEGER }
  } else await window.audioCache?.invalidate(key).catch(() => {})
  // 预取复用正常鉴权、缓存和音质回退，但不能在当前歌曲上弹出下一首的错误。
  preloadSignal?.throwIfAborted()
  const options = preloadSignal
    ? { signal: preloadSignal, silentError: true, timeout: 8000 }
    : undefined
  const requestedAt = Date.now()
  let { data } = await getMusicUrl(songId, quality, options)
  if (!data?.[0]?.url && quality !== 'standard')
    ({ data } = await getMusicUrl(songId, 'standard', options))
  preloadSignal?.throwIfAborted()
  const value = data?.[0]
  if (!value?.url) throw new Error('当前歌曲暂无可播放的音频链接')
  const actual = isAudioQuality(value.level) ? value.level : quality
  const qualityVerified = isAudioQuality(value.level)
  const expiresAt = getMusicUrlExpiresAt(value.expi, requestedAt)
  const fallback = { url: value.url, quality: actual, duration: value.time, cached: false }
  // 试听片段不作为完整歌曲缓存。播放地址仅由现有接口获取。
  const trial = value.freeTrialInfo != null && value.freeTrialInfo !== 'null'
  const source =
    !bypassCache && !trial && qualityVerified && window.audioCache
      ? await window.audioCache
          .prepare({
            ...key,
            quality: actual,
            url: value.url,
            size: value.size,
            duration: value.time
          })
          .catch(() => fallback)
      : fallback
  return {
    ...source,
    qualityVerified,
    trial,
    expiresAt: source.url.startsWith('tinglan-audio:') ? Number.MAX_SAFE_INTEGER : expiresAt
  }
}
