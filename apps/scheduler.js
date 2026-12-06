import path from 'node:path'
import { config, hooks, karin, logger, segment } from 'node-karin'
import { parsePoolItems, RESOURCES_DIR } from '../lib/config.js'
import {
  findDouyinBot,
  findQqBot,
  formatSendError,
  normalizeFriend,
  sendDouyinFriendImage,
  sendDouyinFriendText,
} from '../lib/douyin.js'
import {
  recordReceivedInteraction,
  recordSentInteraction,
  rememberLastQqOpenId,
} from '../lib/interaction.js'
import {
  buildTodaySparkReport,
  executeScheduledTask,
  formatLocalTime,
  getScheduledTaskStatuses,
  reloadScheduledTasks,
  retryFailedDeliveries,
  sendSparkReminderToQq,
} from '../lib/scheduler.js'
import {
  appendSendLog,
  formatDateKey,
  getFailedDeliveries,
  getLogsByDate,
  getRecentLogs,
} from '../lib/sendLog.js'

const LOGS_TEMPLATE = path.join(RESOURCES_DIR, 'logs.html')
const SPARK_TEMPLATE = path.join(RESOURCES_DIR, 'spark.html')
const HOOK_REG_KEY = Symbol.for('karin-plugin-douyin:interaction-hook-registered')

// 插件加载或热重载时，自动根据 config.json 注册全部定时任务与晚间提醒
reloadScheduledTasks()

// 注册一次好友消息监听钩子：记录抖音好友来信（续火花）并自动记住 QQ 端操作者 OpenID
if (!globalThis[HOOK_REG_KEY]) {
  globalThis[HOOK_REG_KEY] = true
  hooks.message.friend((event, next) => {
    try {
      const douyinBot = findDouyinBot()
      if (douyinBot && String(event?.selfId) === String(douyinBot.selfId)) {
        const peerUid = String(event?.userId || event?.contact?.peer || '').trim()
        const senderName = String(event?.sender?.nick || event?.sender?.name || peerUid).trim()
        const rawText = String(event?.msg || '').trim()
        if (peerUid && peerUid !== String(douyinBot.selfId)) {
          recordReceivedInteraction(peerUid, senderName, rawText || '[非文本消息]')
        }
      } else {
        const qqBot = findQqBot()
        if (qqBot && String(event?.selfId) === String(qqBot.selfId)) {
          const msg = String(event?.msg || '').trim()
          if (/^#?(?:抖音|douyin|dy)/i.test(msg) && event?.userId) {
            rememberLastQqOpenId(event.userId)
          }
        }
      }
    } catch (err) {
      logger.debug('[karin-plugin-douyin] 记录互动消息失败:', err)
    }
    next()
  }, { priority: 10 })
}

const SKIP_MODE_LABELS = {
  none: '不跳过',
  sent: '今日已发则跳过',
  mutual: '双向已续火花则跳过',
}

function extractAttachedImages (e) {
  const elements = Array.isArray(e?.elements) ? e.elements : []
  const images = []
  for (const el of elements) {
    if (el?.type === 'image') {
      const file = el.file || el.url
      if (file) images.push(file)
    }
  }
  return images
}

function resolveTargetFriend (friends, target) {
  const query = String(target || '').trim()
  if (!query) return { friend: null, ambiguous: [] }

  const byId = friends.find((f) => f.uid === query)
  if (byId) return { friend: byId, ambiguous: [] }

  const lower = query.toLowerCase()
  const exact = friends.find((f) =>
    f.remark.toLowerCase() === lower ||
    f.nick.toLowerCase() === lower ||
    f.displayName.toLowerCase() === lower
  )
  if (exact) return { friend: exact, ambiguous: [] }

  const fuzzy = friends.filter((f) =>
    f.displayName.toLowerCase().includes(lower) ||
    f.nick.toLowerCase().includes(lower) ||
    f.remark.toLowerCase().includes(lower)
  )
  if (fuzzy.length === 1) return { friend: fuzzy[0], ambiguous: [] }
  if (fuzzy.length > 1) return { friend: null, ambiguous: fuzzy }

  return { friend: null, ambiguous: [] }
}

