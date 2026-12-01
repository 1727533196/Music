import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  app,
  type BrowserWindow,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from 'electron'
import type {
  RemoteApproval,
  RemoteCommand,
  RemoteResult,
  RemoteServerMessage
} from '../shared/phoneRemote'
import { PhoneRemoteServer, phoneRemoteNetworks } from './phoneRemoteServer'

export function setupPhoneRemote(owner: BrowserWindow, assetRoot: string): void {
  const web = owner.webContents
  const owned = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    !web.isDestroyed() && event.sender === web && event.senderFrame === web.mainFrame
  const pending = new Map<string, (result: RemoteResult) => void>()
  let approval:
    | {
        request: RemoteApproval
        timeout: ReturnType<typeof setTimeout>
        resolve: (allow: boolean) => void
      }
    | undefined
  const sendApproval = (request: RemoteApproval | null) => {
    if (web.isDestroyed()) return false
    try {
      web.send('phone-remote:approval', request)
      return true
    } catch {
      return false
    }
  }
  const settleApproval = (allow: boolean) => {
    const pending = approval
    if (!pending) return false
    approval = undefined
    clearTimeout(pending.timeout)
    const valid = pending.request.expiresAt > Date.now()
    pending.resolve(allow && valid)
    sendApproval(null)
    return valid
  }
  const rejectPending = () => {
    for (const finish of pending.values()) finish({ ok: false, message: '手机遥控已断开。' })
  }
  const requestCommand = (command: RemoteCommand): Promise<RemoteResult> =>
    new Promise((resolve) => {
      if (web.isDestroyed()) {
        resolve({ ok: false, message: '电脑播放器不可用。' })
        return
      }
      const id = randomUUID()
      const timeout = setTimeout(
        () => finish({ ok: false, message: '电脑响应超时，请查看当前播放状态。' }),
        25_000
      )
      function finish(result: RemoteResult) {
        clearTimeout(timeout)
        pending.delete(id)
        resolve(result)
      }
      pending.set(id, finish)
      try {
        web.send('phone-remote:command', { id, command })
      } catch {
        finish({ ok: false, message: '电脑播放器不可用。' })
      }
    })
  const service = new PhoneRemoteServer({
    assetRoot,
    manifestPath: 'renderer-manifest.json',
    port: 37659,
    storage: join(app.getPath('userData'), 'phone-remote-v1.json'),
    onStatus: (status) => {
      if (!web.isDestroyed()) web.send('phone-remote:status-change', status)
    },
    confirmPair: () =>
      new Promise<boolean>((resolve) => {
        if (owner.isDestroyed() || web.isDestroyed() || approval) {
          resolve(false)
          return
        }
        const request = { id: randomUUID(), expiresAt: Date.now() + 45_000 }
        approval = { request, resolve, timeout: setTimeout(() => settleApproval(false), 45_000) }
        if (!sendApproval(request)) {
          settleApproval(false)
          return
        }
        if (owner.isMinimized()) owner.restore()
        if (!owner.isVisible()) owner.show()
        owner.focus()
      }),
    command: requestCommand
  })

  const stop = () => {
    settleApproval(false)
    rejectPending()
    return service.stop()
  }
  const handlers: Record<string, (arg?: unknown) => unknown> = {
    status: () => service.status(),
    networks: () => phoneRemoteNetworks(),
    start: async (address: unknown) => {
      if (typeof address !== 'string') throw new Error('请选择家庭网络。')
      try {
        return await service.start(address)
      } catch (error) {
        const status = service.status()
        if (status.startError && !status.running) return status
        throw error
      }
    },
    stop: () => {
      const status = service.disable()
      settleApproval(false)
      rejectPending()
      return status
    },
    regenerate: () => {
      settleApproval(false)
      return service.regenerate()
    },
    disconnect: () => {
      settleApproval(false)
      rejectPending()
      return service.disconnect()
    },
    'get-approval': () => approval?.request ?? null,
    'answer-approval': (answer: unknown) => {
      if (!answer || typeof answer !== 'object') return false
      const { id, allow } = answer as { id?: unknown; allow?: unknown }
      if (!approval || id !== approval.request.id || typeof allow !== 'boolean') return false
      return settleApproval(allow)
    }
  }
  for (const [name, handle] of Object.entries(handlers)) {
    ipcMain.handle(`phone-remote:${name}`, (event, arg: unknown) => {
      if (!owned(event)) throw new Error('手机遥控仅允许 Tinglan 主窗口操作。')
      return handle(arg)
    })
  }
  const publish = (
    event: IpcMainEvent,
    message: Extract<RemoteServerMessage, { type: 'state' | 'clock' }>
  ) => {
    if (owned(event) && (message?.type === 'state' || message?.type === 'clock'))
      service.publish(message)
  }
  const complete = (event: IpcMainEvent, id: string, result: RemoteResult) => {
    if (owned(event) && typeof id === 'string' && typeof result?.ok === 'boolean')
      pending.get(id)?.(result)
  }
  ipcMain.on('phone-remote:publish', publish)
  ipcMain.on('phone-remote:complete', complete)
  let ready = false
  const restore = () => {
    if (ready) void service.restore().catch(() => {})
  }
  const retry = setInterval(restore, 15_000)
  retry.unref()
  web.on('did-finish-load', () => {
    ready = true
    restore()
  })
  web.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
    if (isMainFrame && !inPlace) {
      ready = false
      stop()
    }
  })
  web.on('render-process-gone', () => {
    ready = false
    stop()
  })
  owner.once('closed', () => {
    ready = false
    clearInterval(retry)
    stop()
    Object.keys(handlers).forEach((name) => ipcMain.removeHandler(`phone-remote:${name}`))
    ipcMain.removeListener('phone-remote:publish', publish)
    ipcMain.removeListener('phone-remote:complete', complete)
  })
}
