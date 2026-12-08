import { app, ipcMain, nativeImage, net, protocol } from 'electron'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import {
  audioQualities,
  isAudioQuality,
  type AudioCacheKey,
  type AudioCacheTrackMetadata,
  type AudioSource,
  type OfflineAudioEntry,
  type RemoveOfflineTrackResult
} from '../shared/audioCache'

const LIMIT = 2 * 1024 ** 3
const MAX_FILE = 512 * 1024 ** 2
const COVER_EDGE = 512
const COVER_BYTES = 160 * 1024
const COVER_INPUT_BYTES = 6 * 1024 ** 2
const COVER_MAX_PIXELS = 16 * 1024 ** 2
const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

interface CoverRequest {
  url: string
  hashes: string[]
}
interface Entry {
  key: AudioCacheKey
  bytes: number
  duration: number
  type: string
  used: number
  details?: string
  metadata?: AudioCacheTrackMetadata
  coverId?: string
}
interface Resource {
  hash: string
  entry: Entry
  remote?: string
  expected?: number
  artwork?: CoverRequest
}
interface Download {
  resource: Resource
  received: number
  total: number
  type: string
  done: boolean
  error?: Error
  readers: number
  generation: number
  controller: AbortController
  changed: Set<() => void>
  headers: Promise<void>
  finished: Promise<void>
}

function cleanTrackMetadata(value: unknown): AudioCacheTrackMetadata | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { name, artists, album } = value as Partial<AudioCacheTrackMetadata>
  const text = (item: unknown, max: number) =>
    typeof item === 'string'
      ? Array.from(
          item
            .slice(0, max * 4)
            .replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, ' ')
            .replace(/\s+/gu, ' ')
            .trim()
        )
          .slice(0, max)
          .join('')
      : ''
  const safeName = text(name, 160)
  return safeName
    ? { name: safeName, artists: text(artists, 240), album: text(album, 160) }
    : undefined
}

function coverRemote(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try {
    const url = new URL(value)
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username ||
      url.password ||
      url.port ||
      !['music.126.net', 'music.163.com'].some(
        (domain) => url.hostname === domain || url.hostname.endsWith('.' + domain)
      )
    )
      return undefined
    // 旧封面元数据有 HTTP 地址：只向白名单域名的 HTTPS 版本发送请求。
    url.protocol = 'https:'
    url.hash = ''
    url.searchParams.set('param', COVER_EDGE + 'y' + COVER_EDGE)
    return url.href
  } catch {
    return undefined
  }
}

function coverDimensions(bytes: Buffer): [number, number] | undefined {
  if (
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(PNG_HEADER) &&
    bytes.toString('ascii', 12, 16) === 'IHDR'
  )
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return undefined
  let offset = 2
  while (offset + 2 < bytes.length && bytes[offset++] === 0xff) {
    while (bytes[offset] === 0xff) offset++
    if (offset + 3 > bytes.length) return undefined
    const marker = bytes[offset++]
    if (marker === 0xda || marker === 0xd9) break
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) break
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 7) break
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)]
    }
    offset += length
  }
  return undefined
}

function compressCover(bytes: Buffer): Buffer | undefined {
  const dimensions = coverDimensions(bytes)
  if (
    !dimensions ||
    !dimensions[0] ||
    !dimensions[1] ||
    dimensions[0] * dimensions[1] > COVER_MAX_PIXELS ||
    Math.max(...dimensions) > 8192
  )
    return undefined
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) return undefined
  const { width, height } = image.getSize()
  const longest = Math.max(width, height)
  for (const edge of [COVER_EDGE, 384, 256]) {
    const scale = Math.min(1, edge / longest)
    const resized =
      scale === 1
        ? image
        : image.resize({
            width: Math.max(1, Math.round(width * scale)),
            height: Math.max(1, Math.round(height * scale)),
            quality: 'best'
          })
    for (const quality of [84, 70, 56]) {
      const jpeg = resized.toJPEG(quality)
      if (jpeg.length && jpeg.length <= COVER_BYTES) return jpeg
    }
  }
  return undefined
}

