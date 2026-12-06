import { components, defineConfig } from 'node-karin'
import {
  getTaskTargetIds,
  loadConfig,
  normalizeConfig,
  saveConfig,
} from './lib/config.js'
import { fetchDouyinFriendsSafe, normalizeFriend } from './lib/douyin.js'
import { reloadScheduledTasks, validateCronExpression } from './lib/scheduler.js'
import { formatDateKey, getFailedDeliveries, getLogsByDate, getTaskDaySummary } from './lib/sendLog.js'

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

  // 保留已保存但当前好友列表暂未返回的 UID，避免打开设置页时丢失勾选项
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
    version: '1.0.0',
    description: '抖音好友/密友查询与定时给指定好友发送消息',
    icon: {
      name: 'message-circle',
      size: 20,
      color: '#25f4ee',
    },
  },

  components: async () => {
    const cfg = loadConfig()
    const friendItems = await buildFriendSelectItems(cfg)
    const friendPlaceholder = friendItems.length > 0
      ? '点击勾选一个或多个抖音好友'
      : '抖音 Bot 未在线，请在下方手动填写好友 UID'

    const todayKey = formatDateKey()
    const todayLogs = getLogsByDate(todayKey)
    const todayPendingFailed = getFailedDeliveries({ dateKey: todayKey }).length
    const todaySuccess = todayLogs.reduce((sum, item) => sum + (item.success || 0), 0)
    const todayFailed = todayLogs.reduce((sum, item) => sum + (item.failed || 0), 0)
    const pendingHint = todayPendingFailed > 0 ? `｜待重试失败 ${todayPendingFailed} 条` : ''
    const todayOverview = todayLogs.length > 0
      ? `${todayKey} 共执行 ${todayLogs.length} 次（成功 ${todaySuccess} / 失败 ${todayFailed}）${pendingHint}｜最近：${todayLogs[0].time}「${todayLogs[0].taskName}」`
      : `${todayKey} 今天暂无定时消息发送记录`

    const scheduleData = (cfg.scheduledMessages || []).map((task, idx) => {
      const targetCount = getTaskTargetIds(task).length
      const dayStat = getTaskDaySummary(task.name, todayKey, todayLogs)
      const todayBadge = dayStat.sentToday
        ? `今日已发 (${dayStat.lastTime})`
        : (dayStat.attemptedToday ? '今日发送失败' : '今日未发')
      return {
        title: `${task.enabled ? '✅' : '⏸️'} ${task.name || `定时消息 ${idx + 1}`}`,
        subtitle: `${task.cron || '未设置 Cron'} · 目标 ${targetCount} 位好友 · ${todayBadge}`,
        name: task.name,
        enabled: task.enabled,
        cron: task.cron,
        friendIds: task.friendIds,
        extraFriendIds: task.extraFriendIds,
        message: task.message,
        delayMs: String(task.delayMs ?? 1500),
      }
    })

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
        label: '指定密友列表（可选）',
        placeholder: friendPlaceholder,
        description: '勾选后 #抖音密友 将优先展示这里选中的好友；留空则按上方数量取置顶好友',
        selectionMode: 'multiple',
        isClearable: true,
        defaultValue: cfg.closeFriendIds,
        items: friendItems,
      }),

      components.divider.horizontal('divider-schedule', {
        description: '定时给好友发送消息',
        descPosition: 15,
      }),
      components.input.string('todaySendLogOverview', {
        label: '今日发送状态（只读）',
        description: '聊天发「#抖音发送日志」查明细，「#抖音失败日志」查失败人员，「#抖音重试」重发',
        defaultValue: todayOverview,
        isReadOnly: true,
        isRequired: false,
      }),
      components.accordionPro.create('scheduledMessages', scheduleData, {
        label: '定时消息任务列表（保存后立即生效，无需重启）',
        variant: 'splitted',
        selectionMode: 'multiple',
        children: components.accordion.createItem('scheduled-task-template', {
          title: '定时消息任务',
          subtitle: '展开配置发送时间、目标好友与消息内容',
          children: [
            components.input.string('name', {
              label: '任务名称',
              placeholder: '例如：早安问候',
              description: '用于区分不同定时任务，也会出现在 #抖音定时 列表与日志中',
              isRequired: false,
            }),
            components.switch.create('enabled', {
              label: '启用该任务',
              color: 'success',
              description: '开启后将按下方 Cron 表达式定时自动发送消息',
            }),
            components.input.string('cron', {
              label: 'Cron 定时表达式',
              placeholder: '0 8 * * *',
              description: '支持 5 位（分 时 日 月 周，如 0 8 * * * 为每天 08:00）或 6 位（含秒，如 0 30 9 * * 1-5 为工作日 09:30）',
              isRequired: false,
            }),
            components.select.create('friendIds', {
              label: '目标好友（下拉多选）',
              placeholder: friendPlaceholder,
              description: '选择要接收该定时消息的抖音好友，可同时勾选多位',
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
              label: '消息内容',
              placeholder: '例如：早安 {name}～',
              description: '要发送的文本内容；支持 {name} 占位符，发送时自动替换为好友备注或昵称',
              isRequired: false,
            }),
            components.input.number('delayMs', {
              label: '多人发送间隔（毫秒）',
              placeholder: '1500',
              description: '发送给多位好友时每条消息之间的等待时间（0–60000，默认 1500）',
              isRequired: false,
            }),
          ],
        }),
      }),
    ]
  },

  save: (formData) => {
    const normalized = normalizeConfig(formData)

    // 校验每条定时消息任务配置
    for (let i = 0; i < normalized.scheduledMessages.length; i++) {
      const task = normalized.scheduledMessages[i]
      const label = task.name || `定时消息 ${i + 1}`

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
        if (!task.message.trim()) {
          return {
            success: false,
            message: `任务「${label}」已启用，请填写要发送的消息内容`,
          }
        }
      }
    }

    saveConfig(normalized)
    const { total, active } = reloadScheduledTasks()
    return {
      success: true,
      message: `保存成功！共 ${total} 条定时任务，当前已启用并调度 ${active} 条。`,
    }
  },
})
