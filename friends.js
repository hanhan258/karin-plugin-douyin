import { karin, logger } from 'node-karin'

const PAGE_SIZE = 30

/**
 * 查找当前已注册的抖音 Bot 实例（优先按适配器名和连接地址匹配）
 */
function findDouyinBot () {
  const bots = karin.getAllBot()
  return bots.find((bot) => {
    const name = String(bot?.adapter?.name ?? '').toLowerCase()
    const connect = String(bot?.adapter?.connect ?? '').toLowerCase()
    return name.includes('douyin') || connect.includes('/douyin/')
  })
}

/**
 * 格式化单个好友展示文本
 */
function formatFriend (friend, index) {
  const uid = String(friend.userId || friend.user_id || friend.uin || '')
  const nick = String(friend.nick || friend.nickname || friend.name || uid).trim()
  const remark = String(friend.remark || '').trim()
  const displayName = remark && remark !== nick ? `${remark} (${nick})` : nick
  return `${index}. ${displayName} [${uid}]`
}

export const douyinFriendList = karin.command(
  /^#?(?:抖音|douyin|dy)好友(?:列表)?(?:\s+(.+))?$/i,
  async (e) => {
    const douyinBot = findDouyinBot()
    if (!douyinBot) {
      await e.reply('未找到已连接的抖音 Bot，请检查 OneBots 抖音账号是否在线。')
      return true
    }

    try {
      const friends = await douyinBot.getFriendList(true)
      if (!Array.isArray(friends) || friends.length === 0) {
        await e.reply('当前抖音好友列表为空。')
        return true
      }

      const arg = (e.msg.match(/^#?(?:抖音|douyin|dy)好友(?:列表)?(?:\s+(.+))?$/i)?.[1] ?? '').trim()

      // 纯数字参数视为页码，其余视为关键词搜索
      let filtered = friends
      let page = 1
      let keyword = ''

      if (/^\d+$/.test(arg)) {
        page = Math.max(1, Number.parseInt(arg, 10))
      } else if (arg) {
        keyword = arg.toLowerCase()
        filtered = friends.filter((f) => {
          const text = [
            f.remark,
            f.nick,
            f.nickname,
            f.name,
            f.userId,
            f.user_id,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
          return text.includes(keyword)
        })
      }

      if (filtered.length === 0) {
        await e.reply(`未找到包含「${arg}」的抖音好友（共 ${friends.length} 位好友）。`)
        return true
      }

      const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
      if (page > totalPages) page = totalPages

      const start = (page - 1) * PAGE_SIZE
      const pageItems = filtered.slice(start, start + PAGE_SIZE)

      const header = keyword
        ? `抖音好友搜索「${arg}」结果（共 ${filtered.length} 位）：`
        : `抖音好友列表（共 ${friends.length} 位，第 ${page}/${totalPages} 页）：`

      const lines = pageItems.map((item, idx) => formatFriend(item, start + idx + 1))

      if (!keyword && totalPages > 1) {
        lines.push(`---`)
        lines.push(`发送「#抖音好友 页码」翻页，或「#抖音好友 关键词」搜索`)
      }

      await e.reply([header, ...lines].join('\n'))
      return true
    } catch (err) {
      logger.error('[karin-plugin-douyin] 获取抖音好友列表失败:', err)
      await e.reply(`获取抖音好友列表失败：${err?.message || err}`)
      return true
    }
  },
  {
    name: '抖音好友列表',
    priority: 1000,
    log: true,
  }
)