function buildLogViewItem (entry, showDate = false) {
  const details = Array.isArray(entry.details) ? entry.details : []
  const firstText = details.find((d) => d.text)?.text || ''
  let previewText = firstText.length > 120 ? `${firstText.slice(0, 120)}...` : firstText
  if (!previewText && entry.error) {
    previewText = `失败原因：${entry.error}`
  }

  const parts = []
  if (entry.success > 0) parts.push(`成功 ${entry.success}`)
  if (entry.skipped > 0) parts.push(`跳过 ${entry.skipped}`)
  if (entry.failed > 0) parts.push(`失败 ${entry.failed}`)
  const resultText = parts.length > 0
    ? parts.join(' / ')
    : (entry.error ? `失败：${entry.error}` : '未发送')

  const trigger = entry.trigger || 'schedule'
  const triggerText = trigger === 'manual' ? '手动' : trigger === 'retry' ? '重试' : '定时'
  const triggerClass = trigger === 'manual' ? 'manual' : trigger === 'retry' ? 'retry' : 'muted'

  return {
    timeText: showDate ? `${entry.date} ${entry.time}` : entry.time,
    taskName: entry.taskName || '未命名任务',
    trigger,
    triggerText,
    triggerClass,
    success: entry.success || 0,
    failed: entry.failed || 0,
    skipped: entry.skipped || 0,
    resultText,
    details,
    previewText,
  }
}

function buildFailedViewItem (item, showDate = false) {
  const previewText = item.text.length > 120 ? `${item.text.slice(0, 120)}...` : item.text
  return {
    index: item.index,
    timeText: showDate ? `${item.date} ${item.time}` : item.time,
    targetLabel: `${item.name} [${item.uid}]`,
    scene: item.scene,
    sceneText: item.scene === 'group' ? '群聊' : '好友',
    taskName: item.taskName,
    retryCount: item.retryCount,
    error: item.error,
    previewText,
  }
}

function buildTextLogFallback (data) {
  const lines = [`${data.title}（${data.statusText}）`]
  if (data.taskChecks && data.taskChecks.length > 0) {
    lines.push('--- 今日定时任务状态 ---')
    for (const t of data.taskChecks) {
      lines.push(`• ${t.name} [${t.badgeText}]：${t.detailText}`)
    }
  }
  lines.push(`--- ${data.listTitle} ---`)
  if (data.failedItems && data.failedItems.length > 0) {
    for (const item of data.failedItems) {
      lines.push(`#${item.index} [${item.timeText}] ${item.sceneText} ${item.targetLabel}（${item.taskName}）`)
      lines.push(`   失败原因：${item.error}`)
      if (item.previewText) lines.push(`   原消息：${item.previewText}`)
    }
  } else if (!data.logs || data.logs.length === 0) {
    lines.push(data.emptyText)
  } else {
    for (const item of data.logs) {
      const targets = item.details
        .map((d) => `${d.ok ? '✓' : d.skipped ? '⏭' : '✗'}${d.scene === 'group' ? '[群]' : ''}${d.name}${d.skipped ? '(已跳过)' : !d.ok && d.resolved ? '(已重发成功)' : ''}`)
        .join('、')
      lines.push(`[${item.timeText}] ${item.taskName}（${item.triggerText} · ${item.resultText}）`)
      if (targets) lines.push(`   目标：${targets}`)
      if (item.previewText) lines.push(`   内容：${item.previewText}`)
    }
  }
  if (data.tipText) {
    lines.push('---')
    lines.push(data.tipText)
  }
  return lines.join('\n')
}

function buildSparkTextFallback (report) {
  const lines = [
    `抖音今日续火花（${report.dateKey}）`,
    `已续火花 ${report.mutualCount} | 我已发 ${report.sentOnlyCount} | 待我回 ${report.needReplyCount} | 未互动 ${report.untouchedCount}`,
    '---',
  ]
  if (report.items.length === 0) {
    lines.push('暂无关注的密友或定时任务目标好友')
  } else {
    for (const item of report.items) {
      const meText = item.meSent ? `我:${item.lastSentTime}` : '我:未发'
      const peerText = item.peerSent ? `TA:${item.lastReceivedTime}` : 'TA:未回'
      lines.push(`• ${item.displayName} [${item.statusText}]（${meText} / ${peerText}）`)
    }
  }
  lines.push('---')
  lines.push('发「#抖音私发 备注 内容」可快捷补发，或发「#抖音定时触发 序号」执行续火花任务。')
  return lines.join('\n')
}

