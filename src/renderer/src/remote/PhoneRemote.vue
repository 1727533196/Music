<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import PlayerGlyph from '@/components/MusicPlayer/PlayerGlyph.vue'
import type { RemoteCommand, RemotePlaylist, RemoteTrack } from '../../../shared/phoneRemote'
import { useRemote } from './useRemote'

const { status, message, state, clock, busy, command, pair } = useRemote()
const pairingCode = ref('')
const sheet = ref<'queue' | 'playlists' | 'playlist' | null>(null)
const playlists = shallowRef<RemotePlaylist[]>([])
const playlist = shallowRef<(RemotePlaylist & { tracks: RemoteTrack[] }) | null>(null)
const errorMessage = ref('')
const loading = ref(false)
const clockTick = ref(performance.now())
const sheetClose = ref<HTMLButtonElement>()
const rows = ref<HTMLElement>()
const previousGlyph = ref<InstanceType<typeof PlayerGlyph>>()
const nextGlyph = ref<InstanceType<typeof PlayerGlyph>>()
let interval: number
let drawerTrigger: HTMLElement | undefined
let drawerRequest = 0

const connected = computed(() => status.value === 'connected')
const showPairing = computed(() => status.value === 'unpaired' || status.value === 'pairing')
const canPair = computed(() => status.value === 'unpaired' && /^\d{6}$/.test(pairingCode.value))
function submitPairing() {
  if (canPair.value) void pair(pairingCode.value)
}
watch(connected, (value) => {
  if (value) pairingCode.value = ''
})
const playing = computed(() => clock.value?.playing ?? false)
const queue = computed(() => state.value?.queue ?? [])
const canSkip = computed(() => connected.value && !busy.value && queue.value.length > 0)
const canToggle = computed(() => connected.value && !busy.value && state.value?.canPlay === true)
const linkText = computed(() => {
  switch (status.value) {
    case 'connected':
      return '已连接电脑'
    case 'pairing':
      return '等待电脑确认'
    case 'connecting':
      return '正在连接'
    case 'reconnecting':
      return '正在重连'
    default:
      return '未连接'
  }
})
const statusHint = computed(() => {
  if (message.value) return message.value
  switch (status.value) {
    case 'pairing':
      return '请在电脑上的 Tinglan 确认此次配对。'
    case 'reconnecting':
      return '暂时无法连接电脑，请检查 Wi-Fi 和 Tinglan 是否仍在运行。'
    case 'connecting':
      return '正在同步电脑的播放状态…'
    case 'unpaired':
      return '配对成功后，下次直接从这里打开即可。'
    default:
      return ''
  }
})
const track = computed(() => state.value?.current)
const cover = computed(() => artwork(track.value?.artwork))
const duration = computed(() => clock.value?.duration || track.value?.duration || 0)
const canSeek = computed(() => canToggle.value && !!track.value && duration.value > 0)
const seekPreview = shallowRef<{ trackId: string; position: number } | null>(null)
watch(
  [connected, () => track.value?.id],
  () => {
    seekPreview.value = null
  },
  { flush: 'sync' }
)
const currentTime = computed(() => {
  if (!clock.value) return 0
  const advance =
    connected.value && playing.value
      ? Math.max(0, clockTick.value - clock.value.receivedAt) / 1_000
      : 0
  return Math.min(duration.value || Infinity, Math.max(0, clock.value.position + advance))
})
const sliderTime = computed(() => seekPreview.value?.position ?? currentTime.value)
const progress = computed(() => (duration.value ? (sliderTime.value / duration.value) * 100 : 0))

