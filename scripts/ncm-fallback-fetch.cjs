#!/usr/bin/env node
/**
 * ncm-fallback-fetch.cjs
 * 网易云某首歌「无版权 / 灰掉」时的兜底下载器。
 *
 * 思路：网易云灰歌只是「它自己不再提供音频文件」，同一份音频往往仍在
 * 酷狗 / QQ 音乐的曲库里。本脚本先问网易云要链接，拿不到就按
 * 「歌名 + 歌手 + 时长」到其它平台匹配同一首，再解析真实音频地址下载。
 *
 * 用法：
 *   node scripts/ncm-fallback-fetch.cjs <songId> [输出目录]
 *   node scripts/ncm-fallback-fetch.cjs 2135875679 ./downloads
 *
 * 依赖：Node 18+（零第三方依赖）。可选 ffmpeg（在 PATH 里就自动写 ID3 + 封面）。
 */

const https = require('node:https')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const UA_DESKTOP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const UA_MOBILE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'

/** 通用 GET，返回 Buffer。酷狗部分域名证书链残缺，这里不校验。 */
function get(url, { headers = {}, mobile = false, timeout = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        rejectUnauthorized: false,
        timeout,
        headers: {
          'User-Agent': mobile ? UA_MOBILE : UA_DESKTOP,
          Accept: '*/*',
          ...headers
        }
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          resolve(get(new URL(res.headers.location, url).toString(), { headers, mobile, timeout }))
          return
        }
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks)))
      }
    )
    req.on('timeout', () => req.destroy(new Error(`timeout: ${url}`)))
    req.on('error', reject)
  })
}

async function getJSON(url, opts) {
  const buf = await get(url, opts)
  const text = buf.toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`非 JSON 响应 (${url}): ${text.slice(0, 200)}`)
  }
}

/* ------------------------------ 1. 网易云 ------------------------------ */

async function neteaseDetail(songId) {
  const j = await getJSON(
    `https://music.163.com/api/song/detail/?id=${songId}&ids=[${songId}]`,
    { headers: { Referer: 'https://music.163.com/' } }
  )
  const s = j.songs && j.songs[0]
  if (!s) throw new Error(`网易云查不到歌曲 ${songId}`)
  return {
    id: s.id,
    name: s.name,
    alias: s.alias || [],
    artists: (s.artists || []).map((a) => a.name),
    album: s.album ? s.album.name : '',
    cover: s.album ? s.album.picUrl : '',
    /** 网易云常在 transName 里写原标题，比如「DJ铁柱版」——灰歌的翻版名往往正好写在这里 */
    transName: s.transName || '',
    albumTransName: (s.album && s.album.transName) || '',
    albumAlias: (s.album && s.album.alias) || [],
    /** 网易云自己登记的音频规格：灰歌时这里仍有 size/bitrate，可用来核对别的平台是不是同一份文件 */
    spec: {
      l: s.lMusic ? { size: s.lMusic.size, bitrate: s.lMusic.bitrate } : null,
      h: s.hMusic ? { size: s.hMusic.size, bitrate: s.hMusic.bitrate } : null,
      sq: s.sqMusic ? { size: s.sqMusic.size, bitrate: s.sqMusic.bitrate } : null
    },
    durationMs: s.duration,
    status: s.status,
    copyrightId: s.copyrightId,
    noCopyrightRcmd: s.noCopyrightRcmd
  }
}

async function neteasePlayUrl(songId) {
  const j = await getJSON(
    `https://music.163.com/api/song/enhance/player/url?ids=[${songId}]&br=320000`,
    { headers: { Referer: 'https://music.163.com/' } }
  )
  const d = j.data && j.data[0]
  return d && d.url ? d.url : null
}

async function neteaseLyric(songId) {
  const j = await getJSON(`https://music.163.com/api/song/lyric?id=${songId}&lv=-1&kv=-1&tv=-1`, {
    headers: { Referer: 'https://music.163.com/' }
  })
  return (j.lrc && j.lrc.lrc && j.lrc.lrc.lyric) || ''
}

