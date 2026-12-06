import path from 'node:path'
import { config, karin, logger, segment } from 'node-karin'
import { loadConfig, RESOURCES_DIR, saveConfig } from '../lib/config.js'
import { findDouyinBot, normalizeFriend } from '../lib/douyin.js'

const FRIENDS_TEMPLATE = path.join(RESOURCES_DIR, 'friends.html')
const PAGE_SIZE = 30

function selectCloseFriends (friends, pluginCfg) {
  const nativeClose = friends.filter((f) => f?.close_friend === true || f?.closeFriend === true)
  if (nativeClose.length > 0) {
    return {
      list: nativeClose,
      mode: 'native',
    }
  }

  if (pluginCfg.closeFriendIds.length > 0) {
    const idSet = new Set(pluginCfg.closeFriendIds)
    return {
      list: friends.filter((f) => idSet.has(String(f.userId || f.user_id || f.uin || ''))),
      mode: 'ids',
    }
  }

  return {
    list: friends.slice(0, pluginCfg.closeFriendCount),
    mode: 'topN',
  }
}

function buildTextFallback (data) {
  const lines = [`${data.title}（${data.statText}）`]
  lines.push(`--- ${data.listTitle} ---`)
  if (data.items.length === 0) {
    lines.push('暂无符合条件的抖音好友')
  } else {
    for (const item of data.items) {
      const name = item.subNick ? `${item.displayName} (${item.subNick})` : item.displayName
      lines.push(data.showUid ? `${item.index}. ${name} [${item.uid}]` : `${item.index}. ${name}`)
    }
  }
  if (data.tipText) {
    lines.push('---')
    lines.push(data.tipText)
  }
  return lines.join('\n')
}

async function replyFriendsCard (e, renderData) {
  try {
    const img = await karin.render({
      name: 'karin-plugin-douyin-friends',
      type: 'png',
      file: FRIENDS_TEMPLATE,
      data: {
        karinVersion: config.pkg()?.version || '',
        ...renderData,
      },
      setViewport: {
        deviceScaleFactor: 2,
      },
    })
    const src = img.startsWith('base64://') ? img : `base64://${img}`
    await e.reply(segment.image(src))
  } catch (err) {
    logger.warn('[karin-plugin-douyin] 好友页面渲染失败，已回退为文本输出:', err)
    await e.reply(buildTextFallback(renderData))
  }
}

