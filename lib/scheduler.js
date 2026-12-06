import schedule from 'node-karin/schedule'
import { logger } from 'node-karin'
import { getTaskTargetIds, loadConfig } from './config.js'
import {
  fetchDouyinFriendsSafe,
  findDouyinBot,
  normalizeFriend,
  sendDouyinFriendText,
  sendDouyinTargetText,
} from './douyin.js'
import {
  appendSendLog,
  formatDateKey,
  formatDateTime,
  getLogsByDate,
  getTaskDaySummary,
  readSendLogs,
  updateFailedDeliveryStatus,
} from './sendLog.js'

const STATE_KEY = Symbol.for('karin-plugin-douyin:scheduler-state')

function getState () {
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = {
      /** @type {Map<number, { job: any, task: any }>} */
      jobs: new Map(),
      /** @type {Map<number, { at: number, success: number, failed: number, error?: string }>} */
      lastRuns: new Map(),
    }
  }
  return globalThis[STATE_KEY]
}

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 校验 Cron 表达式是否有效（支持标准 5 位或 6 位秒级 Cron）
 * @param {string} expr
 * @returns {{ valid: boolean, nextRun: Date | null, reason?: string }}
 */
export function validateCronExpression (expr) {
  const text = String(expr ?? '').trim()
  if (!text) {
    return { valid: false, nextRun: null, reason: 'Cron 表达式不能为空' }
  }
  const fields = text.split(/\s+/)
  if (fields.length !== 5 && fields.length !== 6) {
    return {
      valid: false,
      nextRun: null,
      reason: `Cron 表达式需要 5 位（分 时 日 月 周）或 6 位（秒 分 时 日 月 周），当前为 ${fields.length} 位`,
    }
  }

  let testJob = null
  try {
    testJob = schedule.scheduleJob(text, () => {})
    if (!testJob) {
      return { valid: false, nextRun: null, reason: 'Cron 表达式格式无效' }
    }
    const next = testJob.nextInvocation()
    const nextDate = next ? (typeof next.toDate === 'function' ? next.toDate() : new Date(next)) : null
    if (!nextDate || Number.isNaN(nextDate.getTime())) {
      return { valid: false, nextRun: null, reason: 'Cron 表达式没有有效的触发时间' }
    }
    return { valid: true, nextRun: nextDate }
  } catch (err) {
    return { valid: false, nextRun: null, reason: err?.message || 'Cron 表达式解析失败' }
  } finally {
    try {
      testJob?.cancel()
    } catch {
      // ignore
    }
  }
}

/**
 * 立即执行单条定时消息任务，并持久化发送日志
 * @param {ReturnType<typeof loadConfig>['scheduledMessages'][number]} task
 * @param {number} taskIndex
 * @param {'schedule' | 'manual'} trigger
 */
