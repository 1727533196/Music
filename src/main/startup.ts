import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { StartupStatus } from '../shared/startup'

// This is the HKCU Run value written by the Windows installer (not the AppUserModelID).
const loginItemName = '音乐'
const available = () => process.platform === 'win32' && app.isPackaged
const launchPath = () => `"${app.getPath('exe')}"`

function readItem(path: string) {
  // openAtLogin is keyed on AppUserModelID. Read the named user item instead,
  // including its StartupApproved state, and ignore unrelated machine entries.
  return app
    .getLoginItemSettings({ path })
    .launchItems.find((item) => item.name === loginItemName && item.scope === 'user')
}

function getStatus(): StartupStatus {
  if (!available()) return { available: false, enabled: false }
  const item = readItem(launchPath())
  return {
    available: true,
    enabled: item?.enabled === true,
    disabledBySystem: item?.enabled === false
  }
}

function setEnabled(enabled: unknown): StartupStatus {
  if (!available()) throw new Error('开机自动启动仅支持 Windows 安装版。')
  if (typeof enabled !== 'boolean') throw new Error('开机自动启动设置无效。')
  const path = launchPath()
  const item = readItem(path)
  // A different installation could be registered under the same name. Never
  // remove it when the currently running application has no matching item.
  if (enabled ? !item?.enabled : item) {
    app.setLoginItemSettings({ name: loginItemName, path, openAtLogin: enabled, enabled: true })
  }
  const status = getStatus()
  if (status.enabled !== enabled || (status.available && !enabled && status.disabledBySystem))
    throw new Error('Windows 未能更新开机启动项，请检查系统的启动应用设置。')
  return status
}

export function setupStartup(owner: BrowserWindow): void {
  const expectedDocument = available()
    ? join(app.getAppPath(), 'out', 'renderer', 'index.html').toLowerCase()
    : null
  const isExpectedDocument = (url: string): boolean => {
    if (!expectedDocument) return true
    try {
      return fileURLToPath(url).toLowerCase() === expectedDocument
    } catch {
      return false
    }
  }
  const authorize = (event: IpcMainInvokeEvent) => {
    if (
      owner.isDestroyed() ||
      owner.webContents.isDestroyed() ||
      event.sender !== owner.webContents ||
      !event.senderFrame ||
      event.senderFrame !== owner.webContents.mainFrame ||
      !isExpectedDocument(event.senderFrame.url)
    ) {
      throw new Error('开机自动启动设置窗口不可用。')
    }
  }
  ipcMain.handle('startup:status', (event) => {
    authorize(event)
    return getStatus()
  })
  ipcMain.handle('startup:set-enabled', (event, enabled: unknown) => {
    authorize(event)
    return setEnabled(enabled)
  })
  owner.once('closed', () => {
    ipcMain.removeHandler('startup:status')
    ipcMain.removeHandler('startup:set-enabled')
  })
}
