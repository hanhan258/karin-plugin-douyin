import schedule from 'node-karin/schedule'
import { contactFriend, logger, segment } from 'node-karin'
import { getTaskTargetIds, loadConfig, parsePoolItems } from './config.js'
import {
  fetchDouyinFriendsSafe,
  findDouyinBot,
  findQqBot,
  formatSendError,
  normalizeFriend,
  sendDouyinFriendImage,
  sendDouyinFriendText,
  sendDouyinTargetText,
} from './douyin.js'
import {
  getDayInteractionMap,
  getFriendDayInteraction,
  getLastQqOpenId,
  getRecentSentText,
  recordSentInteraction,
} from './interaction.js'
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
      /** @type {any} */
      remindJob: null,
      /** @type {Set<NodeJS.Timeout>} */
      pendingTimers: new Set(),
      /** @type {Map<number, { at: number, success: number, failed: number, skipped?: number, error?: string }>} */
      lastRuns: new Map(),
    }
  }
  if (!globalThis[STATE_KEY].pendingTimers) {
    globalThis[STATE_KEY].pendingTimers = new Set()
  }
  return globalThis[STATE_KEY]
}

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 从文案池中为指定好友随机挑选一条，尽量避免与前一天重复
 * @param {string[]} pool
 * @param {string} displayName
 * @param {string} uid
 */
function pickMessageForFriend (pool, displayName, uid) {
  if (pool.length === 0) return ''
  const rendered = pool.map((tpl) => tpl.replaceAll('{name}', displayName))
  if (rendered.length === 1) return rendered[0]

  const prev = getRecentSentText(uid)
  const candidates = prev ? rendered.filter((item) => item !== prev) : rendered
  const finalPool = candidates.length > 0 ? candidates : rendered
  return finalPool[Math.floor(Math.random() * finalPool.length)]
}

/**
 * 从图片池随机挑选一张
 * @param {string[]} pool
 */
function pickRandomItem (pool) {
  if (pool.length === 0) return ''
  return pool[Math.floor(Math.random() * pool.length)]
}

/**
 * 根据 skipMode 判断某位好友今天是否应跳过发送
 * @param {'none' | 'sent' | 'mutual'} skipMode
 * @param {string} uid
 * @param {string} todayKey
 */
