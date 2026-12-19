// One stroke family across the hero, fading into clear space behind the buttons.
const waves = document.querySelector('#waves')
for (let i = 0; i < 38; i++) {
  const f = i / 37
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  const line = `M -32 ${240 - f * 179}
    C 142 ${7 + f * 172} 236 ${403 - f * 151} 495 ${215 - f * 37}
    S 753 195 935 ${172 + f * 53}
    C 1147 ${222 + f * 142} 1227 ${40 + f * 167} 1472 ${237 - f * 145}`
  path.setAttribute('d', line)
  path.setAttribute('opacity', 0.16 + 0.25 * Math.sin(f * Math.PI))
  waves.append(path)
}

const gallery = document.querySelector('.gallery')
const stack = gallery.querySelector('.stack')
const screens = [...stack.querySelectorAll('.screen')]
const lyrics = stack.querySelector('video')
const motion = gallery.querySelector('.motion')
const viewer = document.querySelector('dialog')
const container = viewer.querySelector('.viewer')
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
let active = screens.findIndex((screen) => screen.dataset.side === 'front')
let animateLyrics = !reduced.matches
let inView = true

function syncVideo() {
  const hasVideo = screens[active].contains(lyrics)
  motion.hidden = !hasVideo
  if (hasVideo && animateLyrics && inView && !document.hidden && !viewer.open) {
    lyrics.play().catch(updateMotionButton)
  } else {
    lyrics.pause()
  }
}

function updateMotionButton() {
  motion.setAttribute('aria-label', lyrics.paused ? '播放歌词演示' : '暂停歌词演示')
  motion.querySelector('use').setAttribute('href', lyrics.paused ? '#play' : '#pause')
}

motion.addEventListener('click', () => {
  animateLyrics = lyrics.paused
  syncVideo()
})
lyrics.addEventListener('play', updateMotionButton)
lyrics.addEventListener('pause', updateMotionButton)
document.addEventListener('visibilitychange', syncVideo)
reduced.addEventListener('change', () => {
  animateLyrics = !reduced.matches
  syncVideo()
})
if ('IntersectionObserver' in window) {
  new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting
    syncVideo()
  }).observe(stack)
}

function selectScreen(index) {
  active = (index + screens.length) % screens.length
  screens.forEach((screen, i) => {
    const position = (i - active + screens.length) % screens.length
    screen.dataset.side = ['front', 'right', 'left'][position]
    screen.setAttribute('aria-label', (i === active ? '放大' : '查看') + screen.dataset.title)
  })
  gallery.querySelector('.current').textContent = screens[active].dataset.title
  syncVideo()
}

function enlarge() {
  const media = screens[active].firstElementChild.cloneNode(true)
  container.replaceChildren(media)
  viewer.showModal()
  syncVideo()
  if (media instanceof HTMLVideoElement) {
    media.controls = true
    media.currentTime = lyrics.currentTime
    if (animateLyrics) media.play().catch(() => {})
  }
}

viewer.querySelector('.close').addEventListener('click', () => viewer.close())
viewer.addEventListener('click', (event) => {
  if (event.target === viewer) viewer.close()
})
viewer.addEventListener('close', () => {
  const movie = container.querySelector('video')
  if (movie) {
    movie.pause()
    lyrics.currentTime = movie.currentTime
  }
  container.replaceChildren()
  syncVideo()
})

screens.forEach((screen, index) => {
  screen.addEventListener('click', () => (index === active ? enlarge() : selectScreen(index)))
})
gallery.querySelector('.zoom').addEventListener('click', enlarge)
gallery.querySelector('.previous').addEventListener('click', () => selectScreen(active - 1))
gallery.querySelector('.next').addEventListener('click', () => selectScreen(active + 1))
gallery.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  event.preventDefault()
  selectScreen(active + (event.key === 'ArrowLeft' ? -1 : 1))
  if (screens.includes(event.target)) screens[active].focus({ preventScroll: true })
})

let startX
stack.addEventListener(
  'touchstart',
  (event) => {
    startX = event.touches.length === 1 ? event.touches[0].clientX : null
  },
  { passive: true }
)
stack.addEventListener('touchend', (event) => {
  if (startX == null) return
  const dx = event.changedTouches[0].clientX - startX
  if (Math.abs(dx) > 44) selectScreen(active + (dx > 0 ? -1 : 1))
  startX = null
})
syncVideo()

const demo = document.querySelector('.demo video')
const watch = document.querySelector('.watch')
function showPoster() {
  demo.controls = false
  watch.hidden = false
}
showPoster()
watch.addEventListener('click', () => {
  watch.hidden = true
  demo.controls = true
  demo.play().catch(() => {
    /* Native controls remain available. */
  })
  demo.focus()
})
demo.addEventListener('ended', () => {
  demo.load()
  showPoster()
})

const pair = document.querySelector('#pair')
function showPairing() {
  if (location.hash === '#pair') pair.open = true
}
document.querySelector('.pairing').addEventListener('click', () => {
  pair.open = true
})
window.addEventListener('hashchange', showPairing)
showPairing()