function formatTime(value: number): string {
  const seconds = Number.isFinite(value) ? Math.floor(Math.max(0, value)) : 0
  return [Math.floor(seconds / 60), seconds % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
}

function artwork(value?: string): string | undefined {
  if (!value) return
  try {
    const url = new URL(value, location.origin)
    return url.origin === location.origin || url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

function hideArtwork(event: Event): void {
  if (event.currentTarget instanceof HTMLImageElement) event.currentTarget.hidden = true
}

async function perform(value: RemoteCommand) {
  errorMessage.value = ''
  const result = await command(value)
  if (!result.ok) errorMessage.value = result.message
  return result
}

function previewSeek(event: Event) {
  const trackId = track.value?.id
  const position = (event.currentTarget as HTMLInputElement).valueAsNumber
  if (!canSeek.value || !trackId || !Number.isFinite(position)) return
  seekPreview.value = { trackId, position }
}

async function commitSeek() {
  const preview = seekPreview.value
  if (!preview || !canSeek.value || track.value?.id !== preview.trackId) return
  await perform({ action: 'seek', ...preview })
  if (seekPreview.value === preview) seekPreview.value = null
}

function toggle(): void {
  if (canToggle.value) void perform({ action: playing.value ? 'pause' : 'play' })
}

function skip(action: 'previous' | 'next'): void {
  if (!canSkip.value) return
  const glyph = action === 'previous' ? previousGlyph : nextGlyph
  glyph.value?.animate()
  void perform({ action })
}

async function openQueue(event: MouseEvent): Promise<void> {
  drawerTrigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  errorMessage.value = ''
  sheet.value = 'queue'
  await nextTick()
  sheetClose.value?.focus({ preventScroll: true })
  rows.value?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'center' })
}

async function openPlaylists(event?: MouseEvent): Promise<void> {
  if (event?.currentTarget instanceof HTMLElement) drawerTrigger = event.currentTarget
  const request = ++drawerRequest
  errorMessage.value = ''
  sheet.value = 'playlists'
  loading.value = true
  playlists.value = []
  void nextTick(() => sheetClose.value?.focus({ preventScroll: true }))
  const result = await command({ action: 'listPlaylists' })
  if (request !== drawerRequest) return
  loading.value = false
  if (result.ok) playlists.value = result.playlists ?? []
  else errorMessage.value = result.message
}

async function openPlaylist(id: string): Promise<void> {
  const request = ++drawerRequest
  loading.value = true
  errorMessage.value = ''
  sheet.value = 'playlist'
  playlist.value = null
  void nextTick(() => sheetClose.value?.focus({ preventScroll: true }))
  const result = await command({ action: 'getPlaylist', playlistId: id })
  if (request !== drawerRequest) return
  loading.value = false
  if (result.ok) playlist.value = result.playlist ?? null
  else errorMessage.value = result.message
}

async function playPlaylist(id: string, trackId?: string): Promise<void> {
  const request = drawerRequest
  const result = await perform({ action: 'playPlaylist', playlistId: id, trackId })
  if (result.ok && request === drawerRequest) closeSheet()
}

function playQueueTrack(trackId: string): void {
  if (state.value) void perform({ action: 'playTrack', queueId: state.value.queueId, trackId })
}

function backToLists(): void {
  ++drawerRequest
  loading.value = false
  errorMessage.value = ''
  sheet.value = 'playlists'
  void nextTick(() => sheetClose.value?.focus({ preventScroll: true }))
}

function closeSheet(): void {
  ++drawerRequest
  loading.value = false
  sheet.value = null
  const trigger = drawerTrigger
  drawerTrigger = undefined
  void nextTick(() => trigger?.focus({ preventScroll: true }))
}

function handleEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape' && sheet.value) closeSheet()
}

function trapFocus(event: KeyboardEvent): void {
  if (!(event.currentTarget instanceof HTMLElement)) return
  const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
  const first = buttons[0]
  const last = buttons[buttons.length - 1]
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last?.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first?.focus()
  }
}

onMounted(() => {
  interval = window.setInterval(() => {
    clockTick.value = performance.now()
  }, 250)
  window.addEventListener('keydown', handleEscape)
})
onUnmounted(() => {
  clearInterval(interval)
  window.removeEventListener('keydown', handleEscape)
})
</script>

