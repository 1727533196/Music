import { app, shell, BrowserWindow, ipcMain, protocol } from 'electron'
import { dirname, join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import setupWindowEvents from './module'
import { setupUpdates } from './updates'
import { setupGlobalShortcuts } from './shortcuts'
import { setupAudioCache } from './audioCache'
import { setupDesktopLyrics } from './desktopLyrics'
import { setupLocalMusic } from './localMusic'
import { setupAudioOutput } from './audioOutput'
import { setupPhoneRemote } from './phoneRemote'
import { setupStartup } from './startup'
let localMusicOwner: BrowserWindow | undefined
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'tinglan-audio',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true
    }
  },
  {
    scheme: 'tinglan-local',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true
    }
  }
])
// const { setupWindowEvents } = require('./module')
// 创建浏览器窗口的函数
function createWindow(): void {
  // 创建浏览器窗口
  const mainWindow = new BrowserWindow({
    title: 'Tinglan',
    minHeight: 650,
    minWidth: 950,
    height: 750,
    width: 1150,
    show: true, // 直接显示窗口，避免无边框窗口在某些系统上无法显示
    titleBarStyle: 'hiddenInset',
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    },
    frame: false
  })

  localMusicOwner = mainWindow
  setupDesktopLyrics(mainWindow)
  setupAudioOutput(mainWindow)
  setupPhoneRemote(mainWindow, join(__dirname, '../renderer'))
  setupStartup(mainWindow)
  // 当窗口准备好显示时，显示窗口
  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  // 拦截新窗口的打开请求，并在默认浏览器中打开 URL
  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' } // 拒绝在 Electron 窗口中打开新窗口
  })

  // 根据开发环境或生产环境加载不同的 URL
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']) // 开发环境下加载远程 URL
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html')) // 生产环境下加载本地 HTML 文件
  }

  setupWindowEvents(mainWindow)
}

// 保留原数据位置，避免显示名称变化导致开发环境的登录信息和设置丢失。
if (is.dev) app.setPath('userData', join(app.getPath('appData'), 'music'))

// 生产模式下将 userData 放在应用同目录，避免在 AppData 创建文件夹
if (!is.dev) {
  app.setPath('userData', join(dirname(app.getPath('exe')), 'data'))
}

// 当 Electron 初始化完成并准备好创建浏览器窗口时调用
app.whenReady().then(async () => {
  setupUpdates()
  setupGlobalShortcuts()
  try {
    setupAudioCache()
  } catch {
    console.error('音频缓存初始化失败，继续使用在线播放')
  }
  // 设置应用程序的用户模型 ID（仅在 Windows 上有效）
  electronApp.setAppUserModelId('com.electron')

  // 在开发环境下默认打开或关闭开发者工具，并忽略 CmdOrCtrl + R 快捷键
  // 参考 https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // IPC 测试：监听 'ping' 事件并打印 'pong'
  ipcMain.on('ping', () => console.log('pong'))

  // 创建浏览器窗口
  try {
    await setupLocalMusic(() => localMusicOwner)
  } catch (error) {
    console.error('本地资料库初始化失败:', error)
  }
  createWindow()

  // 当应用程序被激活时（例如在 macOS 上点击 Dock 图标），如果没有窗口打开，则重新创建一个窗口
  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// 当所有窗口关闭时退出应用程序，除了在 macOS 上
// 在 macOS 上，通常会保持应用程序和菜单栏活跃，直到用户显式退出
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// 在这个文件中，你可以包含应用程序主进程的其他代码
// 你也可以将它们放在单独的文件中并在这里引入
