import request from '@/utils/request'

export type Profile = {
  avatarUrl: string // 用户头像
  backgroundUrl: string // 用户背景图片
  nickname: string // 用户昵称
  createTime: number
  vipType: number
  userId: number // 用户id
  followeds: number // 粉丝数量
  followed?: boolean // 当前登录用户是否已关注
  follows?: number // 关注总数
  newFollows: number // 关注数量
  eventCount: number // 动态数量
  gender: number // 性别 0:保密 1:男性 2:女性
  province: number // 省份id
  city: number // 城市id
  signature: string // 用户签名
}
export interface getUserAccountRes {
  account: {
    anonimousUser: boolean // 是否匿名用户
    createTime: number
    vipType: number
    id: number // 用户id
  }
  code: number
  profile: Profile
}

export type User = {
  userId: number
  signature: string // 签名
  userName: string
  nickname: string // 账号昵称
  vipType: number // vip类型
  userType: number
  backgroundUrl: string // 用户背景
  avatarUrl: string // 用户头像
}
export interface getArtistDetailRes {
  message: string
  data: {
    artist: {
      albumSize: number
      alias: string[] // 歌手化名
      avatar: string // 歌手头像
      briefDesc: string
      cover: string
      id: number
      identifyTag: null | any
      identities: string[]
      musicSize: number
      mvSize: number
      name: string
      rank: { rank: number; type: number }
      transNames: any[]
    }
    blacklist: boolean
    eventCount: number
    identify: {
      actionUrl: string // 请求网易云音乐的链接
      imageDesc: string // 标签
      imageUrl: string // 标签图片
    }
    preferShow: number
    secondaryExpertIdentiy: {}[]
    showPriMsg: boolean
    user: undefined | User
    videoCount: number
    vipRights: {}
  }
  code: number
}

interface getUserDetailRes {
  code: number
  createDays: number
  createTime: number
  level: number // 等级
  profile: Profile | null
  userPoint: {
    balance: number
    blockBalance: number
    status: number
    updateTime: number
    userId: number
    version: number
  }
}
// 个人主页在页面内处理缺失和重试状态，保留 HTTP 状态以区分 404 与网络错误。
export const getUserDetail = (uid: number) =>
  request<{ uid: number }, getUserDetailRes>('/user/detail', 'get', {
    params: { uid },
    silentError: 'response'
  })

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined

export function isMissingUserProfile(error: unknown): boolean {
  const outer = asRecord(error)
  const response = asRecord(outer?.response)
  const payload = response?.data ?? error
  const data = asRecord(payload)
  const body = asRecord(data?.body)
  const statuses = [response?.status, outer?.status, data?.code, body?.code].map(Number)
  if (
    statuses.some((status) => status === 401 || status === 403 || status === 429 || status >= 500)
  )
    return false
  if (statuses.some((status) => status === 404 || status === 410)) return true

  return [body?.message, body?.msg, data?.message, data?.msg, outer?.message, payload].some(
    (value) =>
      typeof value === 'string' &&
      /(?:用户|账号|帐号|账户)(?:已(?:经)?|被)*(?:注销|删除|不存在)|(?:找不到|未找到)(?:该)?用户|(?:user|account)\s+(?:not found|does not exist|(?:has been |is |was )?deleted)/i.test(
        value
      )
  )
}

type FollowUserParams = { id: number; t: 0 | 1 }

export const setUserFollow = (uid: number, followed: boolean) =>
  request<FollowUserParams, { code: number }>('/follow', 'post', {
    data: { id: uid, t: followed ? 1 : 0 },
    silentError: true
  })

export interface ConnectionUser {
  userId: number
  nickname: string
  avatarUrl?: string
  signature?: string
}
interface UserFollowsResponse {
  code: number
  follow: ConnectionUser[]
  more?: boolean
}
interface UserFollowersResponse {
  code: number
  followeds: ConnectionUser[]
  more?: boolean
}
type ConnectionParams = { uid: number; limit: number; offset: number }

export const getUserFollows = (uid: number, limit = 30, offset = 0) =>
  request<ConnectionParams, UserFollowsResponse>('/user/follows', 'get', {
    handleAccessRestriction: true,
    params: { uid, limit, offset }
  })

export const getUserFollowers = (uid: number, limit = 30, offset = 0) =>
  request<ConnectionParams, UserFollowersResponse>('/user/followeds', 'get', {
    handleAccessRestriction: true,
    params: { uid, limit, offset }
  })

// 获取账号信息
export const getUserAccount = () => request<null, getUserAccountRes>('/user/account', 'get')

// 获取歌手详情
export const getArtistDetail = (id: number) =>
  request<{ id: number }, getArtistDetailRes>(`/artist/detail?id=${id}`, 'get')

// 获取用户绑定信息
export const getUserBinding = (uid: number) => request(`/user/binding?uid=${uid}`)
