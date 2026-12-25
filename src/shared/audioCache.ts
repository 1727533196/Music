export const audioQualities = [
  { value: 'standard', label: '标准', description: '128 kbps' },
  { value: 'higher', label: '较高', description: '192 kbps' },
  { value: 'exhigh', label: '极高', description: '320 kbps' },
  { value: 'lossless', label: '无损', description: 'FLAC' },
  { value: 'hires', label: 'Hi-Res', description: '高解析度' }
] as const
export type AudioQuality = (typeof audioQualities)[number]['value']
export const isAudioQuality = (value: unknown): value is AudioQuality =>
  audioQualities.some((item) => item.value === value)
export interface AudioCacheKey {
  scope: string
  songId: number
  quality: AudioQuality
}
export interface AudioSource {
  url: string
  quality: AudioQuality
  duration: number
  cached: boolean
  details?: string
  coverUrl?: string
}
export interface AudioCacheStats {
  bytes: number
  count: number
  pending: number
  limit: number
}
export interface AudioCacheTrackMetadata {
  name: string
  artists: string
  album: string
}
export interface OfflineAudioEntry {
  songId: number
  quality: AudioQuality
  duration: number
  bytes: number
  used: number
  metadata?: AudioCacheTrackMetadata
  coverUrl?: string
}
export type RemoveOfflineTrackResult = 'removed' | 'missing' | 'in-use'

export interface AudioCacheAPI {
  find(key: AudioCacheKey): Promise<AudioSource | null>
  list(scope: string): Promise<OfflineAudioEntry[]>
  removeTrack(scope: string, songId: number, keepUrl?: string): Promise<RemoveOfflineTrackResult>
  prepare(
    value: AudioCacheKey & { url: string; size?: number; duration: number }
  ): Promise<AudioSource>
  details(key: AudioCacheKey, details: string): Promise<void>
  rememberTrack(
    key: AudioCacheKey,
    metadata: AudioCacheTrackMetadata,
    coverUrl?: string
  ): Promise<void>
  invalidate(key: AudioCacheKey): Promise<void>
  stats(): Promise<AudioCacheStats>
  clear(keepUrl?: string): Promise<AudioCacheStats>
}
