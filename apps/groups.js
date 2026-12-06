import path from 'node:path'
import { config, karin, logger, segment } from 'node-karin'
import { RESOURCES_DIR } from '../lib/config.js'
import {
  findDouyinBot,
  formatSendError,
  normalizeGroup,
  sendDouyinGroupImage,
  sendDouyinGroupText,
} from '../lib/douyin.js'
import { appendSendLog } from '../lib/sendLog.js'

const GROUPS_TEMPLATE = path.join(RESOURCES_DIR, 'groups.html')
const PAGE_SIZE = 30

function buildGroupsTextFallback (data) {
  const lines = [`${data.title}（${data.statText}）`, `--- ${data.listTitle} ---`]
  if (data.items.length === 0) {
    lines.push('暂无符合条件的抖音群聊')
  } else {
    for (const item of data.items) {
      lines.push(`${item.index}. ${item.groupName}（${item.memberCount}人） [${item.groupId}]`)
    }
  }
  if (data.tipText) {
    lines.push('---')
    lines.push(data.tipText)
  }
  return lines.join('\n')
}

async function replyGroupsCard (e, renderData) {
  try {
    const img = await karin.render({
      name: 'karin-plugin-douyin-groups',
      type: 'png',
      file: GROUPS_TEMPLATE,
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
    logger.warn('[karin-plugin-douyin] 群聊列表卡片渲染失败，已回退为文本输出:', err)
    await e.reply(buildGroupsTextFallback(renderData))
  }
}

/**
 * 按群 ID、群列表序号、精确群名或模糊群名解析目标群聊
 * @param {Array<ReturnType<typeof normalizeGroup>>} groups
 * @param {string} target
 */
function resolveTargetGroup (groups, target) {
  const query = String(target || '').trim()
  if (!query) return { group: null, ambiguous: [] }

  // 1. 精确匹配群 ID
  const byId = groups.find((g) => g.groupId === query)
  if (byId) return { group: byId, ambiguous: [] }

  // 2. 群列表序号（1..N）
  if (/^\d+$/.test(query)) {
    const idx = Number.parseInt(query, 10)
    if (idx >= 1 && idx <= groups.length) {
      return { group: groups[idx - 1], ambiguous: [] }
    }
  }

  // 3. 精确匹配群名（忽略大小写）
  const lower = query.toLowerCase()
  const exactName = groups.find((g) => g.groupName.toLowerCase() === lower)
  if (exactName) return { group: exactName, ambiguous: [] }

  // 4. 模糊匹配群名
  const fuzzy = groups.filter((g) => g.groupName.toLowerCase().includes(lower))
  if (fuzzy.length === 1) return { group: fuzzy[0], ambiguous: [] }
  if (fuzzy.length > 1) return { group: null, ambiguous: fuzzy }

  return { group: null, ambiguous: [] }
}

/**
 * 从当前消息事件中提取附带的图片资源（如有）
 */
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

export const douyinGroupList = karin.command(
  /^#?(?:抖音|douyin|dy)群(?:聊)?(?:列表)?(?:\s+(.+))?$/i,
  async (e) => {
    const douyinBot = findDouyinBot()
    if (!douyinBot) {
      await e.reply('未找到已连接的抖音 Bot，请检查 OneBots 抖音账号是否在线。')
      return true
    }

    try {
      const rawGroups = await douyinBot.getGroupList(true)
      const groups = (Array.isArray(rawGroups) ? rawGroups : []).map((g, idx) => normalizeGroup(g, idx + 1))

      if (groups.length === 0) {
        await replyGroupsCard(e, {
          title: '抖音群聊列表',
          subtitle: 'Douyin Groups',
          statText: '共 0 个群聊',
          listTitle: '全部群聊',
          listSub: '0 个',
          items: [],
          tipText: '',
        })
        return true
      }

      const rawArg = (e.msg.match(/^#?(?:抖音|douyin|dy)群(?:聊)?(?:列表)?(?:\s+(.+))?$/i)?.[1] ?? '').trim()

      // 关键词搜索模式（非纯数字页码，也不是「全部」）
      if (rawArg && !/^\d+$/.test(rawArg) && !/^(?:全部|all)$/i.test(rawArg)) {
        const keyword = rawArg.toLowerCase()
        const matched = groups.filter((g) =>
          g.groupName.toLowerCase().includes(keyword) || g.groupId.includes(keyword)
        )

        await replyGroupsCard(e, {
          title: `抖音群聊搜索 · ${rawArg}`,
          subtitle: '按群名称与群 ID 模糊匹配',
          statText: `匹配 ${matched.length} / ${groups.length} 个`,
          listTitle: '搜索结果',
          listSub: matched.length > PAGE_SIZE ? `仅展示前 ${PAGE_SIZE} 个` : `共 ${matched.length} 个`,
          items: matched.slice(0, PAGE_SIZE),
          tipText: '发送「#抖音群发 序号/群ID/群名 消息内容」可直接向对应群发送消息',
        })
        return true
      }

      // 全部/分页模式
      const totalPages = Math.max(1, Math.ceil(groups.length / PAGE_SIZE))
      const page = /^\d+$/.test(rawArg)
        ? Math.min(totalPages, Math.max(1, Number.parseInt(rawArg, 10)))
        : 1
      const start = (page - 1) * PAGE_SIZE
      const pageItems = groups.slice(start, start + PAGE_SIZE)

      await replyGroupsCard(e, {
        title: '抖音群聊列表',
        subtitle: 'Douyin Groups · 可按序号、群名或群 ID 发送消息',
        statText: totalPages > 1 ? `第 ${page}/${totalPages} 页 · 共 ${groups.length} 个` : `共 ${groups.length} 个群聊`,
        listTitle: '已加入群聊',
        listSub: `展示第 ${start + 1}–${start + pageItems.length} 个`,
        items: pageItems,
        tipText: '发送「#抖音群发 1 你好」或「#抖音群发 群ID 你好」即可向对应群发送消息',
      })
      return true
    } catch (err) {
      logger.error('[karin-plugin-douyin] 获取抖音群聊列表失败:', err)
      await e.reply(`获取抖音群聊列表失败：${err?.message || err}`)
      return true
    }
  },
  {
    name: '抖音群聊列表',
    priority: 1000,
    log: true,
  }
)

export const douyinSendGroupMsg = karin.command(
  /^#?(?:抖音|douyin|dy)(?:群发|发群消息|群消息)(?:\s+([\s\S]+))?$/i,
  async (e) => {
    const rawBody = (e.msg.match(/^#?(?:抖音|douyin|dy)(?:群发|发群消息|群消息)(?:\s+([\s\S]+))?$/i)?.[1] ?? '').trim()
    const images = extractAttachedImages(e)

    if (!rawBody) {
      await e.reply('用法：#抖音群发 <序号/群ID/群名> <消息内容>\n例如：#抖音群发 1 大家好\n先发「#抖音群聊」可查看群序号和群 ID。')
      return true
    }

    const firstSpaceIdx = rawBody.search(/\s/)
    const targetRaw = firstSpaceIdx === -1 ? rawBody : rawBody.slice(0, firstSpaceIdx).trim()
    const textContent = firstSpaceIdx === -1 ? '' : rawBody.slice(firstSpaceIdx).trim()

    if (!textContent && images.length === 0) {
      await e.reply('请填写要发送的消息内容（或附带图片），例如：#抖音群发 1 大家好')
      return true
    }

    const douyinBot = findDouyinBot()
    if (!douyinBot) {
      if (textContent) {
        appendSendLog({
          taskName: '群发消息',
          trigger: 'manual',
          total: 1,
          success: 0,
          failed: 1,
          error: '未找到已连接的抖音 Bot',
          details: [{
            uid: targetRaw,
            name: targetRaw,
            scene: 'group',
            ok: false,
            text: textContent,
            error: '未找到已连接的抖音 Bot',
          }],
        })
      }
      await e.reply('未找到已连接的抖音 Bot，请检查 OneBots 抖音账号是否在线。')
      return true
    }

    try {
      const rawGroups = await douyinBot.getGroupList(true)
      const groups = (Array.isArray(rawGroups) ? rawGroups : []).map((g, idx) => normalizeGroup(g, idx + 1))
      const { group, ambiguous } = resolveTargetGroup(groups, targetRaw)

      if (ambiguous.length > 0) {
        const lines = [`匹配到多个包含「${targetRaw}」的抖音群聊，请改用序号或完整群 ID：`]
        for (const item of ambiguous.slice(0, 10)) {
          lines.push(`${item.index}. ${item.groupName} [${item.groupId}]`)
        }
        await e.reply(lines.join('\n'))
        return true
      }

      if (!group) {
        await e.reply(`未找到目标群聊「${targetRaw}」，请先发送「#抖音群聊」查看可用群序号、群名或群 ID。`)
        return true
      }

      let sentParts = 0
      try {
        if (textContent) {
          await sendDouyinGroupText(douyinBot, group.groupId, textContent)
          sentParts++
        }
        for (const file of images) {
          await sendDouyinGroupImage(douyinBot, group.groupId, file)
          sentParts++
        }

        appendSendLog({
          taskName: '群发消息',
          trigger: 'manual',
          total: 1,
          success: 1,
          failed: 0,
          error: '',
          details: [{
            uid: group.groupId,
            name: group.groupName,
            scene: 'group',
            ok: true,
            text: textContent || `[图片 × ${images.length}]`,
          }],
        })

        const extra = images.length > 0 ? `（含 ${images.length} 张图片，共发送 ${sentParts} 条）` : ''
        await e.reply(`已发送消息到抖音群「${group.groupName}」[${group.groupId}]${extra}`)
        return true
      } catch (sendErr) {
        const reason = formatSendError(sendErr)
        logger.error(`[karin-plugin-douyin] 发送抖音群消息失败 (${group.groupName} / ${group.groupId}):`, sendErr)
        appendSendLog({
          taskName: '群发消息',
          trigger: 'manual',
          total: 1,
          success: 0,
          failed: 1,
          error: reason,
          details: [{
            uid: group.groupId,
            name: group.groupName,
            scene: 'group',
            ok: false,
            text: textContent || `[图片 × ${images.length}]`,
            error: reason,
          }],
        })
        await e.reply(`发送消息到抖音群「${group.groupName}」失败：${reason}\n已记入失败日志，可发「#抖音失败日志」查看或「#抖音重试」重试。`)
        return true
      }
    } catch (err) {
      logger.error('[karin-plugin-douyin] 群发消息流程异常:', err)
      await e.reply(`发送抖音群消息失败：${err?.message || err}`)
      return true
    }
  },
  {
    name: '发送抖音群消息',
    priority: 1000,
    log: true,
  }
)
