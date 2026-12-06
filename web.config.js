import { components, defineConfig } from 'node-karin'
import {
  getTaskTargetIds,
  loadConfig,
  normalizeConfig,
  parsePoolItems,
  saveConfig,
} from './lib/config.js'
import { fetchDouyinFriendsSafe, normalizeFriend } from './lib/douyin.js'
import { getLastQqOpenId } from './lib/interaction.js'
import {
  buildTodaySparkReport,
  reloadScheduledTasks,
  validateCronExpression,
} from './lib/scheduler.js'
import { formatDateKey, getFailedDeliveries, getLogsByDate, getTaskDaySummary } from './lib/sendLog.js'

const SKIP_MODE_ITEMS = [
  components.select.createItem('skip-mutual', {
    value: 'mutual',
    label: '双向已续火花则跳过（推荐）',
    description: '今天你发过且对方也回过消息时自动跳过，避免打扰',
  }),
  components.select.createItem('skip-sent', {
    value: 'sent',
    label: '今日我发过则跳过',
    description: '只要今天已给对方发过消息就跳过，不重复发送',
  }),
  components.select.createItem('skip-none', {
    value: 'none',
    label: '不跳过（每次必发）',
    description: '不管今天是否聊过，到点都照常发送',
  }),
]

/**
 * 构建好友下拉选项列表（自动合并在线好友与配置中已有但当前未在线拉取到的 UID）
 */
async function buildFriendSelectItems (cfg) {
  const rawFriends = await fetchDouyinFriendsSafe(true)
  const itemMap = new Map()

  for (let i = 0; i < rawFriends.length; i++) {
    const f = normalizeFriend(rawFriends[i], i + 1)
    if (!f.uid || itemMap.has(f.uid)) continue
    const label = f.subNick ? `${f.displayName} (${f.subNick})` : f.displayName
    itemMap.set(
      f.uid,
      components.select.createItem(`friend-${f.uid}`, {
        value: f.uid,
        label,
        description: `UID: ${f.uid}`,
        textValue: `${label} ${f.uid}`,
      })
    )
  }

  const savedUids = new Set([
    ...(cfg.closeFriendIds || []),
    ...(cfg.scheduledMessages || []).flatMap((t) => t.friendIds || []),
  ])
  for (const uid of savedUids) {
    if (!uid || itemMap.has(uid)) continue
    itemMap.set(
      uid,
      components.select.createItem(`friend-${uid}`, {
        value: uid,
        label: `好友 ${uid}`,
        description: '离线保留的已选 UID',
        textValue: uid,
      })
    )
  }

  return [...itemMap.values()]
}

