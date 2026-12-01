import { onMounted, onUnmounted, ref, shallowRef } from 'vue'
import type {
  RemoteClientMessage,
  RemoteClock,
  RemoteCommand,
  RemoteResult,
  RemoteServerMessage,
  RemoteState
} from '../../../shared/phoneRemote'

type LinkStatus = 'unpaired' | 'pairing' | 'connecting' | 'connected' | 'reconnecting'
const storageKey = 'tinglan-phone-remote-session'
const disconnected: RemoteResult = { ok: false, message: '连接已断开，操作没有重发。' }

export function useRemote() {
  const status = ref<LinkStatus>('unpaired')
  const message = ref('')
  const state = shallowRef<RemoteState | null>(null)
  const clock = shallowRef<(RemoteClock & { receivedAt: number }) | null>(null)
  const busy = ref(false)
  let sequence = 0
  const pageId = Array.from(crypto.getRandomValues(new Uint32Array(2)), (part) =>
    part.toString(36)
  ).join('-')
  let tries = 0
  let socket: WebSocket | undefined
  let retry: number | undefined
  let handshake: number | undefined
  let pairRequest: AbortController | undefined
  let stopped = false
  let token = ''
  let pending: { id: string; timer: number; done: (result: RemoteResult) => void } | undefined

  function saveToken(value: string): void {
    token = value
    try {
      if (value) localStorage.setItem(storageKey, value)
      else localStorage.removeItem(storageKey)
    } catch {
      // 隐私浏览或禁用存储时，尽量保持当前标签页可用。
    }
    try {
      if (value) sessionStorage.setItem(storageKey, value)
      else sessionStorage.removeItem(storageKey)
    } catch {
      /* 当前页面仍可使用。 */
    }
  }

  function finish(result: RemoteResult): void {
    if (!pending) return
    const { done, timer } = pending
    clearTimeout(timer)
    pending = undefined
    busy.value = false
    done(result)
  }

  function acceptClock(value: RemoteClock): void {
    clock.value = { ...value, receivedAt: performance.now() }
  }

  function send(ws: WebSocket, value: RemoteClientMessage): void {
    ws.send(JSON.stringify(value))
  }

  function connect(): void {
    if (stopped || !token) return
    clearTimeout(retry)
    const ws = new WebSocket(new URL('/api/live', location.href).href.replace(/^http/, 'ws'))
    const previouslyConnected = status.value === 'connected' || status.value === 'reconnecting'
    status.value = previouslyConnected ? 'reconnecting' : 'connecting'
    socket = ws
    handshake = window.setTimeout(() => ws.close(), 8_000)

    ws.onopen = () => {
      if (socket === ws) send(ws, { type: 'auth', token })
    }
    ws.onmessage = ({ data }) => {
      if (socket !== ws || typeof data !== 'string') return
      let reply: RemoteServerMessage
      try {
        reply = JSON.parse(data) as RemoteServerMessage
      } catch {
        return
      }
      if (reply.type === 'state') {
        clearTimeout(handshake)
        status.value = 'connected'
        message.value = ''
        tries = 0
        state.value = reply.state
        if (reply.state) acceptClock(reply.state)
        else clock.value = null
      } else if (reply.type === 'clock' && reply.clock.currentId === state.value?.currentId) {
        acceptClock(reply.clock)
      } else if (reply.type === 'result' && pending?.id === reply.id) finish(reply.result)
    }
    ws.onclose = ({ code }) => {
      if (socket !== ws) return
      socket = undefined
      clearTimeout(handshake)
      if (clock.value) {
        const now = performance.now()
        const current = clock.value
        const elapsed = current.playing ? (now - current.receivedAt) / 1_000 : 0
        const position = Math.min(current.position + elapsed, current.duration || Infinity)
        clock.value = { ...current, position, receivedAt: now }
      }
      finish(disconnected)
      if (stopped) return
      if (code === 4409) {
        status.value = 'unpaired'
        message.value = '遥控已切换到另一个标签页。刷新本页即可重新连接。'
        return
      }
      if (code === 4401 || code === 4403) {
        saveToken('')
        status.value = 'unpaired'
        message.value = '遥控会话已失效，请在电脑上重新配对。'
        state.value = null
        clock.value = null
        return
      }
      status.value = 'reconnecting'
      retry = window.setTimeout(connect, Math.min(1_000 * 2 ** tries++, 10_000))
    }
  }

  async function pair(code: string): Promise<void> {
    if (pairRequest || stopped) return
    status.value = 'pairing'
    message.value = ''
    pairRequest = new AbortController()
    try {
      const response = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
        cache: 'no-store',
        signal: pairRequest.signal
      })
      if (stopped) return
      const reply = (await response.json()) as { token?: string; message?: string }
      if (!response.ok || !reply.token)
        throw new Error(reply.message || '配对未完成，请在电脑上重新生成配对信息后再试。')
      saveToken(reply.token)
      connect()
    } catch (error) {
      if (stopped) return
      if (token) {
        connect()
        return
      }
      status.value = 'unpaired'
      message.value =
        error instanceof TypeError
          ? '无法连接到电脑。请确认手机和电脑在同一局域网，再试一次。'
          : error instanceof Error && error.name === 'Error'
            ? error.message
            : '配对未完成，请再试一次。'
    } finally {
      pairRequest = undefined
    }
  }

  function command(value: RemoteCommand): Promise<RemoteResult> {
    if (status.value !== 'connected' || socket?.readyState !== WebSocket.OPEN)
      return Promise.resolve(disconnected)
    if (pending) return Promise.resolve({ ok: false, message: '电脑正在处理上一项操作。' })
    const ws = socket
    const id = `${pageId}-${++sequence}`
    busy.value = true
    return new Promise((done) => {
      pending = {
        id,
        timer: window.setTimeout(
          () => finish({ ok: false, message: '电脑未及时响应，请确认当前播放状态。' }),
          28_000
        ),
        done
      }
      try {
        send(ws, { type: 'command', id, command: value })
      } catch {
        finish(disconnected)
      }
    })
  }

  function resume(): void {
    if (!document.hidden && status.value === 'reconnecting' && !socket) connect()
  }

  onMounted(() => {
    const code = new URLSearchParams(location.hash.slice(1)).get('pair')
    if (location.hash) history.replaceState(null, '', location.pathname + location.search)
    let previous = ''
    try {
      previous = localStorage.getItem(storageKey) || ''
    } catch {
      /* Fallback below. */
    }
    try {
      previous ||= sessionStorage.getItem(storageKey) || ''
    } catch {
      /* Storage disabled. */
    }
    if (previous) saveToken(previous)
    if (code) void pair(code)
    else if (token) connect()
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
  })
  onUnmounted(() => {
    stopped = true
    clearTimeout(retry)
    clearTimeout(handshake)
    pairRequest?.abort()
    socket?.close()
    finish(disconnected)
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('online', resume)
  })

  return { status, message, state, clock, busy, command, pair }
}
