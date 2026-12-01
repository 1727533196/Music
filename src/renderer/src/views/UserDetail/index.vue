<script setup lang="ts" name="detail">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { province } from 'province-city-china/data'
import UserDetailCard from '@/components/UserDetailCard/index.vue'
import UserDetailList from '@/components/UserDetailList/index.vue'
import { getUserDetail, isMissingUserProfile, setUserFollow, type Profile } from '@/api/user'
import { getUserPlayList, type PlayList } from '@/api/musicList'
import { list } from './config'
import { useUserInfo } from '@/store'
import { useSettings } from '@/store/settings'
import { useTheme } from '@/store/theme'

type TabsName = 'createSongList' | 'collectSongList' | 'createSpecial'
const route = useRoute()
const router = useRouter()
const store = useUserInfo()
const settings = useSettings()
const theme = useTheme()
const userId = computed(() => {
  const value = typeof route.query.uid === 'string' ? Number(route.query.uid) : 0
  return Number.isSafeInteger(value) && value > 0 ? value : 0
})
const state = reactive({
  userInfo: null as Profile | null,
  identify: { level: 0 },
  allPlayList: [] as PlayList[]
})
const activeName = ref<TabsName>('createSongList')
const profileLoading = ref(false)
const playlistLoading = ref(false)
const profileError = ref(false)
const playlistError = ref(false)
const profileUnavailable = ref(false)
const followPending = ref(false)
const followError = ref('')
const viewerId = computed(() => (store.isLogin ? store.profile.userId : null))
const showFollow = computed(() => !!state.userInfo && userId.value !== viewerId.value)
let profileVersion = 0
let playlistVersion = 0
const location = computed(
  () => (province.find((item) => +item.code === state.userInfo?.province) || {}).name || '未知'
)
const playList = computed(() =>
  state.allPlayList.filter((item) => {
    if (activeName.value === 'createSpecial') return false
    const creatorId = Number(item.creator?.userId)
    const isCreated =
      creatorId > 0
        ? creatorId === userId.value
        : userId.value === store.profile.userId
          ? !item.subscribed
          : !item.ordered
    return activeName.value === 'createSongList' ? isCreated : !isCreated
  })
)
async function loadProfile() {
  const uid = userId.value
  if (!uid || profileLoading.value || followPending.value) return
  const version = ++profileVersion
  profileLoading.value = true
  profileError.value = false
  try {
    const { profile, level } = await getUserDetail(uid)
    if (version !== profileVersion || uid !== userId.value) return
    if (profile?.userId !== uid) throw new Error('Missing user profile')
    state.userInfo = profile
    state.identify = { level }
    theme.change(profile.avatarUrl)
    return true
  } catch (error) {
    if (version !== profileVersion || uid !== userId.value) return
    if (isMissingUserProfile(error)) {
      profileUnavailable.value = true
      state.userInfo = null
      state.allPlayList = []
      playlistVersion++
      playlistLoading.value = playlistError.value = false
    } else {
      profileError.value = true
    }
  } finally {
    if (version === profileVersion) profileLoading.value = false
  }
}
async function loadPlaylists() {
  const uid = userId.value
  if (!uid || !state.userInfo || profileUnavailable.value || playlistLoading.value) return
  const version = ++playlistVersion
  playlistLoading.value = true
  playlistError.value = false
  try {
    const { playlist } = await getUserPlayList(uid, { silentError: true })
    if (version !== playlistVersion || uid !== userId.value) return
    if (!Array.isArray(playlist)) throw new Error('Missing user playlists')
    state.allPlayList = playlist
  } catch {
    if (version === playlistVersion) playlistError.value = true
  } finally {
    if (version === playlistVersion) playlistLoading.value = false
  }
}
async function refresh() {
  if (await loadProfile()) void loadPlaylists()
}
async function toggleFollow() {
  if (!showFollow.value || !state.userInfo || profileLoading.value || followPending.value) return
  if (!viewerId.value) {
    window.$login?.show()
    return
  }
  const uid = userId.value
  const viewer = viewerId.value
  const version = profileVersion
  const followed = !state.userInfo.followed
  const sameProfile = () =>
    version === profileVersion && uid === userId.value && viewer === viewerId.value
  followPending.value = true
  followError.value = ''
  try {
    const result = await setUserFollow(uid, followed)
    if (result?.code !== 200) throw new Error('Follow change rejected')
    if (!sameProfile() || !state.userInfo) return
    state.userInfo.followed = followed
    if (typeof state.userInfo.followeds === 'number') {
      state.userInfo.followeds = Math.max(0, state.userInfo.followeds + (followed ? 1 : -1))
    }
  } catch {
    if (sameProfile()) followError.value = `${followed ? '关注' : '取消关注'}失败，请稍后重试。`
  } finally {
    if (sameProfile()) followPending.value = false
  }
}
function goBack() {
  if (router.options.history.state.back) router.back()
  else void router.replace({ name: 'home' })
}
watch(
  [userId, viewerId, () => settings.state.baseUrl],
  () => {
    profileVersion++
    playlistVersion++
    state.userInfo = null
    state.allPlayList = []
    activeName.value = 'createSongList'
    profileLoading.value = playlistLoading.value = false
    profileError.value = playlistError.value = false
    profileUnavailable.value = followPending.value = false
    followError.value = ''
    void refresh()
  },
  { immediate: true, flush: 'sync' }
)
watch(
  () => store.userPlayListInfo,
  (playlists) => {
    if (!state.userInfo || userId.value !== viewerId.value) return
    playlistVersion++
    state.allPlayList = playlists
    playlistError.value = playlistLoading.value = false
  }
)
onBeforeUnmount(() => {
  profileVersion++
  playlistVersion++
})
</script>