export default defineConfig({
  info: {
    id: 'karin-plugin-douyin',
    name: '抖音助手',
    version: '1.1.0',
    description: '抖音好友/密友查询、自动续火花定时任务、群聊发消息与发送日志重试',
    icon: {
      name: 'message-circle',
      size: 20,
      color: '#25f4ee',
    },
  },

  components: async () => {
    const cfg = loadConfig()
    const [friendItems, sparkReport] = await Promise.all([
      buildFriendSelectItems(cfg),
      buildTodaySparkReport(),
    ])
    const friendPlaceholder = friendItems.length > 0
      ? '点击勾选一个或多个抖音好友'
      : '抖音 Bot 未在线，请在下方手动填写好友 UID'

    const todayKey = formatDateKey()
    const todayLogs = getLogsByDate(todayKey)
    const todayPendingFailed = getFailedDeliveries({ dateKey: todayKey }).length
    const todaySuccess = todayLogs.reduce((sum, item) => sum + (item.success || 0), 0)
    const todayFailed = todayLogs.reduce((sum, item) => sum + (item.failed || 0), 0)
    const sparkHint = sparkReport.total > 0
      ? `已续火花 ${sparkReport.mutualCount}/${sparkReport.total} 位（未双向 ${sparkReport.total - sparkReport.mutualCount} 位）`
      : '暂无关注密友'
    const pendingHint = todayPendingFailed > 0 ? `｜待重试失败 ${todayPendingFailed} 条` : ''
    const logHint = todayLogs.length > 0
      ? `发送 ${todayLogs.length} 次（成功 ${todaySuccess} / 失败 ${todayFailed}）`
      : '今日暂无发送记录'
    const todayOverview = `${todayKey}｜${sparkHint}｜${logHint}${pendingHint}`

    const scheduleData = (cfg.scheduledMessages || []).map((task, idx) => {
      const targetCount = getTaskTargetIds(task).length
      const dayStat = getTaskDaySummary(task.name, todayKey, todayLogs)
      const todayBadge = dayStat.sentToday
        ? `今日已发 (${dayStat.lastTime})`
        : (dayStat.attemptedToday ? '今日发送失败' : '今日未发')
      const poolCount = parsePoolItems(task.message).length
      return {
        title: `${task.enabled ? '🔥' : '⏸️'} ${task.name || `续火花任务 ${idx + 1}`}`,
        subtitle: `${task.cron || '未设置 Cron'} · 目标 ${targetCount} 人 · 文案池 ${poolCount} 条 · ${todayBadge}`,
        name: task.name,
        enabled: task.enabled,
        cron: task.cron,
        friendIds: task.friendIds,
        extraFriendIds: task.extraFriendIds,
        message: task.message,
        imageUrl: task.imageUrl,
        skipMode: task.skipMode || 'mutual',
        jitterMinutes: String(task.jitterMinutes ?? 0),
        delayMs: String(task.delayMs ?? 1500),
      }
    })

    const defaultQqTarget = cfg.sparkRemind?.targetQq || getLastQqOpenId()

    return [
      components.divider.horizontal('divider-friends', {
        description: '好友与密友设置',
        descPosition: 15,
      }),
      components.input.number('closeFriendCount', {
        label: '默认密友展示数量',
        description: '未指定密友列表时，#抖音密友 默认按置顶顺序展示前 N 位好友（1–200）',
        defaultValue: String(cfg.closeFriendCount),
        rules: [
          {
            min: 1,
            max: 200,
          },
        ],
      }),
      components.select.create('closeFriendIds', {
        label: '指定密友列表（同步用于 #抖音火花 监控）',
        placeholder: friendPlaceholder,
        description: '勾选后 #抖音密友 和 #抖音火花 将重点展示这里选中的好友',
        selectionMode: 'multiple',
        isClearable: true,
        defaultValue: cfg.closeFriendIds,
        items: friendItems,
      }),

      components.divider.horizontal('divider-schedule', {
        description: '自动续火花 · 定时发送消息',
        descPosition: 15,
      }),
      components.input.string('todaySendLogOverview', {
        label: '今日续火花与发送概览（只读）',
        description: '聊天发「#抖音火花」看互动看板，「#抖音发送日志」看明细，「#抖音失败日志」查失败并「#抖音重试」',
        defaultValue: todayOverview,
        isReadOnly: true,
        isRequired: false,
      }),
      components.accordionPro.create('scheduledMessages', scheduleData, {
        label: '续火花定时任务列表（保存后立即生效，无需重启）',
        variant: 'splitted',
        selectionMode: 'multiple',
        children: components.accordion.createItem('scheduled-task-template', {
          title: '续火花定时任务',
          subtitle: '展开配置发送时间、目标好友、随机文案池与智能跳过策略',
          children: [
            components.input.string('name', {
              label: '任务名称',
              placeholder: '例如：早安续火花',
              description: '用于区分不同定时任务，也会出现在 #抖音定时 列表与日志中',
              isRequired: false,
            }),
            components.switch.create('enabled', {
              label: '启用该任务',
              color: 'success',
              description: '开启后将按下方 Cron 表达式定时自动发送续火花消息',
            }),
            components.input.string('cron', {
              label: 'Cron 定时表达式',
              placeholder: '0 8 * * *',
              description: '支持 5 位（分 时 日 月 周，如 0 8 * * * 为每天 08:00）或 6 位（含秒）',
              isRequired: false,
            }),
            components.select.create('friendIds', {
              label: '目标好友（下拉多选）',
              placeholder: friendPlaceholder,
              description: '选择要自动续火花的抖音好友，可同时勾选多位',
              selectionMode: 'multiple',
              isClearable: true,
              items: friendItems,
            }),
            components.input.string('extraFriendIds', {
              label: '补充目标好友 UID（可选）',
              placeholder: '多个 UID 用逗号或空格分隔',
              description: '可选；发送时会与上方勾选的好友自动合并去重',
              isRequired: false,
            }),
            components.input.string('message', {
              label: '随机文案池（用 || 分隔多条）',
              placeholder: '早安 {name}～ || 今天也要开心呀 || 续个火花🔥 || 打卡打卡',
              description: '填多条用 || 分隔，每次随机抽一条且尽量不与昨天重复；支持 {name} 替换为好友备注/昵称',
              isRequired: false,
            }),
            components.input.string('imageUrl', {
              label: '附带图片（可选，支持 || 分隔多张随机）',
              placeholder: 'https://example.com/morning.jpg 或本地绝对路径',
              description: '可选；有文案时会先发文字再发图片（抖音不支持图文混发）；只填图片不填文案也可单独发图',
              isRequired: false,
            }),
            components.select.create('skipMode', {
              label: '今日已互动自动跳过策略',
              placeholder: '选择跳过策略',
              description: '防止今天已经和好友聊过天还重复发续火花消息',
              selectionMode: 'single',
              defaultValue: 'mutual',
              items: SKIP_MODE_ITEMS,
            }),
            components.input.number('jitterMinutes', {
              label: '定时随机延迟上限（分钟）',
              placeholder: '5',
              description: '定时触发后在 0~N 分钟内随机发送（0 表示准点发送，最大 60；手动触发测试不受影响）',
              isRequired: false,
            }),
            components.input.number('delayMs', {
              label: '多人发送基准间隔（毫秒）',
              placeholder: '1500',
              description: '发给多位好友时的基准间隔（实际会在 1.0x–1.5x 之间轻微随机波动，默认 1500）',
              isRequired: false,
            }),
          ],
        }),
      }),

      components.divider.horizontal('divider-remind', {
        description: '晚间未续火花提醒（推送到 QQ）',
        descPosition: 15,
      }),
      components.switch.create('sparkRemindEnabled', {
        label: '开启每日未续火花提醒',
        color: 'warning',
        description: '到点检查关注密友，如还有人未完成双向续火花，自动汇总推送到你的 QQ（注意 QQ 官方 Bot 主动消息有平台月额度限制）',
        defaultSelected: cfg.sparkRemind?.enabled ?? false,
      }),
      components.input.string('sparkRemindCron', {
        label: '提醒时间 Cron',
        placeholder: '0 22 * * *',
        description: '默认每天 22:00 检查一次，仅当存在未双向续火花好友时才推送',
        defaultValue: cfg.sparkRemind?.cron || '0 22 * * *',
        isRequired: false,
      }),
      components.input.string('sparkRemindTargetQq', {
        label: '接收提醒的 QQ OpenID',
        placeholder: '留空自动使用上次在 QQ 发过 #抖音 指令的账号',
        description: '已自动捕获你最近在 QQ 使用指令的 OpenID，也可手动修改',
        defaultValue: defaultQqTarget,
        isRequired: false,
      }),
    ]
  },

  save: (formData) => {
    const normalized = normalizeConfig(formData)

    // 校验每条续火花定时任务配置
    for (let i = 0; i < normalized.scheduledMessages.length; i++) {
      const task = normalized.scheduledMessages[i]
      const label = task.name || `续火花任务 ${i + 1}`

      if (task.cron) {
        const cronCheck = validateCronExpression(task.cron)
        if (!cronCheck.valid) {
          return {
            success: false,
            message: `任务「${label}」的 Cron 表达式无效：${cronCheck.reason}`,
          }
        }
      } else if (task.enabled) {
        return {
          success: false,
          message: `任务「${label}」已启用，请填写 Cron 表达式（例如 0 8 * * *）`,
        }
      }

      if (task.enabled) {
        if (getTaskTargetIds(task).length === 0) {
          return {
            success: false,
            message: `任务「${label}」已启用，请至少选择或填写一位目标好友`,
          }
        }
        const hasContent = parsePoolItems(task.message).length > 0 || parsePoolItems(task.imageUrl).length > 0
        if (!hasContent) {
          return {
            success: false,
            message: `任务「${label}」已启用，请至少填写随机文案池或附带图片`,
          }
        }
      }
    }

    // 校验晚间提醒 Cron
    if (normalized.sparkRemind.enabled) {
      const remindCheck = validateCronExpression(normalized.sparkRemind.cron)
      if (!remindCheck.valid) {
        return {
          success: false,
          message: `晚间续火花提醒的 Cron 无效：${remindCheck.reason}`,
        }
      }
    }

    saveConfig(normalized)
    const { total, active, remindActive } = reloadScheduledTasks()
    const remindMsg = remindActive ? '，晚间提醒已启用' : ''
    return {
      success: true,
      message: `保存成功！共 ${total} 条续火花任务，当前已启用 ${active} 条${remindMsg}。`,
    }
  },
})