export const douyinFriendList = karin.command(
  /^#?(?:抖音|douyin|dy)(?:好友|密友)(?:列表)?(?:\s+(.+))?$/i,
  async (e) => {
    const douyinBot = findDouyinBot()
    if (!douyinBot) {
      await e.reply('未找到已连接的抖音 Bot，请检查 OneBots 抖音账号是否在线。')
      return true
    }

    try {
      const pluginCfg = loadConfig()
      const friends = await douyinBot.getFriendList(true)

      if (!Array.isArray(friends) || friends.length === 0) {
        await replyFriendsCard(e, {
          title: '抖音密友',
          subtitle: '当前抖音好友列表为空',
          statText: '共 0 位好友',
          listTitle: '密友列表',
          listSub: '0 位',
          showUid: false,
          items: [],
          tipText: '',
        })
        return true
      }

      const rawArg = (e.msg.match(/^#?(?:抖音|douyin|dy)(?:好友|密友)(?:列表)?(?:\s+(.+))?$/i)?.[1] ?? '').trim()

      // 模式 1：查看全部好友（#抖音好友 全部 [页码]）
      const allMatch = rawArg.match(/^(?:全部|all)(?:\s+(\d+))?$/i)
      if (allMatch) {
        const totalPages = Math.max(1, Math.ceil(friends.length / PAGE_SIZE))
        const page = Math.min(totalPages, Math.max(1, Number.parseInt(allMatch[1] || '1', 10)))
        const start = (page - 1) * PAGE_SIZE
        const pageItems = friends
          .slice(start, start + PAGE_SIZE)
          .map((item, idx) => normalizeFriend(item, start + idx + 1))

        await replyFriendsCard(e, {
          title: '抖音全部好友',
          subtitle: '按抖音默认顺序排列（密友置顶）',
          statText: `第 ${page}/${totalPages} 页 · 共 ${friends.length} 位`,
          listTitle: '全部好友',
          listSub: `展示第 ${start + 1}–${start + pageItems.length} 位`,
          showUid: true,
          items: pageItems,
          tipText: totalPages > 1
            ? '发送「#抖音好友 全部 页码」翻页，或发送「#抖音密友」仅看密友'
            : '发送「#抖音密友」仅看密友，或发送「#抖音好友 关键词」搜索',
        })
        return true
      }

      // 模式 2：关键词搜索（#抖音好友 关键词）
      if (rawArg) {
        const keyword = rawArg.toLowerCase()
        const matched = friends.filter((f) => {
          const text = [f.remark, f.nick, f.nickname, f.name, f.userId, f.user_id]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
          return text.includes(keyword)
        })

        const items = matched
          .slice(0, PAGE_SIZE)
          .map((item, idx) => normalizeFriend(item, idx + 1))

        await replyFriendsCard(e, {
          title: `抖音好友搜索 · ${rawArg}`,
          subtitle: '按备注、昵称与 ID 模糊匹配',
          statText: `匹配 ${matched.length} / ${friends.length} 位`,
          listTitle: '搜索结果',
          listSub: matched.length > PAGE_SIZE ? `仅展示前 ${PAGE_SIZE} 位` : `共 ${matched.length} 位`,
          showUid: true,
          items,
          tipText: '发送「#抖音密友」查看密友列表，或「#抖音好友 全部」查看全部好友',
        })
        return true
      }

      // 模式 3（默认）：只显示密友列表
      const { list: closeFriends, mode } = selectCloseFriends(friends, pluginCfg)
      const items = closeFriends.map((item, idx) => normalizeFriend(item, idx + 1, '密友'))

      const listSub = mode === 'native'
        ? `共 ${items.length} 位密友`
        : mode === 'ids'
          ? `已配置 ${items.length} 位密友`
          : `置顶前 ${items.length} 位（总好友 ${friends.length} 位）`

      const tipText = mode === 'topN'
        ? `提示：OneBot v11 暂未透出密友标记，当前按置顶顺序取前 ${pluginCfg.closeFriendCount} 位。发「#抖音密友数 数字」调整数量，或在 WebUI 插件设置中指定密友。`
        : '发送「#抖音好友 全部」查看全部好友，或「#抖音好友 关键词」搜索'

      await replyFriendsCard(e, {
        title: '抖音密友',
        subtitle: 'Douyin Close Friends',
        statText: `密友 ${items.length} 位 · 总计 ${friends.length} 位`,
        listTitle: '密友列表',
        listSub,
        showUid: false,
        items,
        tipText,
      })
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

export const douyinCloseFriendCount = karin.command(
  /^#?(?:抖音|douyin|dy)密友(?:数量|数)\s*(\d+)$/i,
  async (e) => {
    const match = e.msg.match(/^#?(?:抖音|douyin|dy)密友(?:数量|数)\s*(\d+)$/i)
    const count = Number.parseInt(match?.[1] || '', 10)
    if (!Number.isInteger(count) || count < 1 || count > 200) {
      await e.reply('请输入 1–200 之间的数字，例如：#抖音密友数 5')
      return true
    }

    const next = {
      ...loadConfig(),
      closeFriendCount: count,
    }
    saveConfig(next)
    await e.reply(`已将默认展示的抖音密友数量调整为前 ${count} 位，发送「#抖音密友」即可查看效果。`)
    return true
  },
  {
    name: '设置抖音密友数量',
    priority: 1000,
    log: true,
  }
)