<template>
  <main class="remote-stage">
    <div class="remote-shell">
      <header class="remote-header" :inert="sheet !== null">
        <div class="remote-brand"><strong>Tinglan</strong><span>手机遥控</span></div>
        <span class="remote-link" :data-connected="connected" role="status">{{ linkText }}</span>
      </header>

      <section v-if="showPairing" class="remote-pairing" aria-labelledby="remote-pairing-title">
        <h1 id="remote-pairing-title">连接你的 Tinglan</h1>
        <p>在电脑上打开「设置 → 手机遥控」，输入那里显示的 6 位配对码。</p>
        <form @submit.prevent="submitPairing">
          <label for="remote-pairing-code">一次性配对码</label>
          <input
            id="remote-pairing-code"
            v-model.trim="pairingCode"
            type="text"
            inputmode="numeric"
            maxlength="6"
            autocomplete="off"
            :disabled="status === 'pairing'"
          />
          <button type="submit" :disabled="!canPair">
            {{ status === 'pairing' ? '等待电脑确认…' : '请求配对' }}
          </button>
        </form>
        <p v-if="statusHint" role="status" :class="{ 'is-error': message }">{{ statusHint }}</p>
      </section>

      <section v-else class="remote-player" aria-label="正在播放" :inert="sheet !== null">
        <div class="remote-hero">
          <div class="remote-artwork">
            <svg viewBox="0 0 24 24" class="remote-artwork-symbol" aria-hidden="true">
              <path
                fill="currentColor"
                d="M10 6v10.1a3.5 3.5 0 1 0 2 3.2V9.2l6-1.4V15a3.5 3.5 0 1 0 2 3.2V4.1z"
              />
            </svg>
            <template v-if="cover">
              <img
                :key="`${cover}-tint`"
                class="remote-artwork-tint"
                :src="cover"
                alt=""
                @error="hideArtwork"
              />
              <img
                :key="cover"
                class="remote-artwork-image"
                :src="cover"
                alt=""
                @error="hideArtwork"
              />
            </template>
          </div>
          <div class="remote-metadata">
            <h1>{{ track?.title || (connected ? '还没有在播放的歌曲' : '连接你的 Tinglan') }}</h1>
            <p v-if="track?.artist">{{ track.artist }}</p>
          </div>
        </div>

        <div class="remote-transport">
          <div class="remote-progress">
            <input
              :key="track?.id"
              class="remote-progress-track"
              type="range"
              min="0"
              :max="duration || 1"
              step="0.1"
              :value="sliderTime"
              :style="{ '--range-progress': `${progress}%` }"
              :disabled="!canSeek"
              aria-label="播放进度"
              :aria-valuetext="`${formatTime(sliderTime)}，共 ${formatTime(duration)}`"
              @input="previewSeek"
              @change="commitSeek"
              @pointercancel="seekPreview = null"
            />
            <div class="remote-time">
              <span>{{ formatTime(currentTime) }}</span
              ><span>{{ formatTime(duration) }}</span>
            </div>
          </div>

          <div class="remote-controls" role="group" aria-label="播放控制">
            <button
              type="button"
              class="remote-skip"
              :disabled="!canSkip"
              aria-label="上一首"
              @click="skip('previous')"
            >
              <PlayerGlyph ref="previousGlyph" name="previous" />
            </button>
            <button
              type="button"
              class="remote-play"
              :disabled="!canToggle"
              :aria-label="playing ? '暂停' : '播放'"
              @click="toggle"
            >
              <PlayerGlyph :name="playing ? 'pause' : 'play'" />
            </button>
            <button
              type="button"
              class="remote-skip"
              :disabled="!canSkip"
              aria-label="下一首"
              @click="skip('next')"
            >
              <PlayerGlyph ref="nextGlyph" name="next" />
            </button>
          </div>

          <div class="remote-actions">
            <button type="button" aria-haspopup="dialog" :disabled="!connected" @click="openQueue">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M4 6h16M4 11h12M4 16h7m4 0v5l5-2.5z" />
              </svg>
              待播队列
            </button>
            <button
              type="button"
              aria-haspopup="dialog"
              :disabled="!connected || busy"
              @click="openPlaylists"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M4 6h16M4 11h16M4 16h9m4-1 3 3-3 3" />
              </svg>
              切换歌单
            </button>
          </div>

          <p
            v-if="statusHint || errorMessage"
            class="remote-hint"
            :class="{ 'is-error': errorMessage }"
            role="status"
          >
            {{ statusHint || errorMessage }}
          </p>
        </div>
      </section>

      <Transition name="remote-drawer">
        <div v-if="sheet" class="remote-overlay" @click.self="closeSheet">
          <section
            class="remote-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="remote-sheet-title"
            @keydown.tab="trapFocus"
          >
            <div class="remote-sheet-grip" aria-hidden="true"></div>
            <header class="remote-sheet-head">
              <button
                v-if="sheet === 'playlist'"
                type="button"
                class="remote-plain-icon"
                aria-label="返回歌单"
                @click="backToLists"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="m14.5 5.5-6.5 6.5 6.5 6.5" />
                </svg>
              </button>
              <div>
                <h2 id="remote-sheet-title">
                  {{
                    sheet === 'queue'
                      ? '待播队列'
                      : sheet === 'playlist'
                        ? playlist?.title || '歌单'
                        : '切换歌单'
                  }}
                </h2>
                <p v-if="sheet === 'queue'">
                  {{ state?.queueTitle ? `${state.queueTitle} · ` : '' }}{{ queue.length }} 首歌曲
                </p>
                <p v-else>浏览歌单不会打断当前播放</p>
              </div>
              <button
                ref="sheetClose"
                type="button"
                class="remote-plain-icon remote-sheet-close"
                aria-label="关闭"
                @click="closeSheet"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  aria-hidden="true"
                >
                  <path d="m6 6 12 12M18 6 6 18" />
                </svg>
              </button>
            </header>

            <p
              v-if="statusHint || errorMessage"
              class="remote-sheet-hint"
              :class="{ 'is-error': errorMessage }"
              role="status"
            >
              {{ statusHint || errorMessage }}
            </p>
            <div v-if="loading" class="remote-empty" role="status">正在从电脑加载歌单…</div>
            <ul v-else-if="sheet === 'queue'" ref="rows" class="remote-rows" aria-label="待播歌曲">
              <li v-for="item in queue" :key="item.id">
                <button
                  type="button"
                  class="remote-row"
                  :aria-current="item.id === state?.currentId ? 'true' : undefined"
                  :disabled="!connected || busy"
                  @click="playQueueTrack(item.id)"
                >
                  <span class="remote-row-art"
                    ><span aria-hidden="true">♪</span
                    ><img
                      v-if="artwork(item.artwork)"
                      :src="artwork(item.artwork)"
                      alt=""
                      loading="lazy"
                      @error="hideArtwork"
                  /></span>
                  <span class="remote-row-info"
                    ><strong>{{ item.title }}</strong
                    ><span>{{ item.artist }}</span></span
                  >
                  <span class="remote-row-detail">{{
                    item.id === state?.currentId ? '当前' : formatTime(item.duration)
                  }}</span>
                </button>
              </li>
              <li v-if="!queue.length" class="remote-empty">电脑的待播队列还是空的。</li>
            </ul>
            <ul v-else-if="sheet === 'playlists'" class="remote-rows" aria-label="歌单列表">
              <li v-for="item in playlists" :key="item.id">
                <button
                  type="button"
                  class="remote-row"
                  :disabled="!connected || busy"
                  @click="openPlaylist(item.id)"
                >
                  <span class="remote-row-art"
                    ><span aria-hidden="true">♪</span
                    ><img
                      v-if="artwork(item.artwork)"
                      :src="artwork(item.artwork)"
                      alt=""
                      loading="lazy"
                      @error="hideArtwork"
                  /></span>
                  <span class="remote-row-info"
                    ><strong>{{ item.title }}</strong
                    ><span>{{ item.count }} 首歌曲</span></span
                  >
                  <span class="remote-row-detail" aria-hidden="true">›</span>
                </button>
              </li>
              <li v-if="!playlists.length" class="remote-empty">
                <span>{{
                  errorMessage ? '暂时无法获取电脑的歌单。' : '电脑还没有可用歌单。'
                }}</span>
                <button
                  v-if="connected"
                  type="button"
                  class="remote-pill"
                  :disabled="busy"
                  @click="openPlaylists()"
                >
                  重新加载
                </button>
              </li>
            </ul>
            <template v-else-if="playlist">
              <div class="remote-list-action">
                <button
                  type="button"
                  class="remote-pill"
                  :disabled="!connected || busy || !playlist.tracks.length"
                  @click="playPlaylist(playlist.id)"
                >
                  <PlayerGlyph name="play" /> 播放歌单
                </button>
              </div>
              <ul class="remote-rows" aria-label="歌单曲目">
                <li v-for="item in playlist.tracks" :key="item.id">
                  <button
                    type="button"
                    class="remote-row"
                    :disabled="!connected || busy"
                    @click="playPlaylist(playlist.id, item.id)"
                  >
                    <span class="remote-row-art"
                      ><span aria-hidden="true">♪</span
                      ><img
                        v-if="artwork(item.artwork)"
                        :src="artwork(item.artwork)"
                        alt=""
                        loading="lazy"
                        @error="hideArtwork"
                    /></span>
                    <span class="remote-row-info"
                      ><strong>{{ item.title }}</strong
                      ><span>{{ item.artist }}</span></span
                    >
                    <span class="remote-row-detail">{{ formatTime(item.duration) }}</span>
                  </button>
                </li>
                <li v-if="!playlist.tracks.length" class="remote-empty">这个歌单里暂无歌曲。</li>
              </ul>
            </template>

            <footer class="remote-sheet-footer">
              <span class="remote-row-info"
                ><strong>{{ track?.title || '暂未播放' }}</strong
                ><span>{{ track?.artist || linkText }}</span></span
              >
              <button
                type="button"
                class="remote-play remote-play-compact"
                :disabled="!canToggle"
                :aria-label="playing ? '暂停' : '播放'"
                @click="toggle"
              >
                <PlayerGlyph :name="playing ? 'pause' : 'play'" />
              </button>
            </footer>
          </section>
        </div>
      </Transition>
    </div>
  </main>
</template>