export async function executeScheduledTask (task, taskIndex = -1, trigger = 'schedule') {
  const state = getState()
  const label = task?.name || `任务 #${taskIndex + 1}`
  const targetIds = getTaskTargetIds(task)
  const template = String(task?.message ?? '').trim()

  if (targetIds.length === 0) {
    const errMsg = '未配置任何目标好友'
    logger.warn(`[karin-plugin-douyin] 定时任务「${label}」跳过：${errMsg}`)
    const now = Date.now()
    if (taskIndex >= 0) {
      state.lastRuns.set(taskIndex, { at: now, success: 0, failed: 0, error: errMsg })
    }
    appendSendLog({ at: now, taskName: label, trigger, total: 0, success: 0, failed: 0, error: errMsg, details: [] })
    return { ok: false, success: 0, failed: 0, total: 0, error: errMsg, details: [] }
  }

  if (!template) {
    const errMsg = '消息内容为空'
    logger.warn(`[karin-plugin-douyin] 定时任务「${label}」跳过：${errMsg}`)
    const now = Date.now()
    if (taskIndex >= 0) {
      state.lastRuns.set(taskIndex, { at: now, success: 0, failed: 0, error: errMsg })
    }
    appendSendLog({ at: now, taskName: label, trigger, total: targetIds.length, success: 0, failed: 0, error: errMsg, details: [] })
    return { ok: false, success: 0, failed: 0, total: targetIds.length, error: errMsg, details: [] }
  }

  const douyinBot = findDouyinBot()
  if (!douyinBot) {
    const errMsg = '未找到已连接的抖音 Bot'
    logger.warn(`[karin-plugin-douyin] 定时任务「${label}」执行失败：${errMsg}`)
    const now = Date.now()
    if (taskIndex >= 0) {
      state.lastRuns.set(taskIndex, { at: now, success: 0, failed: targetIds.length, error: errMsg })
    }
    appendSendLog({
      at: now,
      taskName: label,
      trigger,
      total: targetIds.length,
      success: 0,
      failed: targetIds.length,
      error: errMsg,
      details: targetIds.map((uid) => ({
        uid,
        name: uid,
        scene: 'friend',
        ok: false,
        text: template,
        error: errMsg,
      })),
    })
    return { ok: false, success: 0, failed: targetIds.length, total: targetIds.length, error: errMsg, details: [] }
  }

  // 拉取好友列表，用于 {name} 占位符替换以及发送日志展示可读昵称/备注
  const nameMap = new Map()
  const friends = await fetchDouyinFriendsSafe(false)
  for (const raw of friends) {
    const f = normalizeFriend(raw)
    if (f.uid) nameMap.set(f.uid, f.displayName)
  }

  const delayMs = Number.isFinite(task?.delayMs) && task.delayMs >= 0 ? task.delayMs : 1500
  let success = 0
  let failed = 0
  const details = []

  logger.info(`[karin-plugin-douyin] 开始执行定时任务「${label}」（${trigger === 'manual' ? '手动' : '定时'}），目标好友 ${targetIds.length} 位`)

  for (let i = 0; i < targetIds.length; i++) {
    const uid = targetIds[i]
    const displayName = nameMap.get(uid) || uid
    const text = template.replaceAll('{name}', displayName)

    try {
      await sendDouyinFriendText(douyinBot, uid, text)
      success++
      details.push({ uid, name: displayName, scene: 'friend', ok: true, text })
      logger.info(`[karin-plugin-douyin] 定时任务「${label}」已发送给好友 ${displayName} (${uid})`)
    } catch (err) {
      failed++
      const reason = err?.message || String(err)
      details.push({ uid, name: displayName, scene: 'friend', ok: false, text, error: reason })
      logger.error(`[karin-plugin-douyin] 定时任务「${label}」发送给好友 ${displayName} (${uid}) 失败:`, err)
    }

    if (i < targetIds.length - 1 && delayMs > 0) {
      await sleep(delayMs)
    }
  }

  const now = Date.now()
  const errorSummary = failed > 0 ? `${failed} 位发送失败` : ''
  if (taskIndex >= 0) {
    state.lastRuns.set(taskIndex, {
      at: now,
      success,
      failed,
      error: errorSummary || undefined,
    })
  }

  appendSendLog({
    at: now,
    taskName: label,
    trigger,
    total: targetIds.length,
    success,
    failed,
    error: errorSummary,
    details,
  })

  logger.info(`[karin-plugin-douyin] 定时任务「${label}」执行完成：成功 ${success} / 失败 ${failed}`)
  return {
    ok: failed === 0,
    success,
    failed,
    total: targetIds.length,
    details,
  }
}

/**
 * 重试发送指定的失败记录（支持好友私聊与群聊失败项）
 * @param {Array<ReturnType<import('./sendLog.js').getFailedDeliveries>[number]>} failedItems
 * @param {number} delayMs
 */
export async function retryFailedDeliveries (failedItems, delayMs = 1200) {
  if (!Array.isArray(failedItems) || failedItems.length === 0) {
    return { ok: true, total: 0, success: 0, failed: 0, error: '', details: [] }
  }

  const douyinBot = findDouyinBot()
  if (!douyinBot) {
    return {
      ok: false,
      total: failedItems.length,
      success: 0,
      failed: failedItems.length,
      error: '未找到已连接的抖音 Bot，无法重试发送。',
      details: [],
    }
  }

  let success = 0
  let failed = 0
  const details = []

  // 若待重试项里包含好友且消息内容中有 {name}（例如先前 Bot 离线时未替换），尝试补全名称
  const friendNameMap = new Map()
  if (failedItems.some((item) => item.scene !== 'group' && (item.name === item.uid || item.text.includes('{name}')))) {
    const friends = await fetchDouyinFriendsSafe(false)
    for (const raw of friends) {
      const f = normalizeFriend(raw)
      if (f.uid) friendNameMap.set(f.uid, f.displayName)
    }
  }

  for (let i = 0; i < failedItems.length; i++) {
    const item = failedItems[i]
    const displayName = item.scene === 'group'
      ? item.name
      : (friendNameMap.get(item.uid) || item.name || item.uid)
    const text = String(item.text || '').replaceAll('{name}', displayName).trim()

    if (!text) {
      const reason = '原消息内容为空，无法重试'
      failed++
      details.push({
        uid: item.uid,
        name: displayName,
        scene: item.scene,
        ok: false,
        text: '',
        error: reason,
        taskName: item.taskName,
      })
      updateFailedDeliveryStatus(item.logId, item.detailIndex, { ok: false, error: reason })
      continue
    }

    try {
      await sendDouyinTargetText(douyinBot, item.scene, item.uid, text)
      success++
      details.push({
        uid: item.uid,
        name: displayName,
        scene: item.scene,
        ok: true,
        text,
        error: '',
        taskName: item.taskName,
      })
      updateFailedDeliveryStatus(item.logId, item.detailIndex, { ok: true })
      logger.info(`[karin-plugin-douyin] 重试发送成功：${displayName} (${item.uid})`)
    } catch (err) {
      failed++
      const reason = err?.message || String(err)
      details.push({
        uid: item.uid,
        name: displayName,
        scene: item.scene,
        ok: false,
        text,
        error: reason,
        taskName: item.taskName,
      })
      updateFailedDeliveryStatus(item.logId, item.detailIndex, { ok: false, error: reason })
      logger.error(`[karin-plugin-douyin] 重试发送失败：${displayName} (${item.uid})`, err)
    }

    if (i < failedItems.length - 1 && delayMs > 0) {
      await sleep(delayMs)
    }
  }

  const taskNames = [...new Set(failedItems.map((i) => i.taskName).filter(Boolean))]
  const retryTaskName = taskNames.length === 1 ? `${taskNames[0]}（重试）` : '失败消息重试'

  appendSendLog({
    at: Date.now(),
    taskName: retryTaskName,
    trigger: 'retry',
    total: failedItems.length,
    success,
    failed,
    error: failed > 0 ? `${failed} 条重试仍失败` : '',
    details,
  })

  return {
    ok: failed === 0,
    total: failedItems.length,
    success,
    failed,
    error: failed > 0 ? `${failed} 条重试失败` : '',
    details,
  }
}

