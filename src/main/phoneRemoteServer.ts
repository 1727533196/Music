import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { isIPv4 } from 'node:net'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import type {
  RemoteCommand,
  RemoteNetwork,
  RemoteResult,
  RemoteServerMessage,
  RemoteServiceStatus,
  RemoteStartIssue,
  RemoteState
} from '../shared/phoneRemote'

const INVITE_TTL = 2 * 60_000
const DAY = 24 * 60 * 60_000
const SESSION_TTL = 90 * DAY
const MAX_SESSIONS = 4
const MAX_PENDING = 8
const MAX_BODY = 4096
const MAX_BUFFERED = 2 * 1024 * 1024
const CODE = /^[A-Za-z0-9_-]{43}$/
const MANUAL_CODE = /^\d{6}$/
const MAX_MANUAL_ATTEMPTS = 5
const REQUEST_ID = /^[A-Za-z0-9_-]{1,80}$/
const CONTENT_TYPES: Record<string, string> = {
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf'
}

type Update = Extract<RemoteServerMessage, { type: 'clock' | 'state' }>
type ManifestEntry = {
  src?: string
  file: string
  imports?: string[]
  dynamicImports?: string[]
  css?: string[]
  assets?: string[]
}
type Asset = { body: Buffer; contentType: string }
type Invite = { code: string; manualCode: string; manualAttempts: number; expires: number }
type Session = {
  expires: number
  socket?: WebSocket
  requests: Map<string, true | RemoteResult>
  recent: number[]
}
type Context = {
  listener: Server
  wss: WebSocketServer
  assets: Map<string, Asset>
  origin: string
  host: string
  invite?: Invite
  pairing: boolean
  sessions: Map<string, Session>
  pending: number
  chain: Promise<void>
  waitingPongs: WeakSet<WebSocket>
  timer?: ReturnType<typeof setInterval>
}

interface ServerOptions {
  assetRoot: string
  manifestPath?: string
  port?: number
  storage?: string
  onStatus: (status: RemoteServiceStatus) => void
  confirmPair: () => Promise<boolean>
  command: (command: RemoteCommand) => Promise<RemoteResult>
}

function privateIPv4(address: string): boolean {
  if (!isIPv4(address)) return false
  const [a, b] = address.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export function phoneRemoteNetworks(): RemoteNetwork[] {
  return Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? [])
      .filter(
        ({ internal, family, address }) => !internal && family === 'IPv4' && privateIPv4(address)
      )
      .map(({ address }) => ({ name, address }))
  )
}

function hash(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

function inside(root: string, file: string): boolean {
  const rel = relative(root, file)
  return !!rel && !isAbsolute(rel) && !rel.split(/[\\/]/).includes('..')
}

class RemoteStartFailure extends Error {
  constructor(
    readonly issue: RemoteStartIssue,
    message: string
  ) {
    super(message)
  }
}

function identifyStartIssue(error: unknown): RemoteStartIssue {
  if (error instanceof RemoteStartFailure) return error.issue
  if (record(error)) {
    if (error.code === 'EADDRINUSE') return 'port-in-use'
    if (error.code === 'EADDRNOTAVAIL') return 'network-unavailable'
    if (error.code === 'EACCES' || error.code === 'EPERM') return 'port-permission'
  }
  return 'start-failed'
}

// The manifest is built with the application, not supplied by a client. In particular the
// desktop HTML, assets reachable only from desktop entries, and arbitrary paths are never routed.
async function loadAssets(root: string, manifestPath: string): Promise<Map<string, Asset>> {
  try {
    const assetRoot = await realpath(root)
    const manifestFile = await realpath(resolve(assetRoot, manifestPath))
    if (!inside(assetRoot, manifestFile)) throw new Error('Invalid manifest location')
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as Record<
      string,
      ManifestEntry
    >
    const entryKey = Object.keys(manifest).find(
      (key) => key === 'remote.html' || manifest[key].src === 'remote.html'
    )
    if (!entryKey) throw new Error('Missing remote entry')
    const files = new Set<string>()
    const visited = new Set<string>()
    const walk = (key: string): void => {
      if (visited.has(key)) return
      const entry = Object.hasOwn(manifest, key) ? manifest[key] : undefined
      if (!entry) throw new Error('Missing remote dependency')
      visited.add(key)
      for (const file of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])])
        files.add(file)
      for (const dependency of [...(entry.imports ?? []), ...(entry.dynamicImports ?? [])])
        walk(dependency)
    }
    walk(entryKey)

    const filesWithHtml = ['remote.html', ...files]
    const assets = new Map<string, Asset>()
    await Promise.all(
      filesWithHtml.map(async (file) => {
        const contentType =
          file === 'remote.html'
            ? 'text/html; charset=utf-8'
            : CONTENT_TYPES[file.split('.').at(-1)?.toLowerCase() ?? '']
        // Reject nested/parent and hidden paths: this renderer produces flat Vite asset output.
        if ((!/^assets\/[^/.][^/\\]*$/.test(file) && file !== 'remote.html') || !contentType) {
          throw new Error('Invalid remote asset')
        }
        const assetFile = await realpath(resolve(assetRoot, file))
        if (!inside(assetRoot, assetFile)) throw new Error('Invalid remote asset location')
        const body = await readFile(assetFile)
        assets.set(`/${file.split('/').map(encodeURIComponent).join('/')}`, { body, contentType })
      })
    )
    return assets
  } catch {
    throw new RemoteStartFailure('assets-unavailable', '手机遥控网页未构建或资源不完整。')
  }
}