/* ------------------------------- 2. 酷狗 ------------------------------- */

async function kugouSearch(keyword, page = 1) {
  const j = await getJSON(
    `https://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(
      keyword
    )}&page=${page}&pagesize=30&showtype=1`,
    { mobile: true, headers: { Referer: 'https://m.kugou.com/' } }
  )
  return ((j.data && j.data.info) || []).map((x) => ({
    hash: x.hash,
    songname: x.songname,
    singer: x.singername,
    album: x.album_name,
    durationSec: x.duration,
    extname: x.extname,
    /** 关键字段：网易云登记了 lMusic/hMusic/sqMusic 的字节数，能用它认出「同一份文件」 */
    filesize: x.filesize,
    size320: x['320filesize'],
    sizeSq: x.sqfilesize
  }))
}

async function kugouPlayUrl(hash) {
  const j = await getJSON(
    `https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${hash}`,
    { mobile: true, headers: { Referer: 'https://m.kugou.com/' } }
  )
  const url = j.url || (j.backup_url && j.backup_url[0])
  return url ? { url, timeLength: j.timeLength, bitRate: j.bitRate } : null
}

/* ----------------------------- 3. QQ 音乐 ------------------------------ */

async function qqSearch(keyword) {
  const j = await getJSON(
    `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?p=1&n=30&w=${encodeURIComponent(
      keyword
    )}&format=json&new_json=1`,
    { headers: { Referer: 'https://y.qq.com/' } }
  )
  const list = (j.data && j.data.song && j.data.song.list) || []
  return list.map((s) => ({
    mid: s.mid,
    songname: s.name,
    singer: (s.singer || []).map((x) => x.name).join('/'),
    album: s.album ? s.album.name : '',
    durationSec: s.interval
  }))
}

async function qqPlayUrl(mid) {
  const guid = String(Math.floor(Math.random() * 1e10))
  const body = JSON.stringify({
    req: {
      module: 'CDN.SrfCdnDispatchServer',
      method: 'GetCdnDispatch',
      param: { guid, calltype: 0, userip: '' }
    },
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: { guid, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' }
    },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 }
  })
  const buf = await new Promise((resolve, reject) => {
    const req = https.request(
      'https://u.y.qq.com/cgi-bin/musicu.fcg',
      {
        method: 'POST',
        rejectUnauthorized: false,
        timeout: 25000,
        headers: {
          'User-Agent': UA_DESKTOP,
          Referer: 'https://y.qq.com/',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks)))
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout: u.y.qq.com')))
    req.on('error', reject)
    req.end(body)
  })
  const j = JSON.parse(buf.toString('utf8'))
  const info = j.req_0 && j.req_0.data && j.req_0.data.midurlinfo && j.req_0.data.midurlinfo[0]
  const sip = j.req_0 && j.req_0.data && j.req_0.data.sip && j.req_0.data.sip[0]
  if (!info || !info.purl) return null
  return { url: `${sip}${info.purl}`, filename: info.filename }
}

/* ------------------------------ 4. 匹配 -------------------------------- */

const clamp = (s) => String(s || '').replace(/\s+/g, '').toLowerCase()

/** 把网易云登记的几个规格大小摊平成集合，用来做「同一份文件」判定 */
function specSizes(spec) {
  const set = new Set()
  for (const v of Object.values(spec || {})) {
    if (v && v.size) set.add(String(v.size))
  }
  return set
}

/**
 * 打分：先看是不是同一份文件（字节数对上），再看歌名，再看时长。
 * 只靠「歌名 + 时长接近」会被各种 DJ 版、女声版、0.9x 版骗到，字节数是硬证据。
 */