/**
 * 取消所有当前活跃的定时消息任务
 */
export function clearScheduledTasks () {
  const state = getState()
  for (const entry of state.jobs.values()) {
    try {
      entry.job?.cancel()
    } catch {
      // ignore
    }
  }
  state.jobs.clear()
}

/**
 * 根据 config.json 重新加载并注册全部定时消息任务
 */
export function reloadScheduledTasks () {
  clearScheduledTasks()
  const state = getState()
  const cfg = loadConfig()
  const tasks = cfg.scheduledMessages || []
  let activeCount = 0

  tasks.forEach((task, index) => {
    if (!task.enabled) return
    const check = validateCronExpression(task.cron)
    if (!check.valid) {
      logger.warn(`[karin-plugin-douyin] 定时任务「${task.name}」Cron 无效（${task.cron}）：${check.reason}`)
      return
    }
    const targetIds = getTaskTargetIds(task)
    if (targetIds.length === 0 || !task.message.trim()) {
      logger.warn(`[karin-plugin-douyin] 定时任务「${task.name}」缺少目标好友或消息内容，已跳过注册`)
      return
    }

    const job = schedule.scheduleJob(task.cron, () => {
      executeScheduledTask(task, index, 'schedule').catch((err) => {
        logger.error(`[karin-plugin-douyin] 定时任务「${task.name}」执行异常:`, err)
      })
    })

    if (job) {
      state.jobs.set(index, { job, task })
      activeCount++
      const next = job.nextInvocation()
      const nextStr = next ? formatLocalTime(typeof next.toDate === 'function' ? next.toDate() : new Date(next)) : '未知'
      logger.info(`[karin-plugin-douyin] 已注册定时任务「${task.name}」(${task.cron})，目标 ${targetIds.length} 人，下次触发: ${nextStr}`)
    }
  })

  return {
    total: tasks.length,
    active: activeCount,
  }
}

/**
 * 获取当前所有定时任务的运行状态（结合持久化日志统计今日是否已发送）
 */
export function getScheduledTaskStatuses () {
  const state = getState()
  const cfg = loadConfig()
  const todayKey = formatDateKey()
  const allLogs = readSendLogs()
  const todayLogs = getLogsByDate(todayKey)

  return (cfg.scheduledMessages || []).map((task, index) => {
    const entry = state.jobs.get(index)
    const next = entry?.job?.nextInvocation?.()
    const nextDate = next ? (typeof next.toDate === 'function' ? next.toDate() : new Date(next)) : null
    const targetIds = getTaskTargetIds(task)
    const today = getTaskDaySummary(task.name, todayKey, todayLogs)

    let lastRun = state.lastRuns.get(index) || null
    if (!lastRun) {
      const persistedLatest = allLogs.find((item) => item?.taskName === task.name)
      if (persistedLatest) {
        lastRun = {
          at: persistedLatest.at,
          success: persistedLatest.success,
          failed: persistedLatest.failed,
          error: persistedLatest.error || undefined,
        }
      }
    }

    return {
      index: index + 1,
      task,
      targetIds,
      running: Boolean(entry?.job),
      nextRunAt: nextDate ? formatLocalTime(nextDate) : null,
      lastRun,
      today,
    }
  })
}

export function formatLocalTime (date) {
  return formatDateTime(date)
}