function shouldSkipFriendToday (skipMode, uid, todayKey) {
  if (!skipMode || skipMode === 'none') return { skip: false, reason: '' }
  const stat = getFriendDayInteraction(uid, todayKey)
  if (skipMode === 'mutual' && stat.mutual) {
    return { skip: true, reason: '今日双方已续火花' }
  }
  if (skipMode === 'sent' && stat.meSent) {
    return { skip: true, reason: '今日已发送过消息' }
  }
  return { skip: false, reason: '' }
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
 * 立即执行单条定时消息（续火花）任务，并持久化发送日志与互动状态
 * @param {ReturnType<typeof loadConfig>['scheduledMessages'][number]} task
 * @param {number} taskIndex
 * @param {'schedule' | 'manual'} trigger
 */
export async function executeScheduledTask (task, taskIndex = -1, trigger = 'schedule') {
  const state = getState()
  const label = task?.name || `任务 #${taskIndex + 1}`
  const targetIds = getTaskTargetIds(task)
  const textPool = parsePoolItems(task?.message)
  const imagePool = parsePoolItems(task?.imageUrl)

  if (targetIds.length === 0) {
    const errMsg = '未配置任何目标好友'
    logger.warn(`[karin-plugin-douyin] 定时任务「${label}」跳过：${errMsg}`)
    const now = Date.now()
    if (taskIndex >= 0) {
      state.lastRuns.set(taskIndex, { at: now, success: 0, failed: 0, skipped: 0, error: errMsg })
    }
    appendSendLog({ at: now, taskName: label, trigger, total: 0, success: 0, failed: 0, skipped: 0, error: errMsg, details: [] })
    return { ok: false, success: 0, failed: 0, skipped: 0, total: 0, error: errMsg, details: [] }
  }

  if (textPool.length === 0 && imagePool.length === 0) {
    const errMsg = '消息内容和图片均为空'
    logger.warn(`[karin-plugin-douyin] 定时任务「${label}」跳过：${errMsg}`)
    const now = Date.now()
    if (taskIndex >= 0) {
      state.lastRuns.set(taskIndex, { at: now, success: 0, failed: 0, skipped: 0, error: errMsg })
    }
    appendSendLog({ at: now, taskName: label, trigger, total: targetIds.length, success: 0, failed: 0, skipped: 0, error: errMsg, details: [] })
    return { ok: false, success: 0, failed: 0, skipped: 0, total: targetIds.length, error: errMsg, details: [] }
  }

  const douyinBot = findDouyinBot()
  if (!douyinBot) {
    const errMsg = '未找到已连接的抖音 Bot'
    logger.warn(`[karin-plugin-douyin] 定时任务「${label}」执行失败：${errMsg}`)
    const now = Date.now()
    if (taskIndex >= 0) {
      state.lastRuns.set(taskIndex, { at: now, success: 0, failed: targetIds.length, skipped: 0, error: errMsg })
    }
    appendSendLog({
      at: now,
      taskName: label,
      trigger,
      total: targetIds.length,
      success: 0,
      failed: targetIds.length,
      skipped: 0,
      error: errMsg,
      details: targetIds.map((uid) => ({
        uid,
        name: uid,
        scene: 'friend',
        ok: false,
        text: textPool[0] || '',
        imageUrl: imagePool[0] || '',
        error: errMsg,
      })),
    })
    return { ok: false, success: 0, failed: targetIds.length, skipped: 0, total: targetIds.length, error: errMsg, details: [] }
  }

  // 拉取好友列表，用于 {name} 占位符替换以及发送日志展示可读昵称/备注
  const nameMap = new Map()
  const friends = await fetchDouyinFriendsSafe(false)
  for (const raw of friends) {
    const f = normalizeFriend(raw)
    if (f.uid) nameMap.set(f.uid, f.displayName)
  }

  const todayKey = formatDateKey()
  const skipMode = task?.skipMode || 'none'
  const baseDelayMs = Number.isFinite(task?.delayMs) && task.delayMs >= 0 ? task.delayMs : 1500
  let success = 0
  let failed = 0
  let skipped = 0
  const details = []

  logger.info(`[karin-plugin-douyin] 开始执行定时任务「${label}」（${trigger === 'manual' ? '手动' : '定时'}），目标好友 ${targetIds.length} 位，跳过策略: ${skipMode}`)

  for (let i = 0; i < targetIds.length; i++) {
    const uid = targetIds[i]
    const displayName = nameMap.get(uid) || uid

    const skipCheck = shouldSkipFriendToday(skipMode, uid, todayKey)
    if (skipCheck.skip) {
      skipped++
      details.push({
        uid,
        name: displayName,
        scene: 'friend',
        ok: false,
        skipped: true,
        text: '',
        error: skipCheck.reason,
      })
      logger.info(`[karin-plugin-douyin] 定时任务「${label}」跳过好友 ${displayName} (${uid})：${skipCheck.reason}`)
      continue
    }

    const text = pickMessageForFriend(textPool, displayName, uid)
    const imageUrl = pickRandomItem(imagePool)

    try {
      if (text) {
        await sendDouyinFriendText(douyinBot, uid, text)
      }
      if (imageUrl) {
        if (text) await sleep(700)
        await sendDouyinFriendImage(douyinBot, uid, imageUrl)
      }
      success++
      const logText = text || (imageUrl ? '[图片]' : '')
      recordSentInteraction(uid, displayName, logText)
      details.push({
        uid,
        name: displayName,
        scene: 'friend',
        ok: true,
        text: logText,
        imageUrl,
      })
      logger.info(`[karin-plugin-douyin] 定时任务「${label}」已发送给好友 ${displayName} (${uid})${imageUrl ? '（含图片）' : ''}`)
    } catch (err) {
      failed++
      const reason = formatSendError(err)
      details.push({
        uid,
        name: displayName,
        scene: 'friend',
        ok: false,
        text,
        imageUrl,
        error: reason,
      })
      logger.error(`[karin-plugin-douyin] 定时任务「${label}」发送给好友 ${displayName} (${uid}) 失败:`, err)
    }

    if (i < targetIds.length - 1 && baseDelayMs > 0) {
      // 加入 1.0x ~ 1.5x 的轻微随机间隔，避免固定节拍发消息
      const jitteredDelay = Math.round(baseDelayMs * (1 + Math.random() * 0.5))
      await sleep(jitteredDelay)
    }
  }

  const now = Date.now()
  const errorSummary = failed > 0 ? `${failed} 位发送失败` : ''
  if (taskIndex >= 0) {
    state.lastRuns.set(taskIndex, {
      at: now,
      success,
      failed,
      skipped,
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
    skipped,
    error: errorSummary,
    details,
  })

  logger.info(`[karin-plugin-douyin] 定时任务「${label}」执行完成：成功 ${success} / 跳过 ${skipped} / 失败 ${failed}`)
  return {
    ok: failed === 0,
    success,
    failed,
    skipped,
    total: targetIds.length,
    details,
  }
}

/**
 * 构建今日续火花互动汇总（覆盖密友列表 + 定时任务目标好友）
 */
export async function buildTodaySparkReport () {
  const cfg = loadConfig()
  const todayKey = formatDateKey()
  const rawFriends = await fetchDouyinFriendsSafe(false)
  const friendMap = new Map()
  const orderedFriends = []

  for (let i = 0; i < rawFriends.length; i++) {
    const f = normalizeFriend(rawFriends[i], i + 1)
    if (f.uid && !friendMap.has(f.uid)) {
      friendMap.set(f.uid, f)
      orderedFriends.push(f)
    }
  }

  // 合并关注名单：指定密友 + 所有定时任务目标好友；若均为空则取置顶前 closeFriendCount 位
  const trackedSet = new Set([
    ...(cfg.closeFriendIds || []),
    ...(cfg.scheduledMessages || []).flatMap((t) => getTaskTargetIds(t)),
  ])
  if (trackedSet.size === 0) {
    for (const f of orderedFriends.slice(0, cfg.closeFriendCount)) {
      trackedSet.add(f.uid)
    }
  }

  const dayMap = getDayInteractionMap(todayKey)
  const items = []

  for (const uid of trackedSet) {
    const f = friendMap.get(uid)
    const raw = dayMap[uid]
    const meSent = (Number(raw?.sentCount) || 0) > 0
    const peerSent = (Number(raw?.receivedCount) || 0) > 0
    const mutual = meSent && peerSent

    let status = 'none'
    let statusText = '今日未互动'
    let badgeClass = 'none'
    let sortRank = 3

    if (mutual) {
      status = 'mutual'
      statusText = '已续火花'
      badgeClass = 'mutual'
      sortRank = 0
    } else if (meSent) {
      status = 'sent'
      statusText = '等TA回复'
      badgeClass = 'sent'
      sortRank = 1
    } else if (peerSent) {
      status = 'received'
      statusText = '待我回复'
      badgeClass = 'received'
      sortRank = 2
    }

    items.push({
      uid,
      displayName: f?.displayName || raw?.name || uid,
      subNick: f?.subNick || '',
      status,
      statusText,
      badgeClass,
      sortRank,
      meSent,
      peerSent,
      mutual,
      lastSentTime: String(raw?.lastSentTime || ''),
      lastReceivedTime: String(raw?.lastReceivedTime || ''),
      lastSentText: String(raw?.lastSentText || ''),
    })
  }

  // 未互动 / 待回复优先排前面，还是已续放前面？把「待我回复 → 今日未互动 → 等TA回复 → 已续火花」排序方便一眼处理未续的人
  const priorityOrder = { received: 0, none: 1, sent: 2, mutual: 3 }
  items.sort((a, b) => priorityOrder[a.status] - priorityOrder[b.status])

  const mutualCount = items.filter((i) => i.mutual).length
  const sentOnlyCount = items.filter((i) => i.status === 'sent').length
  const needReplyCount = items.filter((i) => i.status === 'received').length
  const untouchedCount = items.filter((i) => i.status === 'none').length

  return {
    dateKey: todayKey,
    total: items.length,
    mutualCount,
    sentOnlyCount,
    needReplyCount,
    untouchedCount,
    items,
  }
}

/**
 * 执行晚间未续火花提醒（推送到 QQ）
 */
export async function sendSparkReminderToQq () {
  const cfg = loadConfig()
  const targetQq = cfg.sparkRemind?.targetQq || getLastQqOpenId()
  if (!targetQq) {
    logger.warn('[karin-plugin-douyin] 晚间续火花提醒跳过：未配置接收 QQ OpenID（请先在 QQ 给机器人发一次指令或在 WebUI 填写）')
    return { ok: false, reason: '未配置接收 QQ OpenID' }
  }

  const qqBot = findQqBot()
  if (!qqBot) {
    logger.warn('[karin-plugin-douyin] 晚间续火花提醒跳过：未找到已连接的 QQ Bot')
    return { ok: false, reason: 'QQ Bot 未在线' }
  }

  const report = await buildTodaySparkReport()
  const pending = report.items.filter((i) => !i.mutual)
  if (pending.length === 0) {
    logger.info('[karin-plugin-douyin] 今日全部关注密友均已双向续火花，无需推送提醒')
    return { ok: true, skipped: true }
  }

  const needReply = pending.filter((i) => i.status === 'received')
  const untouched = pending.filter((i) => i.status === 'none')
  const waitPeer = pending.filter((i) => i.status === 'sent')

  const lines = [
    `🔥 抖音续火花提醒（${report.dateKey}）`,
    `今日双向已续：${report.mutualCount}/${report.total} 位，还有 ${pending.length} 位未完成双向互动：`,
  ]
  if (needReply.length > 0) {
    lines.push(`📩 对方已发、待你回复：${needReply.map((i) => i.displayName).join('、')}`)
  }
  if (untouched.length > 0) {
    lines.push(`❄️ 今日双方均未发：${untouched.map((i) => i.displayName).join('、')}`)
  }
  if (waitPeer.length > 0) {
    lines.push(`📤 你已发、等对方回：${waitPeer.map((i) => i.displayName).join('、')}`)
  }
  lines.push('发送「#抖音火花」查看详细卡片，或「#抖音私发 备注 内容」快捷补发。')

  try {
    await qqBot.sendMsg(contactFriend(targetQq), [segment.text(lines.join('\n'))])
    logger.info(`[karin-plugin-douyin] 已向 QQ (${targetQq}) 推送晚间续火花提醒（未双向 ${pending.length} 位）`)
    return { ok: true, pendingCount: pending.length }
  } catch (err) {
    const reason = formatSendError(err)
    logger.error(`[karin-plugin-douyin] 向 QQ (${targetQq}) 推送续火花提醒失败:`, err)
    return { ok: false, reason }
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
    const imageUrl = String(item.imageUrl || '').trim()

    if (!text && !imageUrl) {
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
      if (text) {
        await sendDouyinTargetText(douyinBot, item.scene, item.uid, text)
      }
      if (imageUrl && item.scene !== 'group') {
        if (text) await sleep(700)
        await sendDouyinFriendImage(douyinBot, item.uid, imageUrl)
      }
      success++
      if (item.scene !== 'group') {
        recordSentInteraction(item.uid, displayName, text || '[图片]')
      }
      details.push({
        uid: item.uid,
        name: displayName,
        scene: item.scene,
        ok: true,
        text: text || '[图片]',
        imageUrl,
        error: '',
        taskName: item.taskName,
      })
      updateFailedDeliveryStatus(item.logId, item.detailIndex, { ok: true })
      logger.info(`[karin-plugin-douyin] 重试发送成功：${displayName} (${item.uid})`)
    } catch (err) {
      failed++
      const reason = formatSendError(err)
      details.push({
        uid: item.uid,
        name: displayName,
        scene: item.scene,
        ok: false,
        text,
        imageUrl,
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
 * 取消所有当前活跃的定时消息任务、晚间提醒及待执行的随机延迟定时器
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

  if (state.remindJob) {
    try {
      state.remindJob.cancel()
    } catch {
      // ignore
    }
    state.remindJob = null
  }

  for (const timer of state.pendingTimers) {
    clearTimeout(timer)
  }
  state.pendingTimers.clear()
}

/**
 * 根据 config.json 重新加载并注册全部定时消息任务与晚间续火花提醒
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
    const hasContent = parsePoolItems(task.message).length > 0 || parsePoolItems(task.imageUrl).length > 0
    if (targetIds.length === 0 || !hasContent) {
      logger.warn(`[karin-plugin-douyin] 定时任务「${task.name}」缺少目标好友或消息内容，已跳过注册`)
      return
    }

    const job = schedule.scheduleJob(task.cron, () => {
      const jitterMs = task.jitterMinutes > 0
        ? Math.floor(Math.random() * task.jitterMinutes * 60 * 1000)
        : 0

      const runNow = () => {
        executeScheduledTask(task, index, 'schedule').catch((err) => {
          logger.error(`[karin-plugin-douyin] 定时任务「${task.name}」执行异常:`, err)
        })
      }

      if (jitterMs > 0) {
        logger.info(`[karin-plugin-douyin] 定时任务「${task.name}」触发，随机延迟 ${Math.round(jitterMs / 1000)} 秒后发送`)
        const timer = setTimeout(() => {
          state.pendingTimers.delete(timer)
          runNow()
        }, jitterMs)
        state.pendingTimers.add(timer)
      } else {
        runNow()
      }
    })

    if (job) {
      state.jobs.set(index, { job, task })
      activeCount++
      const next = job.nextInvocation()
      const nextStr = next ? formatLocalTime(typeof next.toDate === 'function' ? next.toDate() : new Date(next)) : '未知'
      logger.info(`[karin-plugin-douyin] 已注册定时任务「${task.name}」(${task.cron})，目标 ${targetIds.length} 人，跳过策略 ${task.skipMode}，随机抖动 0-${task.jitterMinutes} 分钟，下次触发: ${nextStr}`)
    }
  })

  // 注册晚间未续火花提醒
  let remindActive = false
  if (cfg.sparkRemind?.enabled) {
    const check = validateCronExpression(cfg.sparkRemind.cron)
    if (check.valid) {
      const job = schedule.scheduleJob(cfg.sparkRemind.cron, () => {
        sendSparkReminderToQq().catch((err) => {
          logger.error('[karin-plugin-douyin] 晚间续火花提醒执行异常:', err)
        })
      })
      if (job) {
        state.remindJob = job
        remindActive = true
        const next = job.nextInvocation()
        const nextStr = next ? formatLocalTime(typeof next.toDate === 'function' ? next.toDate() : new Date(next)) : '未知'
        logger.info(`[karin-plugin-douyin] 已注册晚间续火花提醒 (${cfg.sparkRemind.cron})，下次触发: ${nextStr}`)
      }
    } else {
      logger.warn(`[karin-plugin-douyin] 晚间续火花提醒 Cron 无效（${cfg.sparkRemind.cron}）：${check.reason}`)
    }
  }

  return {
    total: tasks.length,
    active: activeCount,
    remindActive,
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
          skipped: persistedLatest.skipped || 0,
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
