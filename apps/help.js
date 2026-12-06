import path from 'node:path'
import { config, karin, logger, segment } from 'node-karin'
import { RESOURCES_DIR } from '../lib/config.js'
import { findDouyinBot } from '../lib/douyin.js'

const HELP_TEMPLATE = path.join(RESOURCES_DIR, 'help.html')

const HELP_GROUPS = [
  {
    name: '好友与密友',
    desc: '默认展示密友列表（卡片图）',
    items: [
      {
        cmd: '#抖音密友',
        desc: '查看抖音密友列表（支持 #抖音好友 / #dy密友）',
      },
      {
        cmd: '#抖音好友 全部 [页码]',
        desc: '分页查看全部抖音好友，例如：#抖音好友 全部 2',
      },
      {
        cmd: '#抖音好友 关键词',
        desc: '按备注、昵称或 ID 模糊搜索好友，例如：#抖音好友 鳄鱼',
      },
      {
        cmd: '#抖音密友数 数量',
        desc: '调整默认展示的置顶密友人数，例如：#抖音密友数 5',
      },
    ],
  },
  {
    name: '群聊与发消息',
    desc: '查看抖音群聊，或快捷私发好友 / 群发消息',
    items: [
      {
        cmd: '#抖音私发 备注/昵称 内容',
        desc: '按备注或昵称给抖音好友发私聊（支持附带图片），如：#抖音私发 鳄鱼 续火花',
      },
      {
        cmd: '#抖音群聊 [关键词|页码]',
        desc: '查看已加入的抖音群聊列表（支持 #抖音群列表 / #dy群）',
      },
      {
        cmd: '#抖音群发 序号/群名/群ID 内容',
        desc: '向指定抖音群发送消息，如：#抖音群发 1 大家好（支持附带图片）',
      },
    ],
  },
  {
    name: '自动续火花与日志',
    desc: '支持在 Karin WebUI 配置随机文案池、智能跳过与随机延迟',
    items: [
      {
        cmd: '#抖音火花',
        desc: '查看今日密友续火花看板（双向已续 / 等TA回 / 待我回 / 未互动）',
      },
      {
        cmd: '#抖音定时',
        desc: '查看所有续火花定时任务、跳过策略、今日状态与下次触发时间',
      },
      {
        cmd: '#抖音发送日志 [全部|日期]',
        desc: '查看今天是否已发送及明细（支持 昨天 / 全部 / YYYY-MM-DD）',
      },
      {
        cmd: '#抖音失败日志 [全部|日期]',
        desc: '查看发送失败待重试的好友或群聊及失败原因',
      },
      {
        cmd: '#抖音重试 [序号|全部|名称]',
        desc: '重新发送失败的消息，如：#抖音重试、#抖音重试 1、#抖音重试 全部',
      },
      {
        cmd: '#抖音定时触发 序号/名称',
        desc: '立即测试执行指定续火花任务（不等待随机延迟），如：#抖音定时触发 1',
      },
      {
        cmd: '#抖音定时重载',
        desc: '重新读取 config.json 并刷新定时任务调度',
      },
    ],
  },
  {
    name: '通用指令',
    desc: '帮助与说明',
    items: [
      {
        cmd: '#抖音帮助',
        desc: '查看当前功能菜单（支持 #dy帮助 / #抖音菜单 / #dyhelp）',
      },
    ],
  },
]

function buildTextHelp (botStatusText) {
  const lines = [
    `抖音助手 · 功能菜单（${botStatusText}）`,
    '---',
  ]
  for (const group of HELP_GROUPS) {
    lines.push(`【${group.name}】`)
    for (const item of group.items) {
      lines.push(`• ${item.cmd}：${item.desc}`)
    }
  }
  lines.push('---')
  lines.push('提示：指令前缀 # 可省略，支持 抖音 / dy / douyin')
  return lines.join('\n')
}

export const douyinHelp = karin.command(
  /^#?(?:抖音|douyin|dy)(?:帮助|菜单|help)$/i,
  async (e) => {
    const douyinBot = findDouyinBot()
    const botOnline = Boolean(douyinBot)
    const botId = douyinBot?.selfId || douyinBot?.account?.selfId || ''
    const botStatusText = botOnline
      ? `抖音已连接${botId ? ` · ${botId}` : ''}`
      : '抖音未连接'

    try {
      const img = await karin.render({
        name: 'karin-plugin-douyin-help',
        type: 'png',
        file: HELP_TEMPLATE,
        data: {
          title: '抖音助手 · 功能菜单',
          subtitle: 'Douyin Bridge for Karin · 跨端查询与定时发送',
          pluginName: 'karin-plugin-douyin',
          karinVersion: config.pkg()?.version || '',
          botOnline,
          botStatusText,
          groups: HELP_GROUPS,
        },
        setViewport: {
          deviceScaleFactor: 2,
        },
      })

      const src = img.startsWith('base64://') ? img : `base64://${img}`
      await e.reply(segment.image(src))
      return true
    } catch (err) {
      logger.warn('[karin-plugin-douyin] 帮助菜单渲染图片失败，已回退为文本输出:', err)
      await e.reply(buildTextHelp(botStatusText))
      return true
    }
  },
  {
    name: '抖音帮助菜单',
    priority: 1000,
    log: true,
  }
)