// 本地协议只接收随机令牌，不把任意磁盘路径暴露给渲染进程。
export function createAudioCache(
  directory: string,
  fetchAudio: typeof net.fetch = net.fetch.bind(net),
  limit = LIMIT
) {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > LIMIT) throw new Error('缓存容量无效')
  mkdirSync(directory, { recursive: true })
  const manifest = join(directory, 'index.json')
  const entries = new Map<string, Entry>()
  const resources = new Map<string, Resource>()
  const downloads = new Map<string, Download>()
  const leases = new Map<string, number>()
  const discarded = new Set<string>()
  const coverOwners = new Map<string, Set<string>>()
  const coverIdsByToken = new Map<string, string>()
  const coverTokensById = new Map<string, string>()
  const coverJobs = new Map<string, { controller: AbortController; promise: Promise<void> }>()
  let generation = 0
  const file = (hash: string, partial = false) =>
    join(directory, hash + (partial ? '.part' : '.audio'))
  const coverFile = (id: string) => join(directory, id + '.cover.jpg')
  const hasCompleteFile = (hash: string, bytes: number) => {
    try {
      const info = lstatSync(file(hash))
      return info.isFile() && info.size === bytes
    } catch {
      return false
    }
  }
  const removeFile = (path: string) => {
    try {
      rmSync(path, { force: true })
    } catch {
      /* 下次启动重试清理被占用的文件。 */
    }
  }
  const haveCover = (id: string) => {
    try {
      const info = lstatSync(coverFile(id))
      return info.isFile() && info.size > 0 && info.size <= COVER_BYTES
    } catch {
      return false
    }
  }
  const detachCover = (hash: string, id: string) => {
    const owners = coverOwners.get(id)
    if (!owners?.delete(hash) || owners.size) return
    coverOwners.delete(id)
    coverJobs.get(id)?.controller.abort()
    const token = coverTokensById.get(id)
    if (token) coverIdsByToken.delete(token)
    coverTokensById.delete(id)
    removeFile(coverFile(id))
    removeFile(coverFile(id) + '.tmp')
  }
  const attachCover = (hash: string, entry: Entry, id: string) => {
    if (entry.coverId && entry.coverId !== id) detachCover(hash, entry.coverId)
    entry.coverId = id
    let owners = coverOwners.get(id)
    if (!owners) coverOwners.set(id, (owners = new Set()))
    owners.add(hash)
  }
  const coverSource = (id?: string) => {
    if (!id || !coverOwners.has(id) || !haveCover(id)) return undefined
    let token = coverTokensById.get(id)
    if (!token) {
      token = randomBytes(24).toString('hex')
      coverTokensById.set(id, token)
      coverIdsByToken.set(token, id)
    }
    return `tinglan-audio://cover/${token}`
  }
  const valid = (key: AudioCacheKey) =>
    key &&
    typeof key.scope === 'string' &&
    key.scope.length <= 2048 &&
    Number.isSafeInteger(key.songId) &&
    key.songId > 0 &&
    isAudioQuality(key.quality)
  const hashKey = (key: AudioCacheKey) => {
    if (!valid(key)) throw new Error('缓存参数无效')
    return createHash('sha256')
      .update(JSON.stringify([key.scope, key.songId, key.quality]))
      .digest('hex')
  }
  const coverIdFor = (key: AudioCacheKey) =>
    createHash('sha256')
      .update(JSON.stringify(['album-cover', key.scope, key.songId]))
      .digest('hex')
  const coverVariants = (key: AudioCacheKey) =>
    audioQualities.map(({ value: quality }) => hashKey({ ...key, quality }))
  const connectCover = (id: string, hashes: string[]) => {
    let dirty = false
    for (const hash of hashes) {
      const entry = entries.get(hash)
      if (entry && hasCompleteFile(hash, entry.bytes)) {
        dirty ||= entry.coverId !== id
        attachCover(hash, entry, id)
      }
    }
    return dirty
  }
  const cacheCover = (id: string, url: string): Promise<void> => {
    if (!coverOwners.has(id) || haveCover(id)) return Promise.resolve()
    const active = coverJobs.get(id)
    if (active && !active.controller.signal.aborted) return active.promise
    if (coverJobs.size >= 4 && !active) return Promise.resolve()
    const controller = new AbortController()
    const job = { controller, promise: Promise.resolve() }
    coverJobs.set(id, job)
    job.promise = (async () => {
      const timeout = setTimeout(() => controller.abort(), 8000)
      const target = coverFile(id)
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        const response = await fetchAudio(url, {
          signal: controller.signal,
          redirect: 'error',
          credentials: 'omit',
          headers: { Accept: 'image/jpeg, image/png' }
        })
        reader = response.body?.getReader()
        const type = response.headers.get('content-type')?.toLowerCase().split(';')[0].trim()
        if (
          response.status !== 200 ||
          response.redirected ||
          !reader ||
          (type && !['image/jpeg', 'image/png', 'application/octet-stream'].includes(type)) ||
          Number(response.headers.get('content-length')) > COVER_INPUT_BYTES
        )
          return
        const chunks: Uint8Array[] = []
        let bytes = 0
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          bytes += value.length
          if (controller.signal.aborted || bytes > COVER_INPUT_BYTES) return
          chunks.push(value)
        }
        if (controller.signal.aborted || coverJobs.get(id) !== job || !coverOwners.has(id)) return
        const jpeg = compressCover(Buffer.concat(chunks, bytes))
        if (!jpeg) return
        writeFileSync(target + '.tmp', jpeg)
        renameSync(target + '.tmp', target)
      } catch {
        /* 封面是可选资源，不阻塞音频缓存。 */
      } finally {
        clearTimeout(timeout)
        void reader?.cancel().catch(() => {})
        if (coverJobs.get(id) === job) {
          coverJobs.delete(id)
          removeFile(target + '.tmp')
        }
      }
    })()
    return job.promise
  }
  const persist = () => {
    // scope 仅在摘要中参与匹配，索引不保存账户、服务地址或远程签名链接。
    const data = [...entries].map(([hash, entry]) => {
      const { details: _details, ...metadata } = entry
      return [hash, { ...metadata, key: { ...entry.key, scope: '' } }]
    })
    try {
      writeFileSync(manifest + '.tmp', JSON.stringify(data))
      renameSync(manifest + '.tmp', manifest)
    } catch {
      /* 索引写入失败不打断音频流，下次启动会清理未登记文件。 */
    }
  }
  const writeDetails = (hash: string, details: string) => {
    try {
      writeFileSync(file(hash) + '.json.tmp', details)
      renameSync(file(hash) + '.json.tmp', file(hash) + '.json')
    } catch {
      /* 歌词快照不可用时不影响音频缓存。 */
    }
  }
  const remove = (hash: string) => {
    const coverId = entries.get(hash)?.coverId
    entries.delete(hash)
    if (coverId) detachCover(hash, coverId)
    for (const [token, resource] of resources) if (resource.hash === hash) resources.delete(token)
    if ((leases.get(hash) || 0) > 0 || downloads.has(hash)) discarded.add(hash)
    else {
      removeFile(file(hash))
      removeFile(file(hash, true))
      removeFile(file(hash) + '.json')
      removeFile(file(hash) + '.json.tmp')
    }
  }
  const cleanup = (hash: string) => {
    if (discarded.has(hash) && !leases.get(hash) && !downloads.has(hash)) {
      removeFile(file(hash))
      removeFile(file(hash, true))
      removeFile(file(hash) + '.json')
      removeFile(file(hash) + '.json.tmp')
      discarded.delete(hash)
    }
  }
  try {
    if (existsSync(manifest) && statSync(manifest).size < 8 * 1024 ** 2) {
      for (const [hash, entry] of JSON.parse(readFileSync(manifest, 'utf8')) as [string, Entry][]) {
        if (
          /^[a-f0-9]{64}$/.test(hash) &&
          entry &&
          valid(entry.key) &&
          Number.isSafeInteger(entry.bytes) &&
          entry.bytes > 0 &&
          entry.bytes <= MAX_FILE &&
          hasCompleteFile(hash, entry.bytes)
        ) {
          const stored: Entry = {
            key: { scope: '', songId: entry.key.songId, quality: entry.key.quality },
            bytes: entry.bytes,
            duration: Number.isFinite(entry.duration) && entry.duration >= 0 ? entry.duration : 0,
            type: entry.type,
            used: Number.isFinite(entry.used) && entry.used >= 0 ? entry.used : 0,
            metadata: cleanTrackMetadata(entry.metadata)
          }
          entries.set(hash, stored)
          if (typeof entry.coverId === 'string' && /^[a-f0-9]{64}$/.test(entry.coverId))
            attachCover(hash, stored, entry.coverId)
        }
      }
    }
  } catch {
    entries.clear()
    coverOwners.clear()
  }
  // 仅清理此缓存目录中符合本模块命名规则的残片或无索引文件。
  for (const name of readdirSync(directory)) {
    if (
      /^[a-f0-9]{64}\.cover\.jpg(?:\.tmp)?$/.test(name) &&
      (name.endsWith('.tmp') || !coverOwners.has(name.slice(0, 64)))
    )
      removeFile(join(directory, name))
    if (
      /^[a-f0-9]{64}\.(part|audio(?:\.json(?:\.tmp)?)?)$/.test(name) &&
      (name.endsWith('.part') || name.endsWith('.tmp') || !entries.has(name.slice(0, 64)))
    )
      removeFile(join(directory, name))
  }
  const stats = () => ({
    bytes: [...entries.values()].reduce((sum, entry) => sum + entry.bytes, 0),
    count: entries.size,
    pending: downloads.size,
    limit
  })
  const trim = () => {
    let size = stats().bytes
    for (const [hash, entry] of [...entries].sort((a, b) => a[1].used - b[1].used)) {
      if (size <= limit) break
      if (!leases.get(hash) && !downloads.has(hash)) {
        remove(hash)
        size -= entry.bytes
      }
    }
  }
  trim()
  const source = (resource: Resource, cached: boolean, coverId: string): AudioSource => {
    const token = randomBytes(24).toString('hex')
    resources.set(token, resource)
    // 只保留最近的令牌，已开始的响应持有资源引用，不受淘汰影响。
    if (resources.size > 256) resources.delete(resources.keys().next().value!)
    const artwork = resource.entry.coverId === coverId ? coverSource(coverId) : undefined
    return {
      url: `tinglan-audio://track/${token}`,
      quality: resource.entry.key.quality,
      duration: resource.entry.duration,
      details: resource.entry.details,
      ...(artwork ? { coverUrl: artwork } : {}),
      cached
    }
  }
  const find = (key: AudioCacheKey): AudioSource | null => {
    const hash = hashKey(key),
      entry = entries.get(hash)
    if (!entry) return null
    if (!hasCompleteFile(hash, entry.bytes)) {
      remove(hash)
      persist()
      return null
    }
    entry.used = Date.now()
    if (
      !entry.details &&
      existsSync(file(hash) + '.json') &&
      statSync(file(hash) + '.json').size <= 512 * 1024
    )
      entry.details = readFileSync(file(hash) + '.json', 'utf8')
    persist()
    return source({ hash, entry }, true, coverIdFor(key))
  }
  const list = (scope: unknown): OfflineAudioEntry[] => {
    if (typeof scope !== 'string' || !scope || scope.length > 2048) return []
    const result: OfflineAudioEntry[] = []
    let changed = false
    for (const [hash, entry] of entries) {
      const { songId, quality } = entry.key
      if (hashKey({ scope, songId, quality }) !== hash) continue
      if (!hasCompleteFile(hash, entry.bytes)) {
        remove(hash)
        changed = true
        continue
      }
      const metadata = cleanTrackMetadata(entry.metadata)
      const artwork =
        entry.coverId === coverIdFor({ scope, songId, quality })
          ? coverSource(entry.coverId)
          : undefined
      result.push({
        songId,
        quality,
        duration: Number.isFinite(entry.duration) && entry.duration >= 0 ? entry.duration : 0,
        bytes: entry.bytes,
        used: entry.used,
        ...(artwork ? { coverUrl: artwork } : {}),
        ...(metadata ? { metadata } : {})
      })
    }
    if (changed) persist()
    return result.sort((a, b) => b.used - a.used)
  }
  const resourceHash = (keepUrl?: string) => {
    if (typeof keepUrl !== 'string') return undefined
    try {
      const url = new URL(keepUrl)
      if (url.protocol === 'tinglan-audio:' && url.hostname === 'track')
        return resources.get(url.pathname.slice(1))?.hash
    } catch {
      /* 当前没有本地音频。 */
    }
    return undefined
  }
  const removeTrack = (
    scope: string,
    songId: number,
    keepUrl?: string
  ): RemoveOfflineTrackResult => {
    if (
      typeof scope !== 'string' ||
      !scope.trim() ||
      scope.length > 2048 ||
      !Number.isSafeInteger(songId) ||
      songId <= 0
    )
      throw new Error('缓存参数无效')
    const hashes = audioQualities.map(({ value: quality }) => hashKey({ scope, songId, quality }))
    const keep = resourceHash(keepUrl)
    // 同一首歌的音质一起清理；只要其中一个版本还在读写，就全部保留。
    if (hashes.some((hash) => hash === keep || leases.get(hash) || downloads.has(hash)))
      return 'in-use'
    if (!hashes.some((hash) => entries.has(hash))) return 'missing'
    for (const hash of hashes) remove(hash)
    persist()
    return 'removed'
  }
  const rememberTrack = async (key: AudioCacheKey, value: unknown, coverUrl?: unknown) => {
    if (!valid(key) || !key.scope) return
    const metadata = cleanTrackMetadata(value)
    const artworkUrl = coverRemote(coverUrl)
    if (!metadata && !artworkUrl) return
    const hash = hashKey(key)
    const entry = entries.get(hash)
    const artwork = artworkUrl ? { url: artworkUrl, hashes: coverVariants(key) } : undefined
    const updateResource = (resource: Resource) => {
      if (metadata && resource.entry !== entry) resource.entry.metadata = metadata
      if (artwork) resource.artwork = artwork
    }
    const pending = downloads.get(hash)
    if (pending && !discarded.has(hash)) updateResource(pending.resource)
    for (const resource of resources.values()) if (resource.hash === hash) updateResource(resource)
    if (entry && hasCompleteFile(hash, entry.bytes)) {
      let dirty = false
      if (
        metadata &&
        (metadata.name !== entry.metadata?.name ||
          metadata.artists !== entry.metadata.artists ||
          metadata.album !== entry.metadata.album)
      ) {
        entry.metadata = metadata
        dirty = true
      }
      if (artwork) {
        const id = coverIdFor(key)
        if (connectCover(id, artwork.hashes) || dirty) persist()
        await cacheCover(id, artwork.url)
      } else if (dirty) {
        persist()
      }
    }
  }
  const prepare = (
    value: AudioCacheKey & { url: string; size?: number; duration: number }
  ): AudioSource => {
    const hit = find(value)
    if (hit) return hit
    const url = new URL(value.url)
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      !['music.126.net', 'music.163.com'].some(
        (domain) => url.hostname === domain || url.hostname.endsWith('.' + domain)
      )
    )
      return { url: value.url, quality: value.quality, duration: value.duration, cached: false }
    if ((value.size || 0) > MAX_FILE)
      return { url: value.url, quality: value.quality, duration: value.duration, cached: false }
    const hash = hashKey(value)
    const pending = downloads.get(hash)
    if (pending && !pending.error && !pending.controller.signal.aborted)
      return source(pending.resource, false, coverIdFor(value))
    const resource: Resource = {
      hash,
      remote: url.href,
      expected: value.size,
      entry: {
        key: { scope: '', songId: value.songId, quality: value.quality },
        bytes: 0,
        duration: Number(value.duration) || 0,
        type: 'application/octet-stream',
        used: Date.now(),
        coverId: coverIdFor(value)
      }
    }
    return source(resource, false, coverIdFor(value))
  }
  function start(resource: Resource): Download {
    const existing = downloads.get(resource.hash)
    if (existing) return existing
    if (downloads.size >= 2) {
      const idle = [...downloads.values()].find(
        (task) => !task.readers && !task.controller.signal.aborted
      )
      if (idle) idle.controller.abort()
      else throw new Error('音频缓存繁忙')
    }
    let ready!: () => void, rejectHeaders!: (error: Error) => void
    const task: Download = {
      resource,
      received: 0,
      total: 0,
      type: '',
      done: false,
      readers: 0,
      generation,
      controller: new AbortController(),
      changed: new Set(),
      headers: new Promise<void>((resolve, reject) => {
        ready = resolve
        rejectHeaders = reject
      }),
      finished: Promise.resolve()
    }
    const notify = () => {
      for (const wake of task.changed) wake()
      task.changed.clear()
    }
    downloads.set(resource.hash, task)
    task.finished = (async () => {
      let output: FileHandle | undefined
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        timeout = setTimeout(() => task.controller.abort(), 30_000)
        const response = await fetchAudio(resource.remote!, { signal: task.controller.signal })
        if (response.status !== 200 || !response.body) throw new Error('未获取完整音频')
        task.total = Number(response.headers.get('content-length')) || resource.expected || 0
        task.type = response.headers.get('content-type') || 'application/octet-stream'
        if (task.total > MAX_FILE || /text\/|json|html/i.test(task.type))
          throw new Error('音频响应无效')
        output = await open(file(resource.hash, true), 'w')
        ready()
        const reader = response.body.getReader()
        while (true) {
          clearTimeout(timeout)
          timeout = setTimeout(() => task.controller.abort(), 30_000)
          const { value, done } = await reader.read()
          if (done) break
          if (task.received + value.length > MAX_FILE) throw new Error('音频超过缓存上限')
          let written = 0
          while (written < value.length)
            written += (await output.write(value, written, value.length - written)).bytesWritten
          task.received += value.length
          notify()
        }
        if (
          !task.received ||
          (task.total && task.received !== task.total) ||
          (resource.expected && resource.expected !== task.received)
        )
          throw new Error('音频缓存不完整')
        await output.close()
        output = undefined
        renameSync(file(resource.hash, true), file(resource.hash))
        resource.entry.bytes = task.received
        resource.entry.type = task.type
        if (task.generation === generation && !discarded.has(resource.hash)) {
          entries.set(resource.hash, resource.entry)
          const { coverId } = resource.entry
          if (coverId) {
            attachCover(resource.hash, resource.entry, coverId)
            if (resource.artwork) connectCover(coverId, resource.artwork.hashes)
          }
          if (resource.entry.details) writeDetails(resource.hash, resource.entry.details)
          trim()
          persist()
          if (coverId && resource.artwork) void cacheCover(coverId, resource.artwork.url)
        } else discarded.add(resource.hash)
        task.done = true
      } catch (error) {
        task.error = error instanceof Error ? error : new Error(String(error))
        rejectHeaders(task.error)
        discarded.add(resource.hash)
      } finally {
        clearTimeout(timeout)
        await output?.close().catch(() => {})
        downloads.delete(resource.hash)
        notify()
        cleanup(resource.hash)
      }
    })()
    return task
  }
  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.hostname === 'cover') {
      if (request.method !== 'GET' && request.method !== 'HEAD')
        return new Response(null, { status: 404 })
      const id = coverIdsByToken.get(url.pathname.slice(1))
      if (!id || !coverOwners.has(id) || !haveCover(id)) return new Response(null, { status: 404 })
      try {
        const jpeg = readFileSync(coverFile(id))
        if (jpeg.length > COVER_BYTES || jpeg[0] !== 0xff || jpeg[1] !== 0xd8)
          return new Response(null, { status: 404 })
        return new Response(request.method === 'HEAD' ? null : new Uint8Array(jpeg), {
          headers: {
            'Content-Type': 'image/jpeg',
            'Content-Length': String(jpeg.length),
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
          }
        })
      } catch {
        return new Response(null, { status: 404 })
      }
    }
    const resource = url.hostname === 'track' ? resources.get(url.pathname.slice(1)) : undefined
    if (!resource || (request.method !== 'GET' && request.method !== 'HEAD'))
      return new Response(null, { status: 404 })
    const stored = entries.get(resource.hash)
    if (stored) {
      if (!hasCompleteFile(resource.hash, stored.bytes)) {
        remove(resource.hash)
        persist()
        return new Response(null, { status: 404 })
      }
      resource.entry = stored
    }
    resource.entry.used = Date.now()
    let task: Download | undefined
    try {
      if (!entries.has(resource.hash)) {
        if (!resource.remote || discarded.has(resource.hash))
          return new Response(null, { status: 404 })
        task = start(resource)
        await task.headers
        resource.entry = task.resource.entry
      }
      const total = task ? task.total : resource.entry.bytes
      const requestedRange = request.headers.get('range')
      const range = !total && requestedRange === 'bytes=0-' ? null : requestedRange
      const match = range?.match(/^bytes=(\d*)-(\d*)$/)
      let from = 0,
        to = total ? total - 1 : Infinity
      if (range) {
        if (!match || !total || (!match[1] && !match[2]))
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${total}` }
          })
        from = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]))
        to = match[1] && match[2] ? Math.min(Number(match[2]), total - 1) : total - 1
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to || from >= total)
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${total}` }
          })
      }
      const headers = new Headers({
        'Content-Type': task?.type || resource.entry.type,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      })
      if (Number.isFinite(to)) headers.set('Content-Length', String(to - from + 1))
      if (range) headers.set('Content-Range', `bytes ${from}-${to}/${total}`)
      if (request.method === 'HEAD')
        return new Response(null, { status: range ? 206 : 200, headers })
      const hash = resource.hash
      leases.set(hash, (leases.get(hash) || 0) + 1)
      if (task) task.readers++
      let opening: Promise<FileHandle> | undefined,
        position = from,
        closed = false
      let releasing: Promise<void> | undefined
      const release = () => {
        if (releasing) return releasing
        closed = true
        request.signal.removeEventListener('abort', aborted)
        releasing = (async () => {
          await opening?.then((handle) => handle.close()).catch(() => {})
          leases.set(hash, Math.max(0, (leases.get(hash) || 1) - 1))
          if (task) task.readers--
          cleanup(hash)
          if (stats().bytes > limit) {
            trim()
            persist()
          }
        })()
        return releasing
      }
      const aborted = () => {
        void release()
        if (task) {
          for (const wake of task.changed) wake()
          task.changed.clear()
        }
      }
      request.signal.addEventListener('abort', aborted, { once: true })
      if (request.signal.aborted) aborted()
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            if (closed) {
              controller.close()
              return
            }
            while (!closed) {
              if (task?.error) throw task.error
              const available = task ? task.received : resource.entry.bytes
              if (position > to || (position >= available && (!task || task.done))) {
                await release()
                controller.close()
                return
              }
              if (position < available) {
                opening ??= open(file(hash, !!task && !task.done), 'r').catch(() =>
                  open(file(hash), 'r')
                )
                const input = await opening
                if (closed) return
                const buffer = Buffer.alloc(
                  Math.min(128 * 1024, available - position, to - position + 1)
                )
                const { bytesRead } = await input.read(buffer, 0, buffer.length, position)
                if (!bytesRead) throw new Error('缓存文件读取失败')
                position += bytesRead
                controller.enqueue(buffer.subarray(0, bytesRead))
                return
              }
              await new Promise<void>((resolve) => {
                task!.changed.add(resolve)
                if (closed) resolve()
              })
            }
          } catch (error) {
            await release()
            controller.error(error)
          }
        },
        async cancel() {
          await release()
          if (task) {
            for (const wake of task.changed) wake()
            task.changed.clear()
          }
        }
      })
      return new Response(stream, { status: range ? 206 : 200, headers })
    } catch {
      return new Response(null, { status: 502 })
    }
  }
  return {
    find,
    list,
    removeTrack,
    prepare,
    handle,
    stats,
    rememberTrack,
    details(key: AudioCacheKey, details: string) {
      if (typeof details !== 'string' || Buffer.byteLength(details) > 512 * 1024) return
      const hash = hashKey(key),
        entry = entries.get(hash) || downloads.get(hash)?.resource.entry
      if (entry) {
        entry.details = details
        if (entries.has(hash)) writeDetails(hash, details)
      } else
        for (const resource of resources.values())
          if (resource.hash === hash) resource.entry.details = details
    },
    invalidate(key: AudioCacheKey) {
      const hash = hashKey(key)
      remove(hash)
      downloads.get(hash)?.controller.abort()
      persist()
    },
    clear(keepUrl?: string) {
      const keep = resourceHash(keepUrl)
      generation++
      for (const [token, resource] of resources) if (resource.hash !== keep) resources.delete(token)
      for (const task of downloads.values()) {
        if (task.resource.hash === keep) {
          task.generation = generation
          continue
        }
        discarded.add(task.resource.hash)
        if (!task.readers) task.controller.abort()
      }
      for (const hash of entries.keys()) if (hash !== keep) remove(hash)
      persist()
      return stats()
    }
  }
}

export function setupAudioCache() {
  const cache = createAudioCache(join(app.getPath('userData'), 'audio-cache'))
  protocol.handle('tinglan-audio', (request) => cache.handle(request))
  ipcMain.handle('audio-cache:find', (_event, key) => cache.find(key))
  ipcMain.handle('audio-cache:list', (_event, scope) => cache.list(scope))
  ipcMain.handle('audio-cache:remove-track', (_event, scope, songId, keepUrl) =>
    cache.removeTrack(scope, songId, keepUrl)
  )
  ipcMain.handle('audio-cache:prepare', (_event, value) => cache.prepare(value))
  ipcMain.handle('audio-cache:details', (_event, key, details) => cache.details(key, details))
  ipcMain.handle('audio-cache:remember-track', (_event, key, metadata, coverUrl) =>
    cache.rememberTrack(key, metadata, coverUrl)
  )
  ipcMain.handle('audio-cache:invalidate', (_event, key) => cache.invalidate(key))
  ipcMain.handle('audio-cache:stats', () => cache.stats())
  ipcMain.handle('audio-cache:clear', (_event, keepUrl) => cache.clear(keepUrl))
}