function pickBest(candidates, target) {
  const targetSec = target.durationMs / 1000
  const name = clamp(target.name)
  const sizes = specSizes(target.spec)

  const scored = candidates
    .map((c) => {
      const cname = clamp(c.songname)
      const nameHit = cname === name ? 2 : cname.includes(name) || name.includes(cname) ? 1 : 0
      const diff = Math.abs(c.durationSec - targetSec)
      const sizeHit = [c.filesize, c.size320, c.sizeSq].some((s) => s && sizes.has(String(s))) ? 1 : 0
      // 字节数命中直接封顶级；否则要求歌名沾边且时长在 5 秒内
      const ok = sizeHit ? true : nameHit > 0 && diff <= 5
      return { c, nameHit, diff, sizeHit, ok }
    })
    .filter((x) => x.ok)
    .sort((a, b) => b.sizeHit - a.sizeHit || b.nameHit - a.nameHit || a.diff - b.diff)

  return scored.length ? scored[0] : null
}

/* ------------------------------ 5. 主流程 ------------------------------ */

async function main() {
  const songId = process.argv[2]
  if (!songId) {
    console.error('用法: node scripts/ncm-fallback-fetch.cjs <songId> [输出目录]')
    process.exit(1)
  }
  const outDir = path.resolve(process.argv[3] || 'downloads')
  fs.mkdirSync(outDir, { recursive: true })

  console.log(`[1/5] 网易云详情 id=${songId}`)
  const detail = await neteaseDetail(songId)
  const durSec = (detail.durationMs / 1000).toFixed(1)
  console.log(
    `      ${detail.name} - ${detail.artists.join('/')}  时长 ${durSec}s  status=${detail.status} copyrightId=${detail.copyrightId}`
  )
  console.log(
    `      本家登记的音频规格: 128k=${detail.spec.l ? detail.spec.l.size + 'B' : '-'} / 320k=${
      detail.spec.h ? detail.spec.h.size + 'B' : '-'
    } / flac=${detail.spec.sq ? detail.spec.sq.size + 'B' : '-'}`
  )

  let audioUrl = null
  let via = ''

  console.log('[2/5] 先问网易云自己的播放地址')
  audioUrl = await neteasePlayUrl(songId)
  if (audioUrl) via = 'netease'

  const artist0 = detail.artists[0] || ''
  const extraTags = [detail.transName, detail.albumTransName, ...detail.alias, ...detail.albumAlias]
    .map((t) => String(t || '').trim())
    .filter((t) => t && !/[（(]/.test(t)) // 带括号的是描述语，不进关键词
  const queries = [
    `${detail.name} ${artist0}`,
    `${detail.name} ${detail.artists.join(' ')}`.trim(),
    ...extraTags.map((t) => `${detail.name} ${t}`),
    `${detail.name} DJ`,
    `${detail.name} remix`,
    detail.name
  ]
  const uniq = [...new Set(queries.map((q) => q.trim()).filter(Boolean))]

  if (!audioUrl) {
    console.log('      网易云这边没有可用地址（灰歌/无版权），开始跨平台换源')

    console.log('[3/5] 酷狗匹配（多关键词 × 3 页，按字节数/时长打分）')
    const pool = new Map()
    for (const q of uniq) {
      for (const page of [1, 2, 3]) {
        let list = []
        try {
          list = await kugouSearch(q, page)
        } catch (e) {
          console.log(`      查询失败 "${q}" p${page}: ${e.message}`)
          continue
        }
        for (const c of list) if (c.hash && !pool.has(c.hash)) pool.set(c.hash, c)
        if (list.length < 30) break
      }
    }
    console.log(`      候选 ${pool.size} 条`)
    const best = pickBest([...pool.values()], detail)
    if (best) {
      console.log(
        `      hit: ${best.c.songname} - ${best.c.singer} [${best.c.album}] ${best.c.durationSec}s ` +
          `Δ=${best.diff.toFixed(1)}s 字节数命中=${best.sizeHit ? 'YES' : 'no'} (${best.c.filesize}B)`
      )
      const play = await kugouPlayUrl(best.c.hash)
      if (play) {
        audioUrl = play.url
        via = 'kugou'
        console.log(`      ${play.bitRate}kbps / ${play.timeLength}s`)
      }
    }

    if (!audioUrl) {
      console.log('[3/5] QQ 音乐匹配')
      for (const q of uniq) {
        const list = await qqSearch(q)
        const qqBest = pickBest(list, detail)
        if (qqBest) {
          console.log(
            `      hit: ${qqBest.c.songname} - ${qqBest.c.singer} [${qqBest.c.album}] ${qqBest.c.durationSec}s Δ=${qqBest.diff.toFixed(1)}s`
          )
          const play = await qqPlayUrl(qqBest.c.mid)
          if (play) {
            audioUrl = play.url
            via = 'qq'
            break
          }
        }
      }
    }
  }

  if (!audioUrl) {
    console.error('两个备用源都没有匹配到同曲，需要人工处理。')
    process.exit(2)
  }

  const safe = (s) => String(s).replace(/[\\/:*?"<>|]/g, '_').trim()
  const base = `${safe(detail.name)} - ${safe(detail.artists.join('、'))}`
  const rawPath = path.join(outDir, `${base}.src`)
  const finalPath = path.join(outDir, `${base}.mp3`)

  console.log(`[4/5] 下载 (${via})`)
  const buf = await get(audioUrl, { headers: { Referer: via === 'qq' ? 'https://y.qq.com/' : 'https://m.kugou.com/' } })
  fs.writeFileSync(rawPath, buf)
  const sizes = specSizes(detail.spec)
  console.log(`      ${buf.length} bytes -> ${rawPath}`)
  console.log(
    sizes.has(String(buf.length))
      ? `      ✔ 字节数与网易云登记规格一致（${buf.length}B），判定为同一份音频文件`
      : `      ⚠ 字节数 ${buf.length}B 与网易云登记的 ${[...sizes].join('/')} 不同，可能是其它改版，建议试听`
  )

  const lrc = await neteaseLyric(songId)
  if (lrc) {
    fs.writeFileSync(path.join(outDir, `${base}.lrc`), lrc, 'utf8')
    console.log(`      歌词已保存 (${lrc.length} 字符)`)
  }

  console.log('[5/5] 收尾')
  let coverPath = null
  if (detail.cover) {
    coverPath = path.join(outDir, '.cover.jpg')
    fs.writeFileSync(coverPath, await get(detail.cover))
  }

  let hasFfmpeg = true
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
  } catch {
    hasFfmpeg = false
  }

  if (hasFfmpeg) {
    const args = ['-y', '-v', 'error', '-i', rawPath]
    if (coverPath) args.push('-i', coverPath, '-map', '0:a', '-map', '1:v', '-c:v', 'mjpeg')
    args.push(
      '-c:a',
      'copy',
      '-id3v2_version',
      '3',
      '-metadata',
      `title=${detail.name}`,
      '-metadata',
      `artist=${detail.artists.join('/')}`,
      '-metadata',
      `album=${detail.album}`,
      '-metadata',
      `comment=via ${via}; netease id ${songId}`,
      finalPath
    )
    execFileSync('ffmpeg', args, { stdio: 'inherit' })
    fs.unlinkSync(rawPath)
    if (coverPath) fs.unlinkSync(coverPath)
    console.log(`      已写入 ID3 + 封面 -> ${finalPath}`)
  } else {
    fs.renameSync(rawPath, finalPath)
    console.log(`      未找到 ffmpeg，原始音频直接命名为 ${finalPath}`)
  }
  console.log(`\n完成（来源: ${via}）: ${finalPath}`)
}

main().catch((e) => {
  console.error('失败:', e && e.message ? e.message : e)
  process.exit(1)
})
