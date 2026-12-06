import fs from 'node:fs'
import path from 'node:path'
import { logger } from 'node-karin'
import { PLUGIN_ROOT } from './config.js'

export const DATA_DIR = path.join(PLUGIN_ROOT, 'data')
export const SEND_LOG_FILE = path.join(DATA_DIR, 'send-logs.json')
const MAX_LOGS = 300
const MAX_TEXT_LENGTH = 2000

const pad = (n) => String(n).padStart(2, '0')

export function formatDateKey (date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function formatTimeKey (date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function formatDateTime (date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return '未知'
  return `${formatDateKey(d)} ${formatTimeKey(d)}`
}

function writeSendLogs (logs) {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(SEND_LOG_FILE, `${JSON.stringify(logs.slice(0, MAX_LOGS), null, 2)}\n`, 'utf8')
}

/**
 * 读取全部持久化发送日志（按时间倒序）
 * @returns {Array<Record<string, any>>}
 */
export function readSendLogs () {
  try {
    if (!fs.existsSync(SEND_LOG_FILE)) return []
    const raw = JSON.parse(fs.readFileSync(SEND_LOG_FILE, 'utf8'))
    if (!Array.isArray(raw)) return []
    return raw.sort((a, b) => (Number(b?.at) || 0) - (Number(a?.at) || 0))
  } catch (err) {
    logger.warn('[karin-plugin-douyin] 读取 send-logs.json 失败:', err)
    return []
  }
}

/**
 * 追加一条发送日志并落盘（最多保留 MAX_LOGS 条）
 * @param {{
 *   at?: number,
 *   taskName: string,
 *   trigger?: 'schedule' | 'manual' | 'retry',
 *   total: number,
 *   success: number,
 *   failed: number,
 *   error?: string,
 *   details?: Array<{
 *     uid: string,
 *     name?: string,
 *     scene?: 'friend' | 'group',
 *     ok: boolean,
 *     text?: string,
 *     error?: string
 *   }>
 * }} entry
 */
export function appendSendLog (entry) {
  const at = typeof entry?.at === 'number' && Number.isFinite(entry.at) ? entry.at : Date.now()
  const trigger = entry?.trigger === 'manual'
    ? 'manual'
    : entry?.trigger === 'retry'
      ? 'retry'
      : 'schedule'

  const record = {
    id: `${at}-${Math.random().toString(36).slice(2, 7)}`,
    at,
    date: formatDateKey(at),
    time: formatTimeKey(at),
    taskName: String(entry?.taskName || '未命名任务'),
    trigger,
    total: Number(entry?.total) || 0,
    success: Number(entry?.success) || 0,
    failed: Number(entry?.failed) || 0,
    skipped: Number(entry?.skipped) || 0,
    error: String(entry?.error || ''),
    details: Array.isArray(entry?.details)
      ? entry.details.map((d) => ({
          uid: String(d?.uid || ''),
          name: String(d?.name || d?.uid || ''),
          scene: d?.scene === 'group' ? 'group' : 'friend',
          ok: Boolean(d?.ok),
          skipped: Boolean(d?.skipped),
          text: String(d?.text || '').slice(0, MAX_TEXT_LENGTH),
          imageUrl: String(d?.imageUrl || '').slice(0, 500),
          error: String(d?.error || ''),
          resolved: Boolean(d?.ok || d?.skipped),
          resolvedAt: 0,
          retryCount: 0,
        }))
      : [],
  }

  try {
    const existing = readSendLogs()
    writeSendLogs([record, ...existing])
  } catch (err) {
    logger.warn('[karin-plugin-douyin] 写入 send-logs.json 失败:', err)
  }

  return record
}

/**
 * 查询指定日期（YYYY-MM-DD）的发送日志
 * @param {string} dateKey
 */
export function getLogsByDate (dateKey = formatDateKey()) {
  const target = String(dateKey || '').trim() || formatDateKey()
  return readSendLogs().filter((item) => item?.date === target)
}

/**
 * 获取最近 N 条发送日志
 * @param {number} limit
 */
export function getRecentLogs (limit = 20) {
  return readSendLogs().slice(0, Math.max(1, limit))
}

/**
 * 获取失败发送记录列表（默认仅返回尚未重试成功的失败项，按时间倒序编号）
 * @param {{ dateKey?: string | null, includeResolved?: boolean }} [options]
 */
export function getFailedDeliveries (options = {}) {
  const { dateKey = null, includeResolved = false } = options
  const logs = dateKey ? getLogsByDate(dateKey) : readSendLogs()
  const items = []

  for (const log of logs) {
    // 重试日志本身不重复作为待重试源，原失败记录会被直接更新状态
    if (log?.trigger === 'retry') continue
    const details = Array.isArray(log?.details) ? log.details : []
    for (let detailIndex = 0; detailIndex < details.length; detailIndex++) {
      const detail = details[detailIndex]
      if (!detail || detail.ok || detail.skipped) continue
      if (!includeResolved && detail.resolved) continue
      if (!detail.uid) continue

      items.push({
        index: items.length + 1,
        logId: String(log.id || ''),
        detailIndex,
        at: Number(log.at) || 0,
        date: String(log.date || ''),
        time: String(log.time || ''),
        taskName: String(log.taskName || '未命名任务'),
        trigger: String(log.trigger || 'schedule'),
        scene: detail.scene === 'group' ? 'group' : 'friend',
        uid: String(detail.uid),
        name: String(detail.name || detail.uid),
        text: String(detail.text || ''),
        imageUrl: String(detail.imageUrl || ''),
        error: String(detail.error || log.error || '发送失败'),
        retryCount: Number(detail.retryCount) || 0,
        resolved: Boolean(detail.resolved),
        resolvedAt: Number(detail.resolvedAt) || 0,
      })
    }
  }

  return items
}

/**
 * 更新某条失败记录的重试结果（成功则标记 resolved，失败则记录最新错误与重试次数）
 * @param {string} logId
 * @param {number} detailIndex
 * @param {{ ok: boolean, error?: string }} outcome
 */
export function updateFailedDeliveryStatus (logId, detailIndex, outcome) {
  try {
    const logs = readSendLogs()
    const targetLog = logs.find((item) => String(item?.id || '') === String(logId))
    if (!targetLog || !Array.isArray(targetLog.details)) return false
    const detail = targetLog.details[detailIndex]
    if (!detail) return false

    detail.retryCount = (Number(detail.retryCount) || 0) + 1
    if (outcome.ok) {
      detail.resolved = true
      detail.resolvedAt = Date.now()
    } else if (outcome.error) {
      detail.error = String(outcome.error)
    }

    writeSendLogs(logs)
    return true
  } catch (err) {
    logger.warn('[karin-plugin-douyin] 更新失败记录状态失败:', err)
    return false
  }
}

/**
 * 统计指定任务在某一天（默认今天）的发送情况
 * @param {string} taskName
 * @param {string} dateKey
 * @param {Array<Record<string, any>>} [cachedLogs]
 */
export function getTaskDaySummary (taskName, dateKey = formatDateKey(), cachedLogs = null) {
  const logs = (cachedLogs || getLogsByDate(dateKey)).filter((item) => item?.taskName === taskName)
  let successCount = 0
  let failedCount = 0
  for (const item of logs) {
    successCount += Number(item?.success) || 0
    failedCount += Number(item?.failed) || 0
  }
  const latest = logs[0] || null
  return {
    sentToday: successCount > 0,
    attemptedToday: logs.length > 0,
    runCount: logs.length,
    successCount,
    failedCount,
    lastTime: latest?.time || '',
    lastError: latest?.error || '',
  }
}
