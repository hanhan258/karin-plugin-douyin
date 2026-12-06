import fs from 'node:fs'
import path from 'node:path'
import { logger } from 'node-karin'
import { DATA_DIR, formatDateKey, formatTimeKey } from './sendLog.js'

export const INTERACTION_FILE = path.join(DATA_DIR, 'interactions.json')
const MAX_DAYS = 14

function defaultStore () {
  return {
    lastQqOpenId: '',
    days: {},
  }
}

function readStore () {
  try {
    if (!fs.existsSync(INTERACTION_FILE)) return defaultStore()
    const raw = JSON.parse(fs.readFileSync(INTERACTION_FILE, 'utf8'))
    if (!raw || typeof raw !== 'object') return defaultStore()
    return {
      lastQqOpenId: typeof raw.lastQqOpenId === 'string' ? raw.lastQqOpenId : '',
      days: raw.days && typeof raw.days === 'object' ? raw.days : {},
    }
  } catch (err) {
    logger.warn('[karin-plugin-douyin] 读取 interactions.json 失败:', err)
    return defaultStore()
  }
}

function writeStore (store) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    // 仅保留最近 MAX_DAYS 天，避免文件无限增长
    const dateKeys = Object.keys(store.days || {}).sort().reverse().slice(0, MAX_DAYS)
    const prunedDays = {}
    for (const k of dateKeys) {
      prunedDays[k] = store.days[k]
    }
    const next = {
      lastQqOpenId: store.lastQqOpenId || '',
      days: prunedDays,
    }
    fs.writeFileSync(INTERACTION_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch (err) {
    logger.warn('[karin-plugin-douyin] 写入 interactions.json 失败:', err)
  }
}

function ensureFriendEntry (store, dateKey, uid) {
  if (!store.days[dateKey] || typeof store.days[dateKey] !== 'object') {
    store.days[dateKey] = {}
  }
  if (!store.days[dateKey][uid] || typeof store.days[dateKey][uid] !== 'object') {
    store.days[dateKey][uid] = {
      name: '',
      sentCount: 0,
      receivedCount: 0,
      lastSentAt: 0,
      lastSentTime: '',
      lastSentText: '',
      lastReceivedAt: 0,
      lastReceivedTime: '',
      lastReceivedText: '',
    }
  }
  return store.days[dateKey][uid]
}

/**
 * 记录一次「我发给好友」的互动
 */
export function recordSentInteraction (uid, name = '', text = '', at = Date.now()) {
  const id = String(uid || '').trim()
  if (!id) return
  const store = readStore()
  const dateKey = formatDateKey(at)
  const entry = ensureFriendEntry(store, dateKey, id)
  if (name) entry.name = String(name)
  entry.sentCount = (Number(entry.sentCount) || 0) + 1
  entry.lastSentAt = at
  entry.lastSentTime = formatTimeKey(at)
  if (text) entry.lastSentText = String(text).slice(0, 200)
  writeStore(store)
}

/**
 * 记录一次「好友发给我」的互动
 */
export function recordReceivedInteraction (uid, name = '', text = '', at = Date.now()) {
  const id = String(uid || '').trim()
  if (!id) return
  const store = readStore()
  const dateKey = formatDateKey(at)
  const entry = ensureFriendEntry(store, dateKey, id)
  if (name) entry.name = String(name)
  entry.receivedCount = (Number(entry.receivedCount) || 0) + 1
  entry.lastReceivedAt = at
  entry.lastReceivedTime = formatTimeKey(at)
  if (text) entry.lastReceivedText = String(text).slice(0, 200)
  writeStore(store)
}

/**
 * 获取指定好友在某天（默认今天）的互动状态
 */
export function getFriendDayInteraction (uid, dateKey = formatDateKey()) {
  const id = String(uid || '').trim()
  const store = readStore()
  const raw = store.days?.[dateKey]?.[id]
  const sentCount = Number(raw?.sentCount) || 0
  const receivedCount = Number(raw?.receivedCount) || 0
  const meSent = sentCount > 0
  const peerSent = receivedCount > 0
  return {
    uid: id,
    name: String(raw?.name || ''),
    sentCount,
    receivedCount,
    meSent,
    peerSent,
    mutual: meSent && peerSent,
    lastSentAt: Number(raw?.lastSentAt) || 0,
    lastSentTime: String(raw?.lastSentTime || ''),
    lastSentText: String(raw?.lastSentText || ''),
    lastReceivedAt: Number(raw?.lastReceivedAt) || 0,
    lastReceivedTime: String(raw?.lastReceivedTime || ''),
    lastReceivedText: String(raw?.lastReceivedText || ''),
  }
}

/**
 * 获取指定日期所有好友的互动映射
 */
export function getDayInteractionMap (dateKey = formatDateKey()) {
  const store = readStore()
  return store.days?.[dateKey] || {}
}

/**
 * 获取昨天（或今天之前最近一次）发给该好友的文案，用于随机文案去重
 */
export function getRecentSentText (uid) {
  const id = String(uid || '').trim()
  if (!id) return ''
  const store = readStore()
  const today = formatDateKey()
  const dates = Object.keys(store.days || {}).sort().reverse()
  for (const d of dates) {
    if (d === today) continue
    const text = store.days?.[d]?.[id]?.lastSentText
    if (text) return String(text)
  }
  return ''
}

/**
 * 记录最近在 QQ 端触发插件的用户 OpenID（用于晚间续火花提醒自动回填）
 */
export function rememberLastQqOpenId (openId) {
  const id = String(openId || '').trim()
  if (!id) return
  const store = readStore()
  if (store.lastQqOpenId === id) return
  store.lastQqOpenId = id
  writeStore(store)
}

export function getLastQqOpenId () {
  return readStore().lastQqOpenId || ''
}
