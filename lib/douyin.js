import { contactFriend, contactGroup, karin, segment } from 'node-karin'

/**
 * 查找已连接的抖音 Bot（通过 OneBots Douyin 适配器识别）
 */
export function findDouyinBot () {
  const bots = karin.getAllBot()
  return bots.find((bot) => {
    const name = String(bot?.adapter?.name ?? '').toLowerCase()
    const connect = String(bot?.adapter?.connect ?? '').toLowerCase()
    return name.includes('douyin') || connect.includes('/douyin/')
  })
}

/**
 * 查找已连接的 QQ 官方 Bot（用于将续火花提醒推送到 QQ）
 */
export function findQqBot () {
  const bots = karin.getAllBot()
  return bots.find((bot) => {
    const name = String(bot?.adapter?.name ?? '').toLowerCase()
    const connect = String(bot?.adapter?.connect ?? '').toLowerCase()
    return name.includes('qq') || connect.includes('bot.qq.com')
  })
}

/**
 * 标准化单个抖音好友信息
 * @param {Record<string, any>} friend
 * @param {number} index
 * @param {string} tag
 */
export function normalizeFriend (friend, index = 0, tag = '') {
  const uid = String(friend.userId || friend.user_id || friend.uin || '')
  const nick = String(friend.nick || friend.nickname || friend.name || uid).trim()
  const remark = String(friend.remark || '').trim()
  const displayName = remark || nick
  const subNick = remark && nick && remark !== nick ? nick : ''
  return {
    index,
    uid,
    nick,
    remark,
    displayName,
    subNick,
    tag,
  }
}

/**
 * 标准化单个抖音群聊信息
 * @param {Record<string, any>} group
 * @param {number} index
 */
export function normalizeGroup (group, index = 0) {
  const groupId = String(group.groupId || group.group_id || group.group_uin || '').trim()
  const groupName = String(group.groupName || group.group_name || group.groupRemark || groupId).trim()
  const rawCount = Number(group.memberCount ?? group.member_count ?? 0)
  const memberCount = Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : 0
  return {
    index,
    groupId,
    groupName,
    memberCount,
  }
}

/**
 * 获取抖音好友列表（安全包装，失败时返回空数组）
 * @param {boolean} refresh
 */
export async function fetchDouyinFriendsSafe (refresh = false) {
  const douyinBot = findDouyinBot()
  if (!douyinBot || typeof douyinBot.getFriendList !== 'function') {
    return []
  }
  try {
    const list = await douyinBot.getFriendList(refresh)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/**
 * 获取抖音群聊列表（安全包装，失败时返回空数组）
 * @param {boolean} refresh
 */
export async function fetchDouyinGroupsSafe (refresh = false) {
  const douyinBot = findDouyinBot()
  if (!douyinBot || typeof douyinBot.getGroupList !== 'function') {
    return []
  }
  try {
    const list = await douyinBot.getGroupList(refresh)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/**
 * 向指定抖音好友发送私聊文本消息
 * @param {any} douyinBot
 * @param {string} userId
 * @param {string} text
 */
export async function sendDouyinFriendText (douyinBot, userId, text) {
  const uid = String(userId).trim()
  if (!uid) {
    throw new Error('好友 UID 不能为空')
  }
  return douyinBot.sendMsg(contactFriend(uid), [segment.text(text)])
}

/**
 * 向指定抖音好友发送单张图片消息（抖音不支持图文混发，需单独发送）
 * @param {any} douyinBot
 * @param {string} userId
 * @param {string} file
 */
export async function sendDouyinFriendImage (douyinBot, userId, file) {
  const uid = String(userId).trim()
  if (!uid) {
    throw new Error('好友 UID 不能为空')
  }
  return douyinBot.sendMsg(contactFriend(uid), [segment.image(file)])
}

/**
 * 向指定抖音群聊发送文本消息
 * @param {any} douyinBot
 * @param {string} groupId
 * @param {string} text
 */
export async function sendDouyinGroupText (douyinBot, groupId, text) {
  const gid = String(groupId).trim()
  if (!gid) {
    throw new Error('群聊 ID 不能为空')
  }
  return douyinBot.sendMsg(contactGroup(gid), [segment.text(text)])
}

/**
 * 向指定抖音群聊发送单张图片消息（抖音不支持图文混发，需单独发送）
 * @param {any} douyinBot
 * @param {string} groupId
 * @param {string} file
 */
export async function sendDouyinGroupImage (douyinBot, groupId, file) {
  const gid = String(groupId).trim()
  if (!gid) {
    throw new Error('群聊 ID 不能为空')
  }
  return douyinBot.sendMsg(contactGroup(gid), [segment.image(file)])
}

/**
 * 按场景（friend / group）发送文本消息
 * @param {any} douyinBot
 * @param {'friend' | 'group'} scene
 * @param {string} targetId
 * @param {string} text
 */
export async function sendDouyinTargetText (douyinBot, scene, targetId, text) {
  if (scene === 'group') {
    return sendDouyinGroupText(douyinBot, targetId, text)
  }
  return sendDouyinFriendText(douyinBot, targetId, text)
}

/**
 * 提取 OneBot / 抖音适配器返回的真实错误原因（优先读取 err.cause.msg）
 * @param {any} err
 * @returns {string}
 */
export function formatSendError (err) {
  const cause = err?.cause
  const causeMsg = typeof cause === 'object' && cause !== null
    ? (cause.msg || cause.wording || cause.message || '')
    : (typeof cause === 'string' ? cause : '')
  if (causeMsg && String(causeMsg).trim()) {
    return String(causeMsg).trim()
  }
  const msg = err?.message || String(err || '未知错误')
  return String(msg).trim()
}
