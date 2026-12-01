const { statSync } = require('node:fs')
const { resolve } = require('node:path')

const server = resolve(__dirname, '../../NeteaseCloudMusicApi/bin/ncm-server.exe')
const info = statSync(server, { throwIfNoEntry: false })
if (!info?.isFile() || info.size === 0) {
  console.error(
    '缺少 Windows API 服务产物，请先运行 pnpm server:build:win 或 pnpm installer:build:win。'
  )
  process.exitCode = 1
}