<template>
  <div class="user-detail-container">
    <section v-if="!userId" class="page-state" role="status">
      <v-icon icon="mdi-account-question-outline" size="34" />
      <h1>无法打开个人主页</h1>
      <p>请从用户头像或账户菜单重新进入。</p>
      <button type="button" @click="goBack">返回</button>
    </section>
    <section v-else-if="profileUnavailable" class="page-state" role="status">
      <v-icon icon="mdi-account-off-outline" size="34" aria-hidden="true" />
      <h1>此账号已注销或不存在</h1>
      <p>无法查看该用户的个人主页和歌单。</p>
      <button type="button" @click="goBack">返回</button>
    </section>
    <template v-else>
      <div class="page-actions">
        <button
          type="button"
          class="refresh-button"
          :disabled="profileLoading || playlistLoading || followPending"
          @click="refresh"
        >
          <v-icon icon="mdi-refresh" size="16" />{{
            profileLoading || playlistLoading ? '刷新中…' : '刷新'
          }}
        </button>
      </div>
      <UserDetailCard
        v-if="state.userInfo"
        :location="location"
        :identify="state.identify"
        :user-info="state.userInfo"
        :show-follow="showFollow"
        :logged-in="!!viewerId"
        :follow-pending="followPending"
        :follow-disabled="profileLoading"
        :follow-error="followError"
        @toggle-follow="toggleFollow"
      />
      <div
        v-else-if="profileLoading"
        class="profile-skeleton"
        role="status"
        aria-label="正在加载用户信息"
      >
        <span class="skeleton-avatar"></span>
        <div><span></span><span></span><span></span></div>
      </div>
      <div v-if="profileError" class="inline-error profile-error" role="status">
        <span>{{
          state.userInfo ? '用户信息刷新失败，已保留当前内容。' : '暂时无法加载用户信息。'
        }}</span>
        <button type="button" :disabled="profileLoading || followPending" @click="refresh">
          重试
        </button>
      </div>
      <div v-if="playlistError" class="inline-error playlist-error" role="status">
        <span>{{
          state.allPlayList.length ? '歌单刷新失败，已保留当前内容。' : '暂时无法加载歌单。'
        }}</span>
        <button type="button" :disabled="playlistLoading" @click="loadPlaylists">重试</button>
      </div>
      <UserDetailList
        v-if="state.userInfo && (!playlistError || state.allPlayList.length)"
        v-model="activeName"
        :playList="playList"
        :list="list"
        :userId="userId"
        :loading="(profileLoading || playlistLoading) && !state.allPlayList.length"
      />
    </template>
  </div>
</template>

<style lang="less" scoped>
.user-detail-container {
  position: relative;
}
.page-actions {
  display: flex;
  justify-content: flex-end;
  padding: 14px var(--app-gutter) 0;
  margin-bottom: -8px;
}
.refresh-button,
.inline-error button,
.page-state button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 30px;
  padding: 0 10px;
  border: 1px solid var(--app-border);
  border-radius: 7px;
  background: transparent;
  color: var(--app-muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  &:hover:not(:disabled) {
    color: var(--app-text);
    background: var(--app-surface);
  }
  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
  &:focus-visible {
    outline: 2px solid var(--app-accent);
    outline-offset: 3px;
  }
}
.inline-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  margin: 20px var(--app-gutter);
  padding: 12px 14px;
  border: 1px solid var(--app-border);
  border-radius: 10px;
  color: var(--app-muted);
  font-size: 12px;
  line-height: 1.7;
  button {
    flex-shrink: 0;
    color: var(--app-accent);
  }
}
.page-state {
  display: flex;
  min-height: 330px;
  padding: 50px var(--app-gutter);
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--app-muted);
  text-align: center;
  h1 {
    color: var(--app-text);
    font-size: 20px;
    font-weight: 600;
  }
  p {
    font-size: 13px;
    line-height: 1.7;
  }
}
.profile-skeleton {
  display: flex;
  align-items: center;
  gap: 28px;
  padding: 28px var(--app-gutter) 30px;
  .skeleton-avatar {
    width: 152px;
    height: 152px;
    flex-shrink: 0;
    border-radius: 50%;
    background: var(--app-surface);
  }
  > div {
    flex: 1;
    min-width: 0;
    span {
      display: block;
      width: 70%;
      max-width: 320px;
      height: 14px;
      margin: 16px 0;
      border-radius: 5px;
      background: var(--app-surface);
      &:first-child {
        width: 45%;
        height: 27px;
      }
      &:last-child {
        width: 55%;
      }
    }
  }
}
@media (max-width: 650px) {
  .profile-skeleton {
    gap: 18px;
    .skeleton-avatar {
      width: 96px;
      height: 96px;
    }
  }
}
@media (max-width: 420px) {
  .profile-skeleton {
    gap: 14px;
    .skeleton-avatar {
      width: 72px;
      height: 72px;
    }
  }
}
</style>