function json(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed || res.writableEnded) return
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(value))
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('Request body too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function usableId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 240) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return false
  }
  return true
}

function validatedCommand(value: unknown): RemoteCommand | undefined {
  if (!record(value)) return undefined
  const { action, queueId, trackId, playlistId, position } = value
  switch (action) {
    case 'play':
    case 'pause':
    case 'previous':
    case 'next':
    case 'listPlaylists':
      return { action }
    case 'seek':
      if (
        usableId(trackId) &&
        typeof position === 'number' &&
        Number.isFinite(position) &&
        position >= 0
      )
        return { action, trackId, position }
      break
    case 'playTrack':
      if (usableId(queueId) && usableId(trackId)) return { action, queueId, trackId }
      break
    case 'getPlaylist':
      if (usableId(playlistId)) return { action, playlistId }
      break
    case 'playPlaylist':
      if (usableId(playlistId) && (trackId === undefined || usableId(trackId))) {
        return { action, playlistId, trackId }
      }
      break
  }
  return undefined
}

export class PhoneRemoteServer {
  private context?: Context
  private starting?: AbortController
  private state: RemoteState | null = null
  private startError?: RemoteStartIssue
  private address = ''
  private devices = new Map<string, number>()

  constructor(private readonly options: ServerOptions) {
    if (!options.storage) return
    try {
      const value: unknown = JSON.parse(readFileSync(options.storage, 'utf8'))
      if (!record(value) || value.version !== 1) return
      if (typeof value.address === 'string' && privateIPv4(value.address))
        this.address = value.address
      if (record(value.devices)) {
        const now = Date.now()
        for (const [key, expiry] of Object.entries(value.devices)) {
          if (this.devices.size >= MAX_SESSIONS) break
          if (
            /^[a-f0-9]{64}$/.test(key) &&
            typeof expiry === 'number' &&
            expiry > now &&
            expiry <= now + SESSION_TTL
          )
            this.devices.set(key, expiry)
        }
      }
    } catch {
      // Missing or corrupt state never enables the LAN service or authorizes a device.
    }
  }

  private save(address: string, devices: Map<string, number>): void {
    const path = this.options.storage
    if (path) {
      mkdirSync(dirname(path), { recursive: true })
      const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`
      try {
        writeFileSync(
          temporary,
          JSON.stringify({ version: 1, address, devices: Object.fromEntries(devices) }),
          {
            mode: 0o600,
            flag: 'wx'
          }
        )
        renameSync(temporary, path)
      } finally {
        try {
          rmSync(temporary, { force: true })
        } catch {
          /* No credentials are stored in cleartext. */
        }
      }
    }
    this.address = address
    this.devices = devices
  }

  async restore(): Promise<void> {
    if (this.address && !this.context && !this.starting) await this.start(this.address)
  }

  disable(): RemoteServiceStatus {
    this.save('', this.devices)
    return this.stop()
  }

  status(): RemoteServiceStatus {
    const context = this.context
    const running = !!context?.origin
    const invite = context?.invite
    const currentInvite = invite && invite.expires > Date.now() ? invite : undefined
    return {
      enabled: !!this.address,
      running,
      url: running ? `${context.origin}/` : '',
      inviteUrl: running && currentInvite ? `${context.origin}/#pair=${currentInvite.code}` : '',
      inviteCode:
        running && currentInvite && currentInvite.manualAttempts < MAX_MANUAL_ATTEMPTS
          ? currentInvite.manualCode
          : '',
      inviteExpiresAt: currentInvite?.expires ?? 0,
      startError: this.startError,
      remembered: [...this.devices.values()].filter((expires) => expires > Date.now()).length,
      connected: context
        ? [...context.sessions.values()].filter((session) => session.socket).length
        : 0
    }
  }

