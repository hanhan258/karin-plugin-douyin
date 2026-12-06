import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { logger } from 'node-karin'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = path.resolve(__dirname, '..')
export const CONFIG_FILE = path.join(PLUGIN_ROOT, 'config.json')
export const RESOURCES_DIR = path.join(PLUGIN_ROOT, 'resources')

export const DEFAULT_CONFIG = {
  closeFriendCount: 10,
  closeFriendIds: [],
  sparkRemind: {
    enabled: false,
    cron: '0 22 * * *',
    targetQq: '',
  },
  scheduledMessages: [],
}

/**
 * 将字符串或数组形式的 ID 列表解析为去重后的字符串数组
 * @param {string | string[] | undefined | null} input
 * @returns {string[]}
 */
export function parseIdList (input) {
  if (Array.isArray(input)) {
    return [...new Set(input.map((v) => String(v ?? '').trim()).filter(Boolean))]
  }
  if (typeof input === 'string') {
    return [
      ...new Set(
        input
          .split(/[\s,，;；\n\r]+/)
          .map((v) => v.trim())
          .filter(Boolean)
      ),
    ]
  }
  return []
}

/**
 * 将文案池或图片池字符串按 `||` 或换行拆分为候选项列表
 * @param {string | undefined | null} raw
 * @returns {string[]}
 */
export function parsePoolItems (raw) {
  if (typeof raw !== 'string') return []
  return raw
    .split(/\s*\|\|\s*|\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * 合并定时任务中的下拉选择好友 ID 与手动补充好友 ID
 * @param {{ friendIds?: string[], extraFriendIds?: string }} task
 * @returns {string[]}
 */
export function getTaskTargetIds (task) {
  return [...new Set([...parseIdList(task?.friendIds), ...parseIdList(task?.extraFriendIds)])]
}

/**
 * 规范化单条定时消息任务配置
 * @param {Record<string, any>} raw
 * @param {number} index
 */
export function normalizeScheduledTask (raw, index = 0) {
  const name = typeof raw?.name === 'string' && raw.name.trim()
    ? raw.name.trim()
    : `续火花任务 ${index + 1}`
  const enabled = Boolean(raw?.enabled)
  const cron = typeof raw?.cron === 'string' ? raw.cron.trim() : ''
  const friendIds = parseIdList(raw?.friendIds)
  const extraFriendIds = typeof raw?.extraFriendIds === 'string'
    ? raw.extraFriendIds.trim()
    : Array.isArray(raw?.extraFriendIds)
      ? parseIdList(raw.extraFriendIds).join(',')
      : ''
  const message = typeof raw?.message === 'string' ? raw.message : ''
  const imageUrl = typeof raw?.imageUrl === 'string' ? raw.imageUrl.trim() : ''
  const rawSkip = String(raw?.skipMode ?? 'mutual').trim()
  const skipMode = ['none', 'sent', 'mutual'].includes(rawSkip) ? rawSkip : 'mutual'

  const parsedJitter = Number(raw?.jitterMinutes)
  const jitterMinutes = Number.isFinite(parsedJitter) && parsedJitter >= 0
    ? Math.min(60, Math.round(parsedJitter))
    : 0

  const parsedDelay = Number(raw?.delayMs)
  const delayMs = Number.isFinite(parsedDelay) && parsedDelay >= 0
    ? Math.min(60000, Math.round(parsedDelay))
    : 1500

  return {
    name,
    enabled,
    cron,
    friendIds,
    extraFriendIds,
    message,
    imageUrl,
    skipMode,
    jitterMinutes,
    delayMs,
  }
}

/**
 * 规范化晚间未续火花提醒配置（兼容顶层扁平表单字段与嵌套对象）
 * @param {Record<string, any>} raw
 */
export function normalizeSparkRemind (raw) {
  const nested = raw?.sparkRemind && typeof raw.sparkRemind === 'object' ? raw.sparkRemind : {}
  const enabled = raw?.sparkRemindEnabled !== undefined
    ? Boolean(raw.sparkRemindEnabled)
    : Boolean(nested.enabled)
  const rawCron = raw?.sparkRemindCron !== undefined ? raw.sparkRemindCron : nested.cron
  const cron = typeof rawCron === 'string' && rawCron.trim()
    ? rawCron.trim()
    : DEFAULT_CONFIG.sparkRemind.cron
  const rawTarget = raw?.sparkRemindTargetQq !== undefined ? raw.sparkRemindTargetQq : nested.targetQq
  const targetQq = typeof rawTarget === 'string' ? rawTarget.trim() : ''

  return {
    enabled,
    cron,
    targetQq,
  }
}

/**
 * 规范化完整插件配置
 * @param {Record<string, any>} raw
 */
export function normalizeConfig (raw) {
  const parsedCount = Number.parseInt(String(raw?.closeFriendCount ?? ''), 10)
  const closeFriendCount = Number.isInteger(parsedCount) && parsedCount >= 1 && parsedCount <= 200
    ? parsedCount
    : DEFAULT_CONFIG.closeFriendCount

  const closeFriendIds = parseIdList(raw?.closeFriendIds)
  const sparkRemind = normalizeSparkRemind(raw)
  const scheduledMessages = Array.isArray(raw?.scheduledMessages)
    ? raw.scheduledMessages.map((item, idx) => normalizeScheduledTask(item, idx))
    : []

  return {
    closeFriendCount,
    closeFriendIds,
    sparkRemind,
    scheduledMessages,
  }
}

export function loadConfig () {
  try {
    if (!fs.existsSync(CONFIG_FILE)) {
      return {
        ...DEFAULT_CONFIG,
        closeFriendIds: [],
        sparkRemind: { ...DEFAULT_CONFIG.sparkRemind },
        scheduledMessages: [],
      }
    }
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    return normalizeConfig(raw)
  } catch (err) {
    logger.warn('[karin-plugin-douyin] 读取 config.json 失败，使用默认配置:', err)
    return {
      ...DEFAULT_CONFIG,
      closeFriendIds: [],
      sparkRemind: { ...DEFAULT_CONFIG.sparkRemind },
      scheduledMessages: [],
    }
  }
}

export function saveConfig (next) {
  const normalized = normalizeConfig(next)
  fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  return normalized
}