async function replyLogsCard (e, renderData) {
  try {
    const img = await karin.render({
      name: 'karin-plugin-douyin-logs',
      type: 'png',
      file: LOGS_TEMPLATE,
      data: {
        karinVersion: config.pkg()?.version || '',
        failedItems: [],
        ...renderData,
      },
      setViewport: {
        deviceScaleFactor: 2,
      },
    })
    const src = img.startsWith('base64://') ? img : `base64://${img}`
    await e.reply(segment.image(src))
  } catch (err) {
    logger.warn('[karin-plugin-douyin] 发送日志卡片渲染失败，已回退为文本输出:', err)
    await e.reply(buildTextLogFallback(renderData))
  }
}

export const douyinSparkStatus = karin.command(
  /^#?(?:抖音|douyin|dy)(?:火花|续火花|互动)(?:状态|看板|列表)?(?:\s+(.+))?$/i,
  async (e) => {
    const arg = (e.msg.match(/^#?(?:抖音|douyin|dy)(?:火花|续火花|互动)(?:状态|看板|列表)?(?:\s+(.+))?$/i)?.[1] ?? '').trim()

    // 支持 `#抖音火花 提醒测试` 立即测试一次 QQ 晚间提醒推送
    if (/^(?:提醒|推送|提醒测试)$/i.test(arg)) {
      const res = await sendSparkReminderToQq()
      if (res.ok && res.skipped) {
        await e.reply('今天所有关注密友均已双向续火花，无需提醒。')
      } else if (res.ok) {
        await e.reply(`已向 QQ 推送今日续火花提醒（未完成双向互动 ${res.pendingCount} 位）。`)
      } else {
        await e.reply(`推送续火花提醒失败：${res.reason}`)
      }
      return true
    }

    const report = await buildTodaySparkReport()
    const tipText = report.mutualCount === report.total && report.total > 0
      ? '今日全部关注密友都已双向续火花！'
      : '发送「#抖音私发 备注 内容」可快捷给未互动密友补发，或发「#抖音定时」管理自动续火花任务。'

    try {
      const img = await karin.render({
        name: 'karin-plugin-douyin-spark',
        type: 'png',
        file: SPARK_TEMPLATE,
        data: {
          title: '抖音今日续火花看板',
          subtitle: `日期 ${report.dateKey} · 覆盖密友与定时任务目标好友`,
          statText: `已续 ${report.mutualCount} / ${report.total} 位`,
          ...report,
          tipText,
          karinVersion: config.pkg()?.version || '',
        },
        setViewport: {
          deviceScaleFactor: 2,
        },
      })
      const src = img.startsWith('base64://') ? img : `base64://${img}`
      await e.reply(segment.image(src))
    } catch (err) {
      logger.warn('[karin-plugin-douyin] 续火花看板渲染失败，已回退为文本输出:', err)
      await e.reply(buildSparkTextFallback(report))
    }
    return true
  },
  {
    name: '抖音今日续火花看板',
    priority: 1000,
    log: true,
  }
)

export const douyinSendPrivateMsg = karin.command(
  /^#?(?:抖音|douyin|dy)(?:私发|发私聊|私聊)(?:\s+([\s\S]+))?$/i,
  async (e) => {
    const rawBody = (e.msg.match(/^#?(?:抖音|douyin|dy)(?:私发|发私聊|私聊)(?:\s+([\s\S]+))?$/i)?.[1] ?? '').trim()
    const images = extractAttachedImages(e)

    if (!rawBody) {
      await e.reply('用法：#抖音私发 <备注/昵称/ID> <消息内容>\n例如：#抖音私发 鳄鱼 续个火花🔥（也支持附带图片）')
      return true
    }

    const firstSpaceIdx = rawBody.search(/\s/)
    const targetRaw = firstSpaceIdx === -1 ? rawBody : rawBody.slice(0, firstSpaceIdx).trim()
    const textContent = firstSpaceIdx === -1 ? '' : rawBody.slice(firstSpaceIdx).trim()

    if (!textContent && images.length === 0) {
      await e.reply('请填写要发送的消息内容（或附带图片），例如：#抖音私发 鳄鱼 续个火花🔥')
      return true
    }

    const douyinBot = findDouyinBot()
    if (!douyinBot) {
      await e.reply('未找到已连接的抖音 Bot，请检查 OneBots 抖音账号是否在线。')
      return true
    }

    try {
      const rawFriends = await douyinBot.getFriendList(true)
      const friends = (Array.isArray(rawFriends) ? rawFriends : []).map((f, idx) => normalizeFriend(f, idx + 1))
      const { friend, ambiguous } = resolveTargetFriend(friends, targetRaw)

      if (ambiguous.length > 0) {
        const lines = [`匹配到多位包含「${targetRaw}」的抖音好友，请改用完整备注或 ID：`]
        for (const item of ambiguous.slice(0, 10)) {
          const label = item.subNick ? `${item.displayName} (${item.subNick})` : item.displayName
          lines.push(`• ${label} [${item.uid}]`)
        }
        await e.reply(lines.join('\n'))
        return true
      }

      if (!friend) {
        await e.reply(`未找到抖音好友「${targetRaw}」，请先发送「#抖音好友 关键词」确认备注、昵称或 ID。`)
        return true
      }

      let sentParts = 0
      try {
        if (textContent) {
          await sendDouyinFriendText(douyinBot, friend.uid, textContent)
          sentParts++
        }
        for (const file of images) {
          if (sentParts > 0) await new Promise((resolve) => setTimeout(resolve, 700))
          await sendDouyinFriendImage(douyinBot, friend.uid, file)
          sentParts++
        }

        const logText = textContent || `[图片 × ${images.length}]`
        recordSentInteraction(friend.uid, friend.displayName, logText)
        appendSendLog({
          taskName: '手动私发',
          trigger: 'manual',
          total: 1,
          success: 1,
          failed: 0,
          skipped: 0,
          error: '',
          details: [{
            uid: friend.uid,
            name: friend.displayName,
            scene: 'friend',
            ok: true,
            text: logText,
          }],
        })

        const extra = images.length > 0 ? `（含 ${images.length} 张图片）` : ''
        await e.reply(`已私聊发送给抖音好友「${friend.displayName}」${extra}`)
        return true
      } catch (sendErr) {
        const reason = formatSendError(sendErr)
        logger.error(`[karin-plugin-douyin] 私聊发送失败 (${friend.displayName} / ${friend.uid}):`, sendErr)
        appendSendLog({
          taskName: '手动私发',
          trigger: 'manual',
          total: 1,
          success: 0,
          failed: 1,
          skipped: 0,
          error: reason,
          details: [{
            uid: friend.uid,
            name: friend.displayName,
            scene: 'friend',
            ok: false,
            text: textContent || `[图片 × ${images.length}]`,
            error: reason,
          }],
        })
        await e.reply(`私聊发送给「${friend.displayName}」失败：${reason}\n已记入失败日志，可发「#抖音失败日志」查看或「#抖音重试」重试。`)
        return true
      }
    } catch (err) {
      logger.error('[karin-plugin-douyin] 手动私发流程异常:', err)
      await e.reply(`私聊发送失败：${formatSendError(err)}`)
      return true
    }
  },
  {
    name: '私聊发送抖音好友消息',
    priority: 1000,
    log: true,
  }
)

export const douyinScheduleList = karin.command(
  /^#?(?:抖音|douyin|dy)定时(?:消息)?(?:列表|任务)?$/i,
  async (e) => {
    const list = getScheduledTaskStatuses()
    if (list.length === 0) {
      await e.reply('当前尚未配置抖音续火花定时任务，请前往 Karin WebUI → 插件配置 → 抖音助手 添加任务。')
      return true
    }

    const lines = [`抖音续火花定时任务（共 ${list.length} 个）`, '---']
    for (const item of list) {
      const status = item.task.enabled
        ? (item.running ? '已启用' : '已启用（未调度，请检查配置）')
        : '已停用'
      const todayStatus = item.today.sentToday
        ? `今日已发（成功 ${item.today.successCount} 条，最近 ${item.today.lastTime}）`
        : (item.today.attemptedToday ? `今日尝试发送失败（${item.today.lastError || '请查看日志'}）` : '今日尚未发送')
      const pool = parsePoolItems(item.task.message)
      const imgPool = parsePoolItems(item.task.imageUrl)
      const skipLabel = SKIP_MODE_LABELS[item.task.skipMode] || '不跳过'
      const jitterLabel = item.task.jitterMinutes > 0 ? `0-${item.task.jitterMinutes}分钟随机延迟` : '准点触发'

      lines.push(`${item.index}. ${item.task.name} [${status}]`)
      lines.push(`   今日状态: ${todayStatus}`)
      lines.push(`   Cron: ${item.task.cron || '未设置'} (${jitterLabel}) | 目标: ${item.targetIds.length} 人`)
      lines.push(`   策略: ${skipLabel} | 文案池 ${pool.length} 条${imgPool.length > 0 ? ` | 图片池 ${imgPool.length} 张` : ''}`)
      if (item.nextRunAt) {
        lines.push(`   下次触发: ${item.nextRunAt}`)
      }
      if (item.lastRun) {
        const lastTime = formatLocalTime(item.lastRun.at)
        const skipPart = item.lastRun.skipped > 0 ? ` / 跳过 ${item.lastRun.skipped}` : ''
        const lastSummary = item.lastRun.error
          ? `成功 ${item.lastRun.success}${skipPart} / 失败 ${item.lastRun.failed}（${item.lastRun.error}）`
          : `成功 ${item.lastRun.success}${skipPart}`
        lines.push(`   上次执行: ${lastTime} · ${lastSummary}`)
      }
    }
    lines.push('---')
    lines.push('发「#抖音火花」看今日续火花看板，「#抖音发送日志」看明细，「#抖音定时触发 序号」立即测试。')
    await e.reply(lines.join('\n'))
    return true
  },
  {
    name: '抖音定时消息列表',
    priority: 1000,
    log: true,
  }
)

export const douyinSendLogs = karin.command(
  /^#?(?:抖音|douyin|dy)(?:定时|消息)?(?:发送)?日志(?:\s+(.+))?$/i,
  async (e) => {
    const rawArg = (e.msg.match(/^#?(?:抖音|douyin|dy)(?:定时|消息)?(?:发送)?日志(?:\s+(.+))?$/i)?.[1] ?? '').trim()
    const todayKey = formatDateKey()

    if (/^(?:全部|历史|最近|all|history)$/i.test(rawArg)) {
      const entries = getRecentLogs(20)
      const totalSuccess = entries.reduce((sum, item) => sum + (item.success || 0), 0)
      const totalFailed = entries.reduce((sum, item) => sum + (item.failed || 0), 0)
      const pendingFailures = getFailedDeliveries({ dateKey: null })

      await replyLogsCard(e, {
        title: '抖音发送日志 · 最近记录',
        subtitle: `按时间倒序展示最近 20 条执行日志${pendingFailures.length > 0 ? ` · 待重试失败 ${pendingFailures.length} 条` : ''}`,
        hasSuccess: totalSuccess > 0,
        statusText: entries.length > 0
          ? `共 ${entries.length} 次 · 成功 ${totalSuccess} / 失败 ${totalFailed}`
          : '暂无发送记录',
        taskChecks: [],
        taskCheckSub: '',
        listTitle: '历史发送记录',
        listSub: `共 ${entries.length} 条`,
        logs: entries.map((entry) => buildLogViewItem(entry, true)),
        emptyText: '还没有任何抖音消息发送记录。',
        tipText: pendingFailures.length > 0
          ? `当前共有 ${pendingFailures.length} 条未解决失败记录，发送「#抖音失败日志 全部」查看明细，或「#抖音重试 全部」重发。`
          : '发送「#抖音发送日志」查看今日状态，或发送「#抖音火花」查看今日续火花看板。',
      })
      return true
    }

    let targetDate = todayKey
    let isToday = true

    if (/^(?:昨天|昨日|yesterday)$/i.test(rawArg)) {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
      targetDate = formatDateKey(yesterday)
      isToday = false
    } else if (rawArg && !/^(?:今天|今日|today)$/i.test(rawArg)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawArg)) {
        await e.reply('参数格式不正确。支持：\n• #抖音发送日志（查看今天）\n• #抖音发送日志 昨天\n• #抖音发送日志 2026-12-06\n• #抖音发送日志 全部')
        return true
      }
      targetDate = rawArg
      isToday = targetDate === todayKey
    }

    const entries = getLogsByDate(targetDate)
    const totalSuccess = entries.reduce((sum, item) => sum + (item.success || 0), 0)
    const totalFailed = entries.reduce((sum, item) => sum + (item.failed || 0), 0)
    const pendingDayFailures = getFailedDeliveries({ dateKey: targetDate })

    let taskChecks = []
    let taskCheckSub = ''
    if (isToday) {
      const statuses = getScheduledTaskStatuses()
      const sentTaskCount = statuses.filter((s) => s.today.sentToday).length
      taskCheckSub = statuses.length > 0 ? `今日已发 ${sentTaskCount}/${statuses.length} 个任务` : ''
      taskChecks = statuses.map((item) => {
        let badgeText = '今日未发'
        let badgeClass = 'muted'
        let detailText = item.nextRunAt ? `下次触发：${item.nextRunAt}` : '未处于调度中'

        if (!item.task.enabled) {
          badgeText = '已停用'
          badgeClass = 'muted'
          detailText = item.today.sentToday
            ? `今日曾发成功 ${item.today.successCount} 条（最近 ${item.today.lastTime}）`
            : '当前已停用'
        } else if (item.today.sentToday) {
          badgeText = '今日已发'
          badgeClass = 'ok'
          detailText = `已成功 ${item.today.successCount} 条（最近 ${item.today.lastTime}）`
        } else if (item.today.attemptedToday) {
          badgeText = '发送失败'
          badgeClass = 'fail'
          detailText = `最近尝试 ${item.today.lastTime}：${item.today.lastError || '失败'}`
        }

        return {
          name: item.task.name,
          cron: item.task.cron || '未设置',
          targetCount: item.targetIds.length,
          badgeText,
          badgeClass,
          detailText,
        }
      })
    }

    const dayLabel = isToday ? '今日' : targetDate
    const statusText = totalSuccess > 0
      ? `${dayLabel}已发送 · 成功 ${totalSuccess} 条${totalFailed > 0 ? ` / 失败 ${totalFailed}` : ''}`
      : totalFailed > 0
        ? `${dayLabel}发送失败 · 失败 ${totalFailed} 条`
        : `${dayLabel}尚未发送`

    const tipText = pendingDayFailures.length > 0
      ? `${dayLabel}还有 ${pendingDayFailures.length} 条发送失败待重试：发送「#抖音失败日志」查看具体人员，或发送「#抖音重试」立即重发。`
      : '发送「#抖音火花」查看今日双向续火花看板，「#抖音发送日志 全部」查看历史记录。'

    await replyLogsCard(e, {
      title: `抖音发送日志 · ${dayLabel}`,
      subtitle: `日期 ${targetDate} · 共执行 ${entries.length} 次`,
      hasSuccess: totalSuccess > 0,
      statusText,
      taskChecks,
      taskCheckSub,
      listTitle: `${dayLabel}发送明细`,
      listSub: `共 ${entries.length} 条记录`,
      logs: entries.map((entry) => buildLogViewItem(entry, false)),
      emptyText: isToday
        ? '今天还没有任何定时/手动消息发送记录。'
        : `${targetDate} 当天没有消息发送记录。`,
      tipText,
    })
    return true
  },
  {
    name: '查看抖音发送日志',
    priority: 1000,
    log: true,
  }
)

export const douyinFailedLogs = karin.command(
  /^#?(?:抖音|douyin|dy)(?:发送)?失败(?:日志|列表|记录)?(?:\s+(.+))?$/i,
  async (e) => {
    const rawArg = (e.msg.match(/^#?(?:抖音|douyin|dy)(?:发送)?失败(?:日志|列表|记录)?(?:\s+(.+))?$/i)?.[1] ?? '').trim()
    const todayKey = formatDateKey()

    let dateKey = todayKey
    let scopeLabel = '今日'
    let showDate = false

    if (/^(?:全部|历史|all|history)$/i.test(rawArg)) {
      dateKey = null
      scopeLabel = '全部'
      showDate = true
    } else if (/^(?:昨天|昨日|yesterday)$/i.test(rawArg)) {
      dateKey = formatDateKey(new Date(Date.now() - 24 * 60 * 60 * 1000))
      scopeLabel = dateKey
    } else if (rawArg && !/^(?:今天|今日|today)$/i.test(rawArg)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawArg)) {
        await e.reply('参数格式不正确。支持：\n• #抖音失败日志（查看今日待重试失败记录）\n• #抖音失败日志 全部（查看所有待重试失败记录）\n• #抖音失败日志 昨天 / 2026-12-06')
        return true
      }
      dateKey = rawArg
      scopeLabel = rawArg
    }

    const failed = getFailedDeliveries({ dateKey })
    const allPending = dateKey ? getFailedDeliveries({ dateKey: null }) : failed
    const olderCount = Math.max(0, allPending.length - failed.length)

    let tipText = '发送「#抖音重试」重试今日全部失败项，发送「#抖音重试 序号」（如 #抖音重试 1）重试指定项。'
    if (failed.length === 0 && olderCount > 0) {
      tipText = `${scopeLabel}暂无待重试失败项，但历史记录中还有 ${olderCount} 条未解决失败项，发「#抖音失败日志 全部」查看。`
    } else if (scopeLabel === '全部' && failed.length > 0) {
      tipText = '发送「#抖音重试 全部」重试全部失败项，或发送「#抖音重试 序号」重试指定项。'
    }

    await replyLogsCard(e, {
      title: `抖音发送失败列表 · ${scopeLabel}`,
      subtitle: dateKey ? `日期 ${dateKey} · 仅展示尚未重试成功的记录` : '所有尚未重试成功的失败记录',
      hasSuccess: failed.length === 0,
      statusText: failed.length === 0 ? `${scopeLabel}无失败记录` : `待重试 ${failed.length} 条`,
      taskChecks: [],
      taskCheckSub: '',
      listTitle: '待重试失败人员 / 群聊',
      listSub: `共 ${failed.length} 条`,
      failedItems: failed.map((item) => buildFailedViewItem(item, showDate)),
      logs: [],
      emptyText: `${scopeLabel}没有发送失败待重试的记录。`,
      tipText,
    })
    return true
  },
  {
    name: '查看抖音发送失败日志',
    priority: 1000,
    log: true,
  }
)

export const douyinRetryFailed = karin.command(
  /^#?(?:抖音|douyin|dy)(?:重试|重发)(?:发送|消息)?(?:\s+(.+))?$/i,
  async (e) => {
    const rawArg = (e.msg.match(/^#?(?:抖音|douyin|dy)(?:重试|重发)(?:发送|消息)?(?:\s+(.+))?$/i)?.[1] ?? '').trim()
    const todayKey = formatDateKey()
    const todayFailed = getFailedDeliveries({ dateKey: todayKey })
    const allFailed = getFailedDeliveries({ dateKey: null })

    if (allFailed.length === 0) {
      await e.reply('当前没有任何待重试的发送失败记录。')
      return true
    }

    let targets = []
    if (!rawArg) {
      if (todayFailed.length === 0) {
        await e.reply(`今天没有待重试的失败记录（历史记录中还有 ${allFailed.length} 条未解决，发送「#抖音失败日志 全部」查看，或「#抖音重试 全部」重发）。`)
        return true
      }
      targets = todayFailed
    } else if (/^(?:全部|all)$/i.test(rawArg)) {
      targets = allFailed
    } else if (/^[\d\s,，]+$/.test(rawArg)) {
      const pool = todayFailed.length > 0 ? todayFailed : allFailed
      const indices = [...new Set(
        rawArg
          .split(/[\s,，]+/)
          .map((s) => Number.parseInt(s, 10))
          .filter((n) => Number.isInteger(n) && n >= 1)
      )]
      const invalid = indices.filter((n) => n > pool.length)
      if (indices.length === 0 || invalid.length > 0) {
        await e.reply(`序号无效（当前可用范围 1–${pool.length}），请先发送「#抖音失败日志${todayFailed.length > 0 ? '' : ' 全部'}」确认序号。`)
        return true
      }
      targets = indices.map((n) => pool[n - 1])
    } else {
      const pool = todayFailed.length > 0 ? todayFailed : allFailed
      const kw = rawArg.toLowerCase()
      targets = pool.filter((item) =>
        item.uid === rawArg ||
        item.name.toLowerCase().includes(kw) ||
        item.taskName.toLowerCase().includes(kw)
      )
      if (targets.length === 0) {
        await e.reply(`未在待重试列表中找到匹配「${rawArg}」的失败记录，发「#抖音失败日志」或「#抖音失败日志 全部」查看。`)
        return true
      }
    }

    await e.reply(`正在重试发送 ${targets.length} 条失败消息...`)
    const res = await retryFailedDeliveries(targets)

    if (res.error && res.success === 0 && res.details.length === 0) {
      await e.reply(`重试失败：${res.error}`)
      return true
    }

    const lines = [`重试完成：成功 ${res.success}/${res.total} 条`]
    const okList = res.details.filter((d) => d.ok)
    const failList = res.details.filter((d) => !d.ok)
    if (okList.length > 0) {
      lines.push(`已成功：${okList.map((d) => `${d.scene === 'group' ? '[群]' : ''}${d.name}`).join('、')}`)
    }
    if (failList.length > 0) {
      lines.push('仍失败：')
      for (const item of failList) {
        lines.push(`• ${item.scene === 'group' ? '[群]' : ''}${item.name} [${item.uid}]：${item.error}`)
      }
    }
    await e.reply(lines.join('\n'))
    return true
  },
  {
    name: '重试发送失败的抖音消息',
    priority: 1000,
    log: true,
  }
)

export const douyinScheduleTrigger = karin.command(
  /^#?(?:抖音|douyin|dy)定时(?:消息)?(?:触发|执行|测试)\s+(.+)$/i,
  async (e) => {
    const match = e.msg.match(/^#?(?:抖音|douyin|dy)定时(?:消息)?(?:触发|执行|测试)\s+(.+)$/i)
    const target = (match?.[1] || '').trim()
    const list = getScheduledTaskStatuses()

    if (list.length === 0) {
      await e.reply('当前尚未配置任何抖音定时消息任务。')
      return true
    }

    let found = null
    if (/^\d+$/.test(target)) {
      const idx = Number.parseInt(target, 10) - 1
      found = list[idx] || null
    } else {
      found = list.find((item) => item.task.name === target) ||
        list.find((item) => item.task.name.toLowerCase().includes(target.toLowerCase())) ||
        null
    }

    if (!found) {
      await e.reply(`未找到名为或序号为「${target}」的定时任务，发送「#抖音定时」查看任务列表。`)
      return true
    }

    await e.reply(`正在立即执行续火花任务「${found.task.name}」（目标 ${found.targetIds.length} 位好友）...`)
    const res = await executeScheduledTask(found.task, found.index - 1, 'manual')
    if (res.error && res.success === 0 && res.skipped === 0) {
      await e.reply(`定时任务「${found.task.name}」执行失败：${res.error}\n已记录到失败日志，可发「#抖音失败日志」查看或「#抖音重试」重试。`)
      return true
    }

    const failedDetails = res.details.filter((d) => !d.ok && !d.skipped)
    const skipText = res.skipped > 0 ? `，已跳过 ${res.skipped} 位（今日已互动）` : ''
    const summary = [
      `定时任务「${found.task.name}」执行完成：成功 ${res.success}/${res.total} 位${skipText}`,
    ]
    if (failedDetails.length > 0) {
      summary.push('失败明细（可发「#抖音重试」重发）：')
      for (const item of failedDetails) {
        summary.push(`• ${item.name || item.uid}: ${item.error}`)
      }
    }
    await e.reply(summary.join('\n'))
    return true
  },
  {
    name: '手动触发抖音定时消息',
    priority: 1000,
    log: true,
  }
)

export const douyinScheduleReload = karin.command(
  /^#?(?:抖音|douyin|dy)定时(?:消息)?(?:重载|刷新)$/i,
  async (e) => {
    const { total, active, remindActive } = reloadScheduledTasks()
    await e.reply(`已重新加载抖音续火花任务：共 ${total} 条配置，已启用 ${active} 条；晚间提醒：${remindActive ? '已启用' : '未启用'}。`)
    return true
  },
  {
    name: '重载抖音定时消息任务',
    priority: 1000,
    log: true,
  }
)