  private report(): RemoteServiceStatus {
    const status = this.status()
    this.options.onStatus(status)
    return status
  }

  async start(address: string): Promise<RemoteServiceStatus> {
    if (this.context?.origin) return this.status()
    if (this.starting) throw new Error('手机遥控正在启动，请稍后。')
    if (!phoneRemoteNetworks().some((network) => network.address === address)) {
      this.stop('network-unavailable')
      throw new RemoteStartFailure('network-unavailable', '所选局域网地址不可用，请重新选择。')
    }
    const start = new AbortController()
    this.starting = start
    try {
      const assets = await loadAssets(
        this.options.assetRoot,
        this.options.manifestPath ?? '.vite/manifest.json'
      )
      if (start.signal.aborted) return this.status()

      const listener = createServer({
        requestTimeout: 15_000,
        keepAliveTimeout: 3000
      })
      listener.headersTimeout = 8_000
      listener.maxConnections = 32
      listener.maxHeadersCount = 32
      const wss = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_BODY,
        perMessageDeflate: false
      })
      const context: Context = {
        listener,
        wss,
        assets,
        origin: '',
        host: '',
        pairing: false,
        sessions: new Map(
          [...this.devices]
            .filter(([, expires]) => expires > Date.now())
            .map(([key, expires]) => [key, { expires, requests: new Map(), recent: [] }])
        ),
        pending: 0,
        chain: Promise.resolve(),
        waitingPongs: new WeakSet()
      }
      this.context = context
      listener.on('request', (req, res) => void this.handleRequest(context, req, res))
      listener.on('upgrade', (req, connection, head) => {
        if (
          !this.validHost(context, req) ||
          req.url !== '/api/live' ||
          req.headers.origin !== context.origin ||
          wss.clients.size >= 12
        ) {
          connection.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        connection.on('error', () => connection.destroy())
        wss.handleUpgrade(req, connection, head, (socket) => this.socketConnected(context, socket))
      })
      wss.on('error', () => {
        if (this.context === context) this.stop()
      })

      await new Promise<void>((done, failed) => {
        listener.once('error', failed)
        start.signal.addEventListener('abort', () => failed(new Error('手机遥控启动已取消。')), {
          once: true
        })
        listener.listen(
          { host: address, port: this.options.port ?? 0, signal: start.signal },
          () => {
            listener.removeListener('error', failed)
            listener.on('error', () => {
              if (this.context === context) this.stop()
            })
            done()
          }
        )
      })
      if (this.context !== context || start.signal.aborted) return this.status()
      const bound = listener.address()
      if (!bound || typeof bound === 'string') throw new Error('无法启动局域网监听。')
      if (address !== this.address) {
        try {
          this.save(address, this.devices)
        } catch {
          throw new RemoteStartFailure('settings-unwritable', '无法保存手机遥控设置。')
        }
      }
      this.startError = undefined
      context.host = `${address}:${bound.port}`
      context.origin = `http://${context.host}`
      context.timer = setInterval(() => this.sweep(context), 15_000)
      context.timer.unref()
      return this.regenerate()
    } catch (error) {
      if (this.starting === start) this.stop(identifyStartIssue(error))
      throw error
    } finally {
      if (this.starting === start) this.starting = undefined
    }
  }

  stop(startError?: RemoteStartIssue): RemoteServiceStatus {
    const context = this.context
    this.context = undefined
    this.state = null
    this.startError = startError
    this.starting?.abort()
    this.starting = undefined
    if (context) {
      if (context.timer) clearInterval(context.timer)
      context.sessions.clear()
      context.invite = undefined
      for (const socket of context.wss.clients) {
        socket.close(1001, 'Remote temporarily offline')
        setTimeout(() => socket.terminate(), 500).unref()
      }
      context.wss.close()
      context.listener.close()
      context.listener.closeAllConnections()
    }
    return this.report()
  }

  regenerate(): RemoteServiceStatus {
    if (this.context?.origin) {
      this.context.invite = {
        code: randomBytes(32).toString('base64url'),
        manualCode: String(randomInt(1_000_000)).padStart(6, '0'),
        manualAttempts: 0,
        expires: Date.now() + INVITE_TTL
      }
    }
    return this.report()
  }

  disconnect(): RemoteServiceStatus {
    this.save(this.address, new Map())
    const context = this.context
    if (context) {
      for (const session of context.sessions.values()) session.socket?.close(4403, 'Revoked')
      context.sessions.clear()
      context.invite = undefined
    }
    return this.report()
  }

  publish(message: Update): void {
    if (message.type === 'state') this.state = message.state
    else if (this.state && this.state.currentId === message.clock.currentId) {
      this.state = { ...this.state, ...message.clock }
    } else return
    if (this.context) {
      const payload = JSON.stringify(message)
      for (const session of this.context.sessions.values()) {
        if (session.expires > Date.now() && session.socket) this.send(session.socket, payload)
      }
    }
  }

  private validHost(context: Context, req: IncomingMessage): boolean {
    return (
      this.context === context &&
      !!context.origin &&
      req.headers.host === context.host &&
      privateIPv4(req.socket.remoteAddress ?? '')
    )
  }

  private async handleRequest(
    context: Context,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self'; connect-src 'self' ws://${context.host}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
    )
    if (!this.validHost(context, req)) return json(res, 403, { message: '连接地址无效。' })
    if (req.method === 'POST' && req.url === '/api/pair') {
      if (
        req.headers.origin !== context.origin ||
        req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json'
      ) {
        return json(res, 403, { message: '只允许从 Tinglan 遥控网页配对。' })
      }
      await this.pair(context, req, res)
      return
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const asset = context.assets.get(req.url === '/' ? '/remote.html' : req.url ?? '')
      if (asset) {
        res.setHeader('Content-Type', asset.contentType)
        res.setHeader('Content-Length', asset.body.length)
        res.end(req.method === 'HEAD' ? undefined : asset.body)
        return
      }
    }
    json(res, 404, { message: '页面不存在。' })
  }

  private async pair(context: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown
    try {
      body = await readBody(req)
    } catch {
      return json(res, 400, { message: '配对请求格式无效。' })
    }
    const invite = context.invite
    if (
      this.context !== context ||
      !invite ||
      invite.expires <= Date.now() ||
      !record(body) ||
      typeof body.code !== 'string'
    ) {
      return json(res, 403, { message: '配对码无效或已过期，请在电脑上重新生成。' })
    }
    if (context.pairing) return json(res, 409, { message: '已有配对请求，请先在电脑上处理。' })
    const { code } = body
    if (MANUAL_CODE.test(code)) {
      // Budget is shared by every client for this invite; refreshing the phone cannot reset it.
      if (invite.manualAttempts >= MAX_MANUAL_ATTEMPTS) {
        return json(res, 429, { message: '配对码尝试次数过多，请在电脑上重新生成。' })
      }
      if (!timingSafeEqual(Buffer.from(code), Buffer.from(invite.manualCode))) {
        if (++invite.manualAttempts === MAX_MANUAL_ATTEMPTS) this.report()
        return json(res, 403, { message: '配对码不正确，请核对电脑上显示的号码。' })
      }
    } else if (!CODE.test(code) || !timingSafeEqual(Buffer.from(code), Buffer.from(invite.code))) {
      return json(res, 403, { message: '配对码无效或已过期，请在电脑上重新生成。' })
    }
    if (res.destroyed) return
    if (
      [...context.sessions.values()].filter((session) => session.expires > Date.now()).length >=
      MAX_SESSIONS
    )
      return json(res, 409, { message: '已达到设备上限，请在电脑上断开旧设备。' })
    context.pairing = true
    let approved = false
    try {
      approved = await this.options.confirmPair()
    } catch {
      // An unavailable desktop or a closed confirmation dialog is not approval.
    } finally {
      context.pairing = false
    }
    if (this.context !== context || context.invite !== invite || invite.expires <= Date.now()) {
      return json(res, 403, { message: '配对请求已失效，请在电脑上重新生成后再试。' })
    }
    context.invite = undefined
    this.report()
    if (!approved || res.destroyed) return json(res, 403, { message: '电脑未允许此次配对。' })
    const token = randomBytes(32).toString('base64url')
    const key = hash(token)
    const now = Date.now()
    const expires = now + SESSION_TTL
    const devices = new Map([...this.devices].filter(([, expiry]) => expiry > now))
    devices.set(key, expires)
    try {
      this.save(this.address, devices)
    } catch {
      return json(res, 500, { message: '电脑无法保存配对，请检查应用数据目录后重试。' })
    }
    context.sessions.set(key, {
      expires,
      requests: new Map(),
      recent: []
    })
    this.report()
    json(res, 200, { token })
  }

  private socketConnected(context: Context, socket: WebSocket): void {
    let session: Session | undefined
    const deadline = setTimeout(() => socket.close(4401, 'Authentication required'), 5000)
    socket.on('error', () => socket.terminate())
    socket.on('pong', () => context.waitingPongs.delete(socket))
    socket.on('close', () => {
      clearTimeout(deadline)
      if (session?.socket === socket) {
        session.socket = undefined
        if (this.context === context) this.report()
      }
    })
    socket.on('message', (data, binary) => {
      let message: unknown
      try {
        if (binary) throw new Error('Expected text message')
        message = JSON.parse(data.toString())
      } catch {
        socket.close(1007, 'Invalid message')
        return
      }
      if (!session) {
        let key = ''
        if (
          record(message) &&
          message.type === 'auth' &&
          typeof message.token === 'string' &&
          CODE.test(message.token)
        ) {
          key = hash(message.token)
          session = context.sessions.get(key)
        }
        if (this.context !== context || !session || session.expires <= Date.now()) {
          socket.close(4401, 'Authentication required')
          return
        }
        clearTimeout(deadline)
        const expires = Date.now() + SESSION_TTL
        if (session.expires <= expires - DAY) {
          try {
            this.save(this.address, new Map(this.devices).set(key, expires))
            session.expires = expires
          } catch {
            /* Keep the original expiry if renewal could not be saved. */
          }
        }
        session.socket?.close(4409, 'Reconnected in another tab')
        session.socket = socket
        this.report()
        this.send(socket, { type: 'state', state: this.state })
        return
      }
      if (session.expires <= Date.now()) {
        socket.close(4401, 'Session expired')
        return
      }
      if (
        this.context !== context ||
        session.socket !== socket ||
        socket.readyState !== WebSocket.OPEN
      )
        return
      if (
        !record(message) ||
        message.type !== 'command' ||
        typeof message.id !== 'string' ||
        !REQUEST_ID.test(message.id)
      ) {
        socket.close(1008, 'Invalid message')
        return
      }
      const command = validatedCommand(message.command)
      if (!command) {
        this.send(socket, {
          type: 'result',
          id: message.id,
          result: { ok: false, message: '不支持此遥控操作。' }
        })
        return
      }
      this.queueCommand(context, session, socket, message.id, command)
    })
  }

  private send(socket: WebSocket, message: RemoteServerMessage | string): void {
    if (socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > MAX_BUFFERED) socket.terminate()
    else socket.send(typeof message === 'string' ? message : JSON.stringify(message))
  }

  private queueCommand(
    context: Context,
    session: Session,
    socket: WebSocket,
    id: string,
    command: RemoteCommand
  ): void {
    const previous = session.requests.get(id)
    if (previous) {
      if (previous !== true) this.send(socket, { type: 'result', id, result: previous })
      return
    }
    const now = Date.now()
    session.recent = session.recent.filter((time) => time > now - 5000)
    if (session.recent.length >= 12 || context.pending >= MAX_PENDING) {
      this.send(socket, {
        type: 'result',
        id,
        result: { ok: false, message: '操作太快了，请稍后重试。' }
      })
      return
    }
    session.recent.push(now)
    context.pending++
    session.requests.set(id, true)
    // Serialize commands across phones. Queued commands are dropped on disconnection, never replayed.
    context.chain = context.chain
      .then(async () => {
        let result: RemoteResult = { ok: false, message: '连接已断开，请重新操作。' }
        if (
          this.context === context &&
          session.socket === socket &&
          socket.readyState === WebSocket.OPEN &&
          session.expires > Date.now() &&
          [...context.sessions.values()].includes(session)
        ) {
          try {
            result = await this.options.command(command)
          } catch {
            result = { ok: false, message: '电脑暂时无法完成此操作。' }
          }
        }
        session.requests.set(id, result)
        while (session.requests.size > 64) {
          const oldest = session.requests.keys().next().value
          if (oldest === undefined) break
          session.requests.delete(oldest)
        }
        if (session.socket === socket) this.send(socket, { type: 'result', id, result })
      })
      .catch(() => {})
      .finally(() => {
        context.pending--
      })
  }

  private sweep(context: Context): void {
    let changed = false
    const now = Date.now()
    if (context.invite && context.invite.expires <= now) {
      context.invite = undefined
      changed = true
    }
    for (const [hash, session] of context.sessions) {
      if (session.expires <= now) {
        session.socket?.close(4401, 'Session expired')
        context.sessions.delete(hash)
        changed = true
      } else if (session.socket?.readyState === WebSocket.OPEN) {
        if (context.waitingPongs.has(session.socket)) session.socket.terminate()
        else {
          context.waitingPongs.add(session.socket)
          session.socket.ping()
        }
      }
    }
    if (changed && this.context === context) this.report()
  }
}
