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
    : `定时消息 ${index + 1}`
  const enabled = Boolean(raw?.enabled)
  const cron = typeof raw?.cron === 'string' ? raw.cron.trim() : ''
  const friendIds = parseIdList(raw?.friendIds)
  const extraFriendIds = typeof raw?.extraFriendIds === 'string'
    ? raw.extraFriendIds.trim()
    : Array.isArray(raw?.extraFriendIds)
      ? parseIdList(raw.extraFriendIds).join(',')
      : ''
  const message = typeof raw?.message === 'string' ? raw.message : ''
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
    delayMs,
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
  const scheduledMessages = Array.isArray(raw?.scheduledMessages)
    ? raw.scheduledMessages.map((item, idx) => normalizeScheduledTask(item, idx))
    : []

  return {
    closeFriendCount,
    closeFriendIds,
    scheduledMessages,
  }
}

export function loadConfig () {
  try {
    if (!fs.existsSync(CONFIG_FILE)) {
      return { ...DEFAULT_CONFIG, closeFriendIds: [], scheduledMessages: [] }
    }
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    return normalizeConfig(raw)
  } catch (err) {
    logger.warn('[karin-plugin-douyin] 读取 config.json 失败，使用默认配置:', err)
    return { ...DEFAULT_CONFIG, closeFriendIds: [], scheduledMessages: [] }
  }
}

export function saveConfig (next) {
  const normalized = normalizeConfig(next)
  fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  return normalized
}
