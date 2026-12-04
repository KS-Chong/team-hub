import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { HubBoard, HubDecision, HubHandoff, HubPlan, HubShift, HubStatus, HubStep } from '../types'
import { W, boardSvg, emptyQueueSvg, handoffRowSvg, offlineCardSvg, sectionSvg, usageTone } from './board-svg'
import type { UsageMeter } from './board-svg'
import { estimate, median, remainingText } from './estimate'
import {
  DECISION_CLOSE_SPEC,
  DECISION_CLOSE_TOOL,
  DECISION_SPEC,
  DECISION_TOOL,
  HANDOFF_DONE_SPEC,
  HANDOFF_DONE_TOOL,
  HANDOFF_SPEC,
  HANDOFF_TOOL,
  SHIFT_SPEC,
  SHIFT_TOOL,
  acceptAllPrompt,
  acceptPrompt,
  answerPrompt,
  buildHandoff,
  employeeLabel,
  knownTaskWindows,
  tagOf,
  newDecisionId,
  newShiftId,
  rulesText,
  shiftPrompt,
  taskLabelFrom,
  taskRulesText,
} from './handoff'
import { OFFICE_PORT, buildFloor, randomToken } from './office'
import type { OfficeAction } from './office'
import { VERSION } from './version'

const PANE = 'team-hub'
const NEW_DEPARTMENT = '__new__'
const tick = atom({ plugin: 'team-hub', key: 'tick' } as const, 0)
const name = atom({ plugin: 'team-hub', key: 'name' } as const, '')
const last = atom({ plugin: 'team-hub', key: 'last' } as const, '')
const since = atom({ plugin: 'team-hub', key: 'since' } as const, 0)
const steps = atom({ plugin: 'team-hub', key: 'steps' } as const, [] as HubStep[])
const notified = atom({ plugin: 'team-hub', key: 'notified' } as const, [] as string[])
const stepMark = atom({ plugin: 'team-hub', key: 'stepMark' } as const, 0)
const task = atom({ plugin: 'team-hub', key: 'task' } as const, '')
const stale = atom({ plugin: 'team-hub', key: 'stale' } as const, false)
const doneSeen = atom({ plugin: 'team-hub', key: 'doneSeen' } as const, {} as Record<string, number>)
// 正在问「只收起卡片 / 连部门一起删」的那张离线卡片(窗口的会话编号)
const removing = atom({ plugin: 'team-hub', key: 'removing' } as const, '')
// 正在问「关掉这条交接」的那一条(还在等 / 已接手的;部门窗口关了没人做时用)
const closing = atom({ plugin: 'team-hub', key: 'closing' } as const, '')
// 好几条交接在等时,合成卡片展开成逐条处理了没有(默认收起)
const batchOpen = atom({ plugin: 'team-hub', key: 'batchOpen' } as const, false)
// 没选部门的窗口 = 任务窗口:名字取老板交代的第一句
const taskLabel = atom({ plugin: 'team-hub', key: 'taskLabel' } as const, '')
// 这个窗口交出去、已经有结果(做完 / 退回)并弹过提醒的交接;还没回来说「继续」的另记一份
const replied = atom({ plugin: 'team-hub', key: 'replied' } as const, [] as string[])
const repliesPending = atom({ plugin: 'team-hub', key: 'repliesPending' } as const, [] as string[])
// 这个窗口手上那件事属于哪个任务(接手交接时带过来的);交出去的交接照样带上
const currentTag = atom({ plugin: 'team-hub', key: 'currentTag' } as const, '')
// 正在给哪一条交接改派员工
const reassigning = atom({ plugin: 'team-hub', key: 'reassigning' } as const, '')
// 这个窗口换班交过笔记了:不再接活
const retired = atom({ plugin: 'team-hub', key: 'retired' } as const, false)

const HANDOFF_FULL = `mcp__team-hub__${HANDOFF_TOOL}`
const HANDOFF_DONE_FULL = `mcp__team-hub__${HANDOFF_DONE_TOOL}`
const DECISION_FULL = `mcp__team-hub__${DECISION_TOOL}`
const DECISION_CLOSE_FULL = `mcp__team-hub__${DECISION_CLOSE_TOOL}`
const SHIFT_FULL = `mcp__team-hub__${SHIFT_TOOL}`

// 做完一轮超过这么久,才通知其他窗口「XX 部门做完了」;短的来回不吵
const NOTIFY_DONE_AFTER = 3 * 60000

// 插件更新了,这个窗口还在跑旧版:比一下磁盘上的版本号
const checkVersion = async ($: EngineInterface) => {
  try {
    const text = String(await $.fs.read(`${$.plugin.root}/hooks/version.ts`))
    const onDisk = /VERSION = '([^']+)'/.exec(text)?.[1]
    // 一样就清掉:$.state 在 /reload-plugins 之后还留着,旧版留下的「过期」标记要靠这里撤掉
    if (onDisk) await update($, stale, () => onDisk !== VERSION)
  } catch {
    // 读不到就不提醒
  }
}

const SLASH = /[\\/]/
const baseName = (path: unknown) => String(path ?? '').split(SLASH).filter(Boolean).pop() ?? ''
const clip = (text: string, size = 40) => (text.length > size ? `${text.slice(0, size - 1)}…` : text)

// ---------- 看板放在项目外面:~/.claude/team-hub/boards/<项目路径拼成的名字>/,不进项目的 git ----------

const boardKey = (root: string) => root.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

// 这个窗口属于哪个项目:桌面版开在 worktree(项目的独立工作副本)里时,算回主项目,和其他窗口共用一块看板
const projectRoot = async ($: EngineInterface) => {
  const root = await $.session.root()
  try {
    const pointer = String(await $.fs.read(`${root}/.git`))
    if (pointer.startsWith('gitdir:') && /[\\/]worktrees[\\/]/.test(pointer)) {
      const repo = await $.session.repo()
      if (repo?.root) return repo.root
    }
  } catch {
    // .git 是文件夹(普通项目)或者没有 git:就用这个窗口自己的目录
  }
  return root
}

// 早期版本(插件还叫 lighthouse-hub)把看板放在 ~/.claude/lighthouse-hub/:那里已经有这个项目的看板就照旧用,不搬家
const LEGACY_DATA_DIRS = ['lighthouse-hub']

const boardDir = async ($: EngineInterface) => {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || ''
  const key = boardKey(await projectRoot($))
  for (const legacy of LEGACY_DATA_DIRS) {
    const dir = `${home}/.claude/${legacy}/boards/${key}`
    if (await $.fs.exists(`${dir}/board.json`)) return dir
  }
  return `${home}/.claude/team-hub/boards/${key}`
}
const statusDir = async ($: EngineInterface) => `${await boardDir($)}/status`
const queueDir = async ($: EngineInterface) => `${await boardDir($)}/queue`

// 有 board.json = 这个项目开了指挥台;没开的项目里插件什么都不显示
const loadBoard = async ($: EngineInterface): Promise<HubBoard | undefined> => {
  try {
    return JSON.parse(String(await $.fs.read(`${await boardDir($)}/board.json`))) as HubBoard
  } catch {
    return undefined
  }
}
const saveBoard = async ($: EngineInterface, board: HubBoard) =>
  $.fs.write(`${await boardDir($)}/board.json`, JSON.stringify(board, null, 2))

const dutiesOf = (board: HubBoard | undefined) =>
  Object.fromEntries(Object.entries(board?.departments ?? {}).map(([one, info]) => [one, info.duty]))

const enableBoard = async ($: EngineInterface) => {
  const existing = await loadBoard($)
  if (existing) return existing
  const root = await projectRoot($)
  const board: HubBoard = { project: baseName(root), root, createdAt: Date.now(), departments: {} }
  await saveBoard($, board)
  await registerTools($)
  return board
}

const registerTools = async ($: EngineInterface) => {
  await $.tool.register(HANDOFF_SPEC)
  await $.tool.register(HANDOFF_DONE_SPEC)
  await $.tool.register(DECISION_SPEC)
  await $.tool.register(DECISION_CLOSE_SPEC)
  await $.tool.register(SHIFT_SPEC)
}

// ---------- 换班 ----------

const shiftDir = async ($: EngineInterface) => `${await boardDir($)}/shifts`

const loadShifts = async ($: EngineInterface) => {
  const dir = await shiftDir($)
  if (!(await $.fs.exists(dir))) return [] as HubShift[]
  const entries = (await $.fs.list(dir)).filter(one => one.kind === 'file' && one.name.endsWith('.json'))
  const all = await Promise.all(
    entries.map(one =>
      $.fs
        .read(`${dir}/${one.name}`)
        .then(text => JSON.parse(String(text)) as HubShift)
        .catch(() => undefined),
    ),
  )
  return all.filter((one): one is HubShift => one !== undefined).sort((a, b) => a.createdAt - b.createdAt)
}

const saveShift = async ($: EngineInterface, item: HubShift) =>
  $.fs.write(`${await shiftDir($)}/${item.id}.json`, JSON.stringify(item, null, 2))

const SHIFT_ACTIVE: HubShift['status'][] = ['asked', 'writing', 'written']

// ---------- 等你决定 ----------

const decisionDir = async ($: EngineInterface) => `${await boardDir($)}/decisions`

const loadDecisions = async ($: EngineInterface) => {
  const dir = await decisionDir($)
  if (!(await $.fs.exists(dir))) return []
  const entries = (await $.fs.list(dir)).filter(one => one.kind === 'file' && one.name.endsWith('.json'))
  const all = await Promise.all(
    entries.map(one =>
      $.fs
        .read(`${dir}/${one.name}`)
        .then(text => JSON.parse(String(text)) as HubDecision)
        .catch(() => undefined),
    ),
  )
  return all.filter((one): one is HubDecision => one !== undefined).sort((a, b) => a.createdAt - b.createdAt)
}

const saveDecision = async ($: EngineInterface, item: HubDecision) =>
  $.fs.write(`${await decisionDir($)}/${item.id}.json`, JSON.stringify(item, null, 2))

// 老板在面板上回答:记下答案,由问的那个窗口自己取走(那个窗口每 5 秒看一次)
const answerDecision = async ($: EngineInterface, id: string, answer: string) => {
  const text = answer.trim()
  if (!text) return
  const item = (await loadDecisions($)).find(one => one.id === id)
  if (!item || item.status !== 'open') return
  await saveDecision($, { ...item, status: 'answered', answer: text, updatedAt: Date.now() })
  $.ui.toast(`已回答:${clip(item.question, 30)} → ${clip(text, 20)}`)
}

const closeDecision = async ($: EngineInterface, id: string) => {
  const item = (await loadDecisions($)).find(one => one.id === id)
  if (!item || item.status !== 'open') return
  await saveDecision($, { ...item, status: 'closed', updatedAt: Date.now() })
}

// ---------- 每个部门最近几轮 / 每步的实际用时,只拿来估剩余时间 ----------

const HISTORY = 15
const historyKey = async ($: EngineInterface, kind: 'turns' | 'stepms', department: string) =>
  `${boardKey(await projectRoot($))}:${kind}:${department}`
const readHistory = async ($: EngineInterface, key: string) => {
  const saved = await $.store.get(key)
  return Array.isArray(saved) ? saved.filter((n): n is number => typeof n === 'number' && n > 0) : []
}
const pushHistory = async ($: EngineInterface, key: string, ms: number) => {
  if (!(ms > 2000)) return
  await $.store.set(key, [...(await readHistory($, key)), Math.round(ms)].slice(-HISTORY))
}

// ---------- 这个窗口的状态 ----------

const describe = (tool: string, input: Record<string, unknown>) => {
  if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit') return `改 ${baseName(input.file_path ?? input.notebook_path)}`
  if (tool === 'Read') return `读 ${baseName(input.file_path)}`
  if (tool === 'Bash' || tool === 'PowerShell') return `跑命令：${clip(String(input.description ?? input.command ?? ''))}`
  if (tool === 'Grep' || tool === 'Glob') return `搜索 ${clip(String(input.pattern ?? ''), 30)}`
  if (tool === 'Agent') return `派子代理：${clip(String(input.description ?? ''))}`
  if (tool === 'SendMessage') return `发消息给 ${String(input.to ?? '')}`
  if (tool === 'TodoWrite' || tool === 'TaskCreate' || tool === 'TaskUpdate') return '更新步骤清单'
  if (tool === HANDOFF_FULL) return `交接给 ${String(input.to ?? '')}`
  if (tool === HANDOFF_DONE_FULL) return `交接 ${String(input.id ?? '')} 做完`
  if (tool === DECISION_FULL) return `等你决定:${clip(String(input.question ?? ''), 30)}`
  if (tool === DECISION_CLOSE_FULL) return `问题 ${String(input.id ?? '')} 已答`
  if (tool === SHIFT_FULL) return '写交班笔记'
  return `用 ${tool.replace(/^mcp__[^_]+__/, '')}`
}

// 步骤清单只照抄 AI 自己列的,不估算
const planOf = (list: HubStep[]): HubPlan | undefined => {
  if (list.length === 0) return undefined
  const current = list.find(one => one.status === 'in_progress') ?? list.find(one => one.status === 'pending')
  return {
    done: list.filter(one => one.status === 'completed').length,
    total: list.length,
    current: current?.title ?? '',
  }
}

// AI 改了步骤清单:TodoWrite 每次给整张清单;TaskCreate / TaskUpdate 一条一条改
const trackSteps = async ($: EngineInterface, tool: string, input: Record<string, unknown>, resultText: string) => {
  if (tool === 'TodoWrite' && Array.isArray(input.todos)) {
    const todos = input.todos as Array<{ content?: string; activeForm?: string; status?: HubStep['status'] }>
    await update($, steps, () =>
      todos.map((one, i) => ({ id: String(i), title: String(one.activeForm || one.content || ''), status: one.status ?? 'pending' })),
    )
  }
  if (tool === 'TaskCreate') {
    const id = /#?(\d+)/.exec(resultText)?.[1]
    await update($, steps, list => [
      ...list,
      { id: id ?? String(list.length + 1), title: String(input.activeForm || input.subject || ''), status: 'pending' },
    ])
  }
  if (tool === 'TaskUpdate') {
    const id = String(input.taskId ?? '')
    await update($, steps, list =>
      input.status === 'deleted'
        ? list.filter(one => one.id !== id)
        : list.map(one =>
            one.id === id
              ? {
                  ...one,
                  title: String(input.activeForm || input.subject || one.title),
                  status: (input.status as HubStep['status'] | undefined) ?? one.status,
                }
              : one,
          ),
    )
  }
}

// 这个窗口的上下文用了多少
const contextOf = async ($: EngineInterface) => {
  try {
    const pct = (await $.session.usage()).context.percent
    return typeof pct === 'number' ? Math.round(pct) : undefined
  } catch {
    return undefined
  }
}

// 员工号:同部门里一天内还在的员工占着的号不给,取最小的空位
const freeSeat = async ($: EngineInterface, department: string, sessionId: string) => {
  const used = new Set(
    (await readStatuses($))
      .filter(one => one.name === department && one.sessionId !== sessionId && !one.retired && Date.now() - (one.seen ?? one.at) < 24 * 3600000 && one.seat)
      .map(one => one.seat as number),
  )
  let seat = 1
  while (used.has(seat)) seat += 1
  return seat
}

// 只有开了指挥台、而且这个窗口已经选了部门,才报到
const report = async ($: EngineInterface, state: HubStatus['state'], action?: string, done?: HubStatus['lastDone']) => {
  try {
    if (action !== undefined) await update($, last, () => action)
    let department = await read($, name)
    const board = await loadBoard($)
    if (!department || !board) return
    const sessionId = await $.session.id()
    // 这个部门被并进别的部门了:改成那个部门的员工
    const merged = board.aliases?.[department]
    if (merged && merged !== department) {
      department = merged
      await update($, name, () => merged)
      await $.store.set(`name:${sessionId}`, merged)
    }
    const path = `${await statusDir($)}/${sessionId}.json`
    const saved = await $.fs
      .read(path)
      .then(text => JSON.parse(String(text)) as HubStatus)
      .catch(() => undefined)
    // 上一次做完的记录要留着,别的窗口靠它判断要不要提醒
    const previous = done ?? saved?.lastDone
    const seat = saved?.name === department && saved.seat ? saved.seat : await freeSeat($, department, sessionId)
    const tag = await read($, currentTag)
    const contextPct = await contextOf($)
    const startedAt = await read($, since)
    const mark = await read($, stepMark)
    const currentTask = await read($, task)
    const status: HubStatus = {
      lastDone: previous,
      task: state === 'busy' && currentTask ? currentTask : undefined,
      sessionId,
      name: department,
      state,
      last: await read($, last),
      at: Date.now(),
      seen: Date.now(),
      since: state === 'busy' && startedAt > 0 ? startedAt : undefined,
      plan: planOf(await read($, steps)),
      stepMark: mark > 0 ? mark : undefined,
      typicalTurnMs: median(await readHistory($, await historyKey($, 'turns', department))),
      typicalStepMs: median(await readHistory($, await historyKey($, 'stepms', department))),
      seat,
      taskTag: tag || undefined,
      contextPct,
      retired: (await read($, retired)) || undefined,
    }
    await $.fs.write(path, JSON.stringify(status, null, 2))
  } catch {
    // 报到失败不能挡住正常工作
  }
}

// 心跳:只改 seen 和状态,不动「最后动作」的时间;插件重载时误写的「离线」也在这里改回来
const beat = async ($: EngineInterface) => {
  if (!(await read($, name))) return
  try {
    const path = `${await statusDir($)}/${await $.session.id()}.json`
    const saved = JSON.parse(String(await $.fs.read(path))) as HubStatus
    const state: HubStatus['state'] = (await read($, since)) > 0 ? 'busy' : 'idle'
    const contextPct = (await contextOf($)) ?? saved.contextPct
    await $.fs.write(path, JSON.stringify({ ...saved, state, seen: Date.now(), contextPct }, null, 2))
  } catch {
    await report($, (await read($, since)) > 0 ? 'busy' : 'idle')
  }
}

// 选部门:选了已有的部门 = 接替那张卡片;新部门顺便记下分工
const setName = async ($: EngineInterface, wanted: string, duty?: string) => {
  const board = await enableBoard($)
  // 选了并掉的旧部门名:直接当新部门的员工
  const value = board.aliases?.[wanted] ?? wanted
  // 交过班的窗口重新选部门 = 复职
  await update($, retired, () => false)
  await $.store.set(`retired:${await $.session.id()}`, false)
  const known = board.departments[value]
  if (!known || (duty !== undefined && duty !== '')) {
    await saveBoard($, { ...board, departments: { ...board.departments, [value]: { duty: duty ?? known?.duty ?? '' } } })
  }
  await update($, name, () => value)
  await $.store.set(`name:${await $.session.id()}`, value)
  await report($, 'idle')
}

const ago = (at: number) => {
  const minutes = Math.floor((Date.now() - at) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`
}

const elapsed = (from: number) => {
  const minutes = Math.floor((Date.now() - from) / 60000)
  if (minutes < 1) return '刚开始'
  if (minutes < 60) return `已工作 ${minutes} 分钟`
  return `已工作 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

const OFFLINE_AFTER = 3 * 60000

// 超过 3 分钟没心跳就当离线(窗口被直接关掉时不一定来得及写「离线」)
const withLiveness = (one: HubStatus, now: number): HubStatus =>
  one.state !== 'offline' && (one.retired || now - (one.seen ?? one.at) > OFFLINE_AFTER) ? { ...one, state: 'offline' } : one

// 离线卡片上的 ×:只收起卡片(那个窗口再开工会自己回来),或者连部门一起删(「选部门」里不再列)
const hideCard = async ($: EngineInterface, sessionId: string) => {
  const path = `${await statusDir($)}/${sessionId}.json`
  try {
    const saved = JSON.parse(String(await $.fs.read(path))) as HubStatus
    await $.fs.write(path, JSON.stringify({ ...saved, hiddenAt: Date.now() }, null, 2))
  } catch {
    // 文件读不到就当已经没了
  }
  await update($, removing, () => '')
}

const removeDepartment = async ($: EngineInterface, sessionId: string, department: string) => {
  await hideCard($, sessionId)
  const board = await loadBoard($)
  if (!board || !board.departments[department]) return
  const { [department]: _gone, ...rest } = board.departments
  await saveBoard($, { ...board, departments: rest })
  $.ui.toast(`已删除部门「${department}」`)
}

// 把一个部门并进另一个:那些窗口下次报到就变成新部门的员工,旧名字不再列
const mergeDepartment = async ($: EngineInterface, from: string, into: string) => {
  const board = await loadBoard($)
  if (!board || from === into) return '两个部门名要不一样。'
  if (!board.departments[into]) return `没有叫「${into}」的部门。`
  const { [from]: gone, ...rest } = board.departments
  const aliases = Object.fromEntries(
    Object.entries({ ...(board.aliases ?? {}), [from]: into }).map(([old, target]) => [old, target === from ? into : target]),
  )
  await saveBoard($, { ...board, departments: rest, aliases })
  return gone ? `已把「${from}」并进「${into}」:那些窗口下次报到时会变成「${into}」的员工。` : `「${from}」不在部门名单上,已记下:以后选它的窗口会变成「${into}」的员工。`
}

const readStatuses = async ($: EngineInterface) => {
  const dir = await statusDir($)
  if (!(await $.fs.exists(dir))) return [] as HubStatus[]
  const entries = (await $.fs.list(dir)).filter(one => one.kind === 'file' && one.name.endsWith('.json'))
  const all = await Promise.all(
    entries.map(one =>
      $.fs
        .read(`${dir}/${one.name}`)
        .then(text => JSON.parse(String(text)) as HubStatus)
        .catch(() => undefined),
    ),
  )
  return all.filter((one): one is HubStatus => one !== undefined)
}

// 每个员工一张卡片:部门有人在线就只列在线的;全离线只留最近那一个
const loadAll = async ($: EngineInterface) => {
  const board = await loadBoard($)
  const aliases = board?.aliases ?? {}
  const order = Object.keys(board?.departments ?? {})
  const now = Date.now()
  const seen = (await readStatuses($))
    .filter(one => one.name && !one.name.startsWith('未命名 '))
    // 老板收起过、之后那个窗口也没再报到:不列
    .filter(one => !(one.hiddenAt && one.hiddenAt >= (one.seen ?? one.at)))
    .map(one => withLiveness({ ...one, name: aliases[one.name] ?? one.name }, now))
  const kept: HubStatus[] = []
  for (const department of new Set(seen.map(one => one.name))) {
    const members = seen.filter(one => one.name === department)
    const live = members.filter(one => one.state !== 'offline')
    if (live.length > 0) kept.push(...live)
    else {
      const latest = members.sort((a, b) => b.at - a.at)[0]
      if (latest && now - latest.at <= 24 * 3600000) kept.push(latest)
    }
  }
  const rank = (one: HubStatus) => (order.includes(one.name) ? order.indexOf(one.name) : order.length)
  return kept.sort(
    (a, b) =>
      (a.state === 'offline' ? 1 : 0) - (b.state === 'offline' ? 1 : 0) ||
      rank(a) - rank(b) ||
      a.name.localeCompare(b.name) ||
      (a.seat ?? 1) - (b.seat ?? 1),
  )
}

// ---------- 交接队列 ----------

const ENDED: HubHandoff['status'][] = ['done', 'declined', 'withdrawn']
const CLEAR_AFTER = 3600000

const loadHandoffs = async ($: EngineInterface) => {
  const dir = await queueDir($)
  if (!(await $.fs.exists(dir))) return []
  const entries = (await $.fs.list(dir)).filter(one => one.kind === 'file' && one.name.endsWith('.json'))
  const all = await Promise.all(
    entries.map(one =>
      $.fs
        .read(`${dir}/${one.name}`)
        .then(text => JSON.parse(String(text)) as HubHandoff)
        .catch(() => undefined),
    ),
  )
  return all.filter((one): one is HubHandoff => one !== undefined).sort((a, b) => b.createdAt - a.createdAt)
}

const saveHandoff = async ($: EngineInterface, item: HubHandoff) =>
  $.fs.write(`${await queueDir($)}/${item.id}.json`, JSON.stringify(item, null, 2))

// 队列只放没清掉的:结束的(完成 / 退回 / 撤回)1 小时后自动消失
const visibleHandoffs = (list: HubHandoff[], now: number) =>
  list.filter(one => !one.clearedAt && !(ENDED.includes(one.status) && now - one.updatedAt > CLEAR_AFTER)).slice(0, 8)

// 我是谁 + 现在哪些窗口在线(派给某个员工的交接,他离线了同部门的人才看得到)
type Me = { sessionId: string; name: string; live?: Set<string> }
const myName = async ($: EngineInterface): Promise<Me> => ({
  sessionId: await $.session.id(),
  name: await read($, name),
  live: new Set((await loadAll($)).filter(one => one.state !== 'offline').map(one => one.sessionId)),
})

// 交接 / 提问时写在「来自」那一栏的身份:选了部门就是部门,没选就是任务窗口
const sender = async ($: EngineInterface) => {
  const sessionId = await $.session.id()
  const department = await read($, name)
  if (department) return { sessionId, name: department, isTask: false }
  const label = (await read($, taskLabel)) || `任务 · ${sessionId.slice(0, 6)}`
  return { sessionId, name: label, isTask: true }
}

// 交给这个窗口的:按会话认;旧交接(没派给某个员工)按部门名认;派给的员工离线了,还在等的同部门员工也收得到
const isMine = (item: HubHandoff, me: Me) =>
  item.toSession === me.sessionId ||
  (me.name !== '' &&
    item.to === me.name &&
    (!item.assigned || (item.status === 'waiting' && me.live !== undefined && !me.live.has(item.toSession))))
// 已接手、还没标完成的:每一轮写进系统提示,做完才记得 handoff_done
const acceptedFor = async ($: EngineInterface, me: Me) =>
  (await loadHandoffs($))
    .filter(one => one.status === 'accepted' && isMine(one, me))
    .map(one => ({ id: one.id, from: one.from, title: one.title, acceptedAgo: ago(one.updatedAt), task: tagOf(one) }))

// 接手了:收件人改成这个窗口(可能是替离线的同事接的),手上的任务换成这一条的任务
const takeOver = async ($: EngineInterface, items: HubHandoff[]) => {
  const me = await $.session.id()
  const now = Date.now()
  for (const one of items) await saveHandoff($, { ...one, status: 'accepted', toSession: me, updatedAt: now })
  const tag = [...items].reverse().map(tagOf).find(Boolean)
  if (tag) {
    await update($, currentTag, () => tag)
    await $.store.set(`tag:${me}`, tag)
  }
}

// 老板按「换班」:窗口还开着就叫它写交班笔记;已经关了就直接把它手上的交接放出来等人接
const startShift = async ($: EngineInterface, sessionId: string) => {
  const target = (await loadAll($)).find(one => one.sessionId === sessionId)
    ?? (await readStatuses($)).find(one => one.sessionId === sessionId)
  if (!target) return
  if ((await loadShifts($)).some(one => one.fromSession === sessionId && SHIFT_ACTIVE.includes(one.status))) return
  const now = Date.now()
  const base: HubShift = {
    id: newShiftId(),
    department: target.name,
    from: employeeLabel(target, await loadAll($)),
    fromSession: sessionId,
    status: 'asked',
    createdAt: now,
    updatedAt: now,
  }
  if (target.state === 'offline') {
    const handoffs = (await loadHandoffs($))
      .filter(one => one.toSession === sessionId && (one.status === 'waiting' || one.status === 'accepted'))
      .map(one => one.id)
    await saveShift($, { ...base, status: 'written', note: '(这个窗口已经关了,没写交班笔记;看转过来的交接内容接着做)', tag: target.taskTag, handoffs })
    try {
      const path = `${await statusDir($)}/${sessionId}.json`
      const saved = JSON.parse(String(await $.fs.read(path))) as HubStatus
      await $.fs.write(path, JSON.stringify({ ...saved, retired: true }, null, 2))
    } catch {
      // 状态文件没了就算了
    }
    $.ui.toast(`${base.from} 已经离线:手上的交接等同部门空闲的员工接`)
    return
  }
  await saveShift($, base)
  $.ui.toast(`已叫 ${base.from} 写交班笔记`)
}

// 每 5 秒:老板叫我换班就写笔记;我空闲、同部门有人交了班,我来接
const checkShifts = async ($: EngineInterface) => {
  try {
    if (!(await loadBoard($))) return
    const me = await $.session.id()
    const shifts = await loadShifts($)
    const asked = shifts.find(one => one.fromSession === me && one.status === 'asked')
    if (asked) {
      await saveShift($, { ...asked, status: 'writing', updatedAt: Date.now() })
      await $.prompt.submit({ text: shiftPrompt() })
      return
    }
    const department = await read($, name)
    if (!department || (await read($, retired)) || (await read($, since)) > 0) return
    const ready = shifts.find(one => one.status === 'written' && one.department === department && one.fromSession !== me)
    if (!ready) return
    // 接之前再读一次:另一个空闲的员工可能刚接走
    const fresh = (await loadShifts($)).find(one => one.id === ready.id)
    if (!fresh || fresh.status !== 'written') return
    const all = await loadAll($)
    const self = all.find(one => one.sessionId === me)
    await saveShift($, {
      ...fresh,
      status: 'claimed',
      claimedBy: me,
      claimedName: self ? employeeLabel(self, all) : department,
      updatedAt: Date.now(),
    })
    const now = Date.now()
    const moved = (await loadHandoffs($)).filter(
      one => (fresh.handoffs ?? []).includes(one.id) && (one.status === 'waiting' || one.status === 'accepted'),
    )
    for (const one of moved) await saveHandoff($, { ...one, to: department, toSession: me, assigned: true, updatedAt: now })
    if (fresh.tag) {
      await update($, currentTag, () => fresh.tag as string)
      await $.store.set(`tag:${me}`, fresh.tag)
    }
    void openPane($)
    $.ui.toast(`你接了 ${fresh.from} 的班:交班笔记${moved.length > 0 ? `和 ${moved.length} 条交接` : ''}转给你了。说「继续」接着做。`, { timeoutMs: 15000 })
    void $.ui.notify(`${fresh.from} 的交班笔记转给你了`, { title: `${department} 接班` }).catch(() => undefined)
  } catch {
    // 换班读不到就等下一次
  }
}

// ---------- 办公室网页 ----------

const officeDir = async ($: EngineInterface) => {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || ''
  return `${home}/.claude/team-hub/office`
}

// 端口和钥匙:所有窗口共用一份,网页书签才一直能用
const officeConfig = async ($: EngineInterface) => {
  const path = `${await officeDir($)}/config.json`
  try {
    const saved = JSON.parse(String(await $.fs.read(path))) as { port?: number; token?: string }
    if (saved.port && saved.token) return { port: saved.port, token: saved.token }
  } catch {
    // 第一次用:下面建一份
  }
  const made = { port: OFFICE_PORT, token: randomToken() }
  await $.fs.write(path, JSON.stringify(made, null, 2))
  return made
}

const officeUrl = async ($: EngineInterface) => {
  const config = await officeConfig($)
  return `http://localhost:${config.port}/?k=${config.token}`
}

// 这层楼的快照:开着的窗口都写同一份,谁写都一样
const writeFloor = async ($: EngineInterface) => {
  const board = await loadBoard($)
  if (!board) return
  const key = boardKey(await projectRoot($))
  const floor = buildFloor(key, board, await loadAll($), await loadHandoffs($), await loadDecisions($), await loadShifts($), Date.now())
  await $.fs.write(`${await officeDir($)}/floor-${key}.json`, JSON.stringify(floor))
}

// 小服务:心跳 15 秒内有就是有人开着;没有就由这个窗口开一个(只在 Windows,用系统自带的 PowerShell)
let serverStartedAt = 0
const ensureServer = async ($: EngineInterface) => {
  try {
    if ((await $.env.get('OS')) !== 'Windows_NT') return
    if (!(await loadBoard($))) return
    const dir = await officeDir($)
    try {
      const beat = JSON.parse(String(await $.fs.read(`${dir}/server.json`))) as { at?: number }
      if (beat.at && Date.now() - beat.at < 15000) return
    } catch {
      // 还没开过
    }
    if (Date.now() - serverStartedAt < 20000) return
    serverStartedAt = Date.now()
    const config = await officeConfig($)
    const root = $.plugin.root
    void (async () => {
      try {
        const child = $.process.spawn({
          argv: [
            'powershell',
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            `${root}/office/server.ps1`,
            '-Port',
            String(config.port),
            '-Token',
            config.token,
            '-Dir',
            dir,
            '-Html',
            `${root}/office/office.html`,
          ],
        })
        for await (const _piece of child) {
          // 服务不说话;等它结束(窗口关了它就跟着停,别的窗口会再开)
        }
      } catch {
        // 开不起来就算了,侧栏照样能用
      }
    })()
  } catch {
    // 不影响工作
  }
}

// 一次接手几条:收件是这个窗口、还在等的才算,合成一条指令送进来
const acceptHandoffs = async ($: EngineInterface, ids: string[]) => {
  const me = await myName($)
  const still = (await loadHandoffs($)).filter(one => ids.includes(one.id) && one.status === 'waiting' && isMine(one, me))
  if (still.length === 0) return false
  await takeOver($, still)
  $.ui.toast(still.length === 1 ? `已接手 ${still[0]?.title ?? ''}` : `已接手 ${still.length} 条交接`)
  await $.prompt.submit({ text: still.length === 1 ? acceptPrompt(still[0] as HubHandoff) : acceptAllPrompt(still) })
  return true
}

// 网页上按的按钮:这一层楼的窗口取走照做;「接手」只由收件的那个窗口做(指令要送进它自己)
const processActions = async ($: EngineInterface) => {
  try {
    if (!(await loadBoard($))) return
    const dir = `${await officeDir($)}/actions`
    if (!(await $.fs.exists(dir))) return
    const key = boardKey(await projectRoot($))
    const entries = (await $.fs.list(dir)).filter(one => one.kind === 'file' && one.name.endsWith('.json'))
    if (entries.length === 0) return
    const me = await myName($)
    for (const entry of entries) {
      const path = `${dir}/${entry.name}`
      let action: OfficeAction
      try {
        action = JSON.parse(String(await $.fs.read(path))) as OfficeAction
      } catch {
        continue
      }
      if (action.floor !== key || action.doneAt || action.claimedBy) continue
      if (action.kind === 'accept') {
        const item = (await loadHandoffs($)).find(one => one.id === action.handoff)
        if (!item || !isMine(item, me)) continue
      }
      // 先占住再做:几个窗口同时看到也只做一次
      await $.fs.write(path, JSON.stringify({ ...action, claimedBy: me.sessionId, claimedAt: Date.now() }))
      const claimed = JSON.parse(String(await $.fs.read(path))) as OfficeAction
      if (claimed.claimedBy !== me.sessionId) continue
      const id = String(action.handoff ?? action.decision ?? '')
      if (action.kind === 'accept') await acceptHandoffs($, [id])
      if (action.kind === 'decline') {
        const item = (await loadHandoffs($)).find(one => one.id === id)
        if (item && item.status === 'waiting') await setStatus($, id, 'declined')
      }
      if (action.kind === 'answer' && action.answer) await answerDecision($, id, String(action.answer))
      if (action.kind === 'close-decision') await closeDecision($, id)
      if (action.kind === 'shift' && action.session) await startShift($, String(action.session))
      if (action.kind === 'reassign' && action.session) await reassign($, id, String(action.session))
      await $.fs.write(path, JSON.stringify({ ...claimed, doneAt: Date.now() }))
    }
  } catch {
    // 下一次再处理
  }
}

// 改派:还在等的交接换给同部门的另一个员工
const reassign = async ($: EngineInterface, id: string, sessionId: string) => {
  const item = (await loadHandoffs($)).find(one => one.id === id)
  await update($, reassigning, () => '')
  if (!item || item.status !== 'waiting' || item.toSession === sessionId) return
  const target = (await loadAll($)).find(one => one.sessionId === sessionId)
  if (!target) return
  await saveHandoff($, { ...item, to: target.name, toSession: sessionId, assigned: true, updatedAt: Date.now() })
  $.ui.toast(`已改派给 ${employeeLabel(target, await loadAll($))}:${clip(item.title, 24)}`)
}
const isSentByMe = (item: HubHandoff, me: Me) =>
  item.fromSession === me.sessionId || (me.name !== '' && item.from === me.name)

const setStatus = async ($: EngineInterface, id: string, status: HubHandoff['status'], extra: Partial<HubHandoff> = {}) => {
  const item = (await loadHandoffs($)).find(one => one.id === id)
  if (item === undefined) return undefined
  const next = { ...item, status, updatedAt: Date.now(), ...extra }
  await saveHandoff($, next)
  return next
}

const clearHandoff = async ($: EngineInterface, item: HubHandoff) => {
  const now = Date.now()
  const all = await loadHandoffs($)
  const saved = all.find(one => one.id === item.id)
  // 只清已经结束的;还在进行的不给清
  if (!saved || !ENDED.includes(saved.status)) return
  await saveHandoff($, { ...saved, clearedAt: now })
}

// 还没做完的交接,老板在面板上关掉(收件的部门窗口关了、或者不做了):记成撤回,马上从队列拿掉,收件那边也不再提醒
const closeHandoff = async ($: EngineInterface, id: string) => {
  const now = Date.now()
  const saved = (await loadHandoffs($)).find(one => one.id === id)
  if (saved && !ENDED.includes(saved.status)) {
    await saveHandoff($, { ...saved, status: 'withdrawn', note: saved.note ?? '老板在指挥台关掉了', updatedAt: now, clearedAt: now })
    $.ui.toast(`已关掉:${clip(saved.title, 30)}`)
  }
  await update($, closing, () => '')
}

// 每 5 秒:有新交接弹一次提醒;结束超过 1 小时的记下清掉的时间(文件留着当存档)
const checkInbox = async ($: EngineInterface) => {
  try {
    // 任务窗口也收:部门可以把东西交回给交过事的任务窗口(按会话认)
    const me = await myName($)
    const who = await sender($)
    const all = await loadHandoffs($)
    const now = Date.now()
    for (const one of all) {
      if (!one.clearedAt && ENDED.includes(one.status) && now - one.updatedAt > CLEAR_AFTER) {
        await saveHandoff($, { ...one, clearedAt: now })
      }
    }
    const seen = await read($, notified)
    const fresh = all.filter(one => one.status === 'waiting' && isMine(one, me) && !seen.includes(one.id))
    if (fresh.length === 0) return
    await update($, notified, list => [...list, ...fresh.map(one => one.id)].slice(-200))
    void openPane($)
    for (const one of fresh) {
      $.ui.toast(`${one.from} 交接给你:${one.title}。在指挥台按「接手」才开始。`, { timeoutMs: 12000 })
      void $.ui.notify(`${one.from}:${one.title}`, { title: `${who.name} 收到交接` }).catch(() => undefined)
    }
  } catch {
    // 看不到队列不影响工作
  }
}

const minutesText = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60000))
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

// 别的部门做完一轮长活:在这个窗口弹一下(系统通知只由做完的那个窗口自己发,免得几个窗口各发一次)
const checkDone = async ($: EngineInterface) => {
  try {
    const me = await myName($)
    if (!me.name) return
    const seen = await read($, doneSeen)
    const now = Date.now()
    const fresh: HubStatus[] = []
    const next: Record<string, number> = { ...seen }
    for (const one of await loadAll($)) {
      const done = one.lastDone
      if (!done || one.sessionId === me.sessionId || done.at <= (seen[one.sessionId] ?? 0)) continue
      next[one.sessionId] = done.at
      // 第一次看到这个窗口时,旧的完成记录不补弹
      if (seen[one.sessionId] === undefined && now - done.at > 60000) continue
      fresh.push(one)
    }
    if (Object.keys(next).length !== Object.keys(seen).length || fresh.length > 0) await update($, doneSeen, () => next)
    for (const one of fresh) {
      const done = one.lastDone!
      $.ui.toast(`${one.name} 做完了${done.task ? `:${clip(done.task, 30)}` : ''}(${minutesText(done.ms)})`, { timeoutMs: 10000 })
    }
  } catch {
    // 看不到就算了
  }
}

// 这个窗口交出去的交接有了结果(做完 / 退回):只弹提醒,不自己动;老板回来说「继续」它才接着做
const REPLY_FRESH = 30 * 60000
const checkReplies = async ($: EngineInterface) => {
  try {
    if (!(await loadBoard($))) return
    const me = await myName($)
    const seen = await read($, replied)
    const now = Date.now()
    const fresh = (await loadHandoffs($)).filter(
      one =>
        (one.status === 'done' || one.status === 'declined') &&
        isSentByMe(one, me) &&
        !seen.includes(one.id) &&
        now - one.updatedAt < REPLY_FRESH,
    )
    if (fresh.length === 0) return
    await update($, replied, list => [...list, ...fresh.map(one => one.id)].slice(-200))
    await update($, repliesPending, list => [...list, ...fresh.map(one => one.id)])
    const who = (await sender($)).name
    for (const one of fresh) {
      const what = one.status === 'done' ? `做完了「${one.title}」` : `退回了「${one.title}」`
      $.ui.toast(`${one.to} ${what}${one.note ? `:${clip(one.note, 40)}` : ''}。回到这个窗口说「继续」接着做。`, { timeoutMs: 12000 })
      void $.ui.notify(`${one.to} ${what}`, { title: `${who} 有结果了` }).catch(() => undefined)
    }
  } catch {
    // 看不到就等下一次
  }
}

// 老板在面板上回答了这个窗口问的事:把答案作为一条新消息送进来
const deliverAnswers = async ($: EngineInterface) => {
  try {
    if (!(await loadBoard($))) return
    const me = await sender($)
    for (const one of await loadDecisions($)) {
      const mine = one.fromSession === me.sessionId || (!me.isTask && one.from === me.name)
      if (!mine || one.status !== 'answered' || !one.answer) continue
      // 先标已送达再送,两个窗口同时看到也只送一次
      await saveDecision($, { ...one, status: 'delivered', updatedAt: Date.now() })
      await $.prompt.submit({ text: answerPrompt(one.question, one.answer, one.id) })
    }
  } catch {
    // 送不进去就等下一次
  }
}

const openPane = async ($: EngineInterface) => {
  try {
    const board = await loadBoard($)
    await $.ui.open({ id: PANE, title: `${board?.project ?? baseName(await projectRoot($))} 指挥台` })
  } catch {
    // 这个界面放不下面板就算了,输入框上方那条还在
  }
}

// 账户额度(5 小时 / 每周):整个账户共用,哪个窗口读都一样
const readUsage = async ($: EngineInterface): Promise<UsageMeter[]> => {
  try {
    return [...(await $.session.usage()).rateLimits]
  } catch {
    return []
  }
}

// 输入框上方那一行:有交接等你最要紧,其次是等你决定的事,再其次是谁在工作、做到多少
const bandSummary = (all: HubStatus[], waiting: HubHandoff[], asked: HubDecision[], now: number) => {
  if (waiting.length > 1) {
    const senders = [...new Set(waiting.map(one => one.from))]
    const who = senders.length === 1 ? `${senders[0]} 的 ` : ''
    return { tone: 'warning' as const, text: `${who}${waiting.length} 条交接等你接手` }
  }
  if (waiting.length === 1) {
    const first = waiting[0]
    return { tone: 'warning' as const, text: `${first.from} 交接给你:${clip(first.title, 24)} · 等你接手` }
  }
  if (asked.length > 0) {
    const first = asked[0]
    const more = asked.length > 1 ? ` 等 ${asked.length} 件` : ''
    return { tone: 'warning' as const, text: `${first.from} 等你决定:${clip(first.question, 26)}${more}` }
  }
  const busy = all.filter(one => one.state === 'busy')
  if (busy.length === 0) return { tone: 'idle' as const, text: `${all.filter(one => one.state === 'idle').length} 个部门空闲` }
  const parts = busy.slice(0, 3).map(one => {
    const guess = estimate(one, now)
    return guess ? `${one.name} ${Math.round(guess.pct * 100)}% · ${remainingText(guess)}` : one.name
  })
  return { tone: 'busy' as const, text: `${parts.join('  |  ')}${busy.length > 3 ? `  +${busy.length - 3}` : ''}` }
}

// 额度快用完才在那一行多一小段
const usageAlert = (usage: UsageMeter[]) =>
  usage
    .filter(one => usageTone(one.percentUsed) !== 'normal' && (one.kind === 'five_hour' || one.kind === 'seven_day'))
    .map(one => `${one.kind === 'five_hour' ? '5h' : '周'} ${Math.round(one.percentUsed)}%`)
    .join(' · ')

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'hub', description: '打开这个项目的指挥台(还没开就开启它)' })
    await $.command.register({ name: 'office', description: '在浏览器打开像素办公室(各项目一层楼,能看也能操作)' })
    await $.command.register({
      name: 'hub-merge',
      description: '把一个部门并进另一个,那些窗口变成它的员工,例如 /hub-merge 代码部门2 | 代码部门',
      argumentHint: '<要并掉的部门> | <并进哪个部门>',
    })
    await $.command.register({
      name: 'hub-name',
      description: '设定这个窗口的部门,例如 /hub-name 代码部门 | 页面、模板、JS',
      argumentHint: '<部门名称> | <一句话分工>',
    })
    // 新加载的这一份就是磁盘上的版本:先撤掉旧版留在 $.state 里的「过期」标记,再比一次
    await update($, stale, () => false)
    await checkVersion($)
    const savedTag = await $.store.get(`tag:${await $.session.id()}`)
    await update($, currentTag, () => (typeof savedTag === 'string' ? savedTag : ''))
    await update($, reassigning, () => '')
    const wasRetired = (await $.store.get(`retired:${await $.session.id()}`)) === true
    await update($, retired, () => wasRetired)
    const savedTask = await $.store.get(`task:${await $.session.id()}`)
    if (typeof savedTask === 'string' && savedTask !== '') await update($, taskLabel, () => savedTask)
    const saved = await $.store.get(`name:${await $.session.id()}`)
    if (typeof saved === 'string' && saved !== '') {
      await update($, name, () => saved)
    } else {
      // 记不得自己是哪个部门(插件换过名字、重装过):从看板上自己那张卡片读回来,不用重新选
      try {
        const card = JSON.parse(String(await $.fs.read(`${await statusDir($)}/${await $.session.id()}.json`))) as HubStatus
        if (card.name) {
          await update($, name, () => card.name)
          await $.store.set(`name:${await $.session.id()}`, card.name)
        }
      } catch {
        // 这个窗口还没加入过
      }
    }
    const board = await loadBoard($)
    if (board) await registerTools($)
    $.clock.every(5000, () => {
      void update($, tick, n => n + 1)
      void checkInbox($)
      void checkDone($)
      void checkReplies($)
      void deliverAnswers($)
      void checkShifts($)
      void writeFloor($).catch(() => undefined)
      void processActions($)
    })
    $.clock.every(30000, () => {
      void ensureServer($)
      void beat($)
      void checkVersion($)
    })
    await report($, 'idle')
    void ensureServer($)
    // 开了指挥台的项目,窗口一开就把面板放在旁边(只在能停靠成侧栏的地方);
    // 还没选部门的新窗口,面板最上面就是「选部门」
    if (board && e.surface !== 'terminal') void openPane($)

    return next(e)
  })

  // 协作规矩由插件自带:开了指挥台、选了部门的窗口,系统提示里多一段
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const department = await read($, name)
    const board = await loadBoard($)
    if (!board) return composed
    const me = await myName($)
    if (!department) {
      // 任务窗口:交出去的交接和结果每一轮都列出来,老板说「继续」时它才知道部门做了什么
      const who = await sender($)
      const sent = (await loadHandoffs($))
        // 面板上 1 小时就清掉的,这里留一天:老板隔几个小时回来说「继续」也看得到结果
        .filter(one => isSentByMe(one, me) && (!ENDED.includes(one.status) || Date.now() - one.updatedAt < 24 * 3600000))
        .map(one => ({ id: one.id, to: one.to, title: one.title, status: one.status, note: one.note }))
      const asked = (await loadDecisions($))
        .filter(one => one.status === 'open' && one.fromSession === me.sessionId)
        .map(one => ({ id: one.id, question: one.question }))
      return {
        ...composed,
        sections: [
          ...composed.sections,
          {
            id: 'team-hub',
            text: taskRulesText(board.project, who.name, dutiesOf(board), sent, asked, await acceptedFor($, me)),
            scope: 'session' as const,
          },
        ],
      }
    }
    const open = await acceptedFor($, me)
    const asked = (await loadDecisions($))
      .filter(one => one.status === 'open' && (one.fromSession === me.sessionId || one.from === me.name))
      .map(one => ({ id: one.id, question: one.question }))
    return {
      ...composed,
      sections: [
        ...composed.sections,
        {
          id: 'team-hub',
          text: rulesText(
            board.project,
            department,
            dutiesOf(board),
            open,
            asked,
            (await loadShifts($))
              .filter(one => one.status === 'claimed' && one.claimedBy === me.sessionId && Date.now() - one.updatedAt < 3 * 86400000)
              .map(one => ({ from: one.from, note: one.note ?? '' })),
            await read($, retired),
          ),
          scope: 'session' as const,
        },
      ],
    }
  })

  // 输入框上方:没开指挥台的项目什么都不出;开了但这个窗口还没选部门 → 「加入指挥台」;否则「指挥台」按钮 + 一句摘要
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    await read($, tick)
    const board = await loadBoard($)
    if (!board) return next(e)
    const self = await myName($)

    // 插件改过、这个窗口还在跑旧版:提醒重新加载,「指挥台」按钮照样留着
    if (await read($, stale)) {
      const { Box, Button, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="row" gap={1} alignItems="center">
          <Button key="hub-open" onPress={() => openPane($)}>
            指挥台
          </Button>
          <Text color="warning" bold>
            指挥台已更新,请在这个窗口执行 /reload-plugins
          </Text>
        </Box>
      )
    }

    // 没选部门 = 任务窗口:不用加入也能交接;交出去的有结果了就在这一行说
    if (!self.name) {
      const { Box, Button, Text, Select } = $.ui.resolve(e)
      const options = [
        ...Object.keys(board.departments).map(one => ({ value: one, label: one })),
        { value: NEW_DEPARTMENT, label: '新部门…' },
      ]
      const choose = async (value: string) => {
        if (value === NEW_DEPARTMENT) {
          await $.prompt.fill({ text: '/hub-name 部门名称 | 一句话分工', mode: 'replace' }).catch(() => undefined)
          return
        }
        await setName($, value)
      }
      const queue = await loadHandoffs($)
      const sent = queue.filter(one => isSentByMe(one, self))
      const pending = await read($, repliesPending)
      const back = sent.filter(one => pending.includes(one.id))
      const running = sent.filter(one => one.status === 'waiting' || one.status === 'accepted')
      // 部门交回给这个任务窗口、等老板接手的
      const incoming = queue.filter(one => one.status === 'waiting' && isMine(one, self))
      const urgent = back.length > 0 || incoming.length > 0
      const text =
        incoming.length > 0
          ? `${incoming.length === 1 ? `${incoming[0].from} 交来「${clip(incoming[0].title, 16)}」` : `${incoming.length} 条交接交给你`} · 在指挥台按「接手」`
          : back.length > 0
          ? `${back.length === 1 ? `${back[0].to} ${back[0].status === 'done' ? '做完了' : '退回了'}` : `${back.length} 条交接有结果`} · 说「继续」接着做`
          : running.length > 0
            ? `任务窗口 · 交出去 ${running.length} 条在进行`
            : '任务窗口 · 不用加入也能交接给部门'
      return (
        <Box flexDirection="row" gap={1} alignItems="center">
          <Button key="hub-open" variant={urgent ? 'primary' : 'secondary'} onPress={() => openPane($)}>
            指挥台
          </Button>
          <Text color={urgent ? 'warning' : undefined} dimColor={!urgent} wrap="truncate-end">
            {text}
          </Text>
          {Select !== undefined ? <Select key="hub-join" label="设为部门" options={options} onSelect={value => void choose(value)} /> : ''}
        </Box>
      )
    }

    if (await read($, retired)) {
      const { Box, Button, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="row" gap={1} alignItems="center">
          <Button key="hub-open" onPress={() => openPane($)}>
            指挥台
          </Button>
          <Text dimColor>已交班 · 这个窗口可以关了</Text>
        </Box>
      )
    }
    const all = await loadAll($)
    const waiting = (await loadHandoffs($)).filter(one => one.status === 'waiting' && isMine(one, self))
    const asked = (await loadDecisions($)).filter(one => one.status === 'open')
    const summary = bandSummary(all, waiting, asked, Date.now())
    const alert = usageAlert(await readUsage($))
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="row" gap={1} alignItems="center">
        <Button key="hub-open" variant={summary.tone === 'warning' ? 'primary' : 'secondary'} onPress={() => openPane($)}>
          指挥台
        </Button>
        <Text color={summary.tone === 'warning' ? 'warning' : summary.tone === 'busy' ? 'success' : undefined} dimColor={summary.tone === 'idle'} wrap="truncate-end">
          {summary.text}
        </Text>
        {alert ? <Text color="warning">· {alert}</Text> : ''}
      </Box>
    )
  })

  on('tool.call', { tool: HANDOFF_FULL }, async ($, e) => {
    const input = ((e as { input?: unknown }).input ?? e) as Record<string, unknown>
    const board = await loadBoard($)
    if (!board) return { result: '这个项目没开指挥台,交接没写进去。' }
    // 没选部门的窗口以任务窗口的身份交接
    const queue = await loadHandoffs($)
    const made = buildHandoff(await loadAll($), await sender($), input, dutiesOf(board), knownTaskWindows(queue, Date.now()), {
      handoffs: queue,
      tag: (await read($, currentTag)) || undefined,
    })
    if (made.item) await saveHandoff($, made.item)
    return { result: made.text }
  })

  on('tool.call', { tool: HANDOFF_DONE_FULL }, async ($, e) => {
    const input = ((e as { input?: unknown }).input ?? e) as Record<string, unknown>
    const id = String(input.id ?? '')
    const item = (await loadHandoffs($)).find(one => one.id === id)
    if (item === undefined) return { result: `没有编号 ${id} 的交接。` }
    if (!isMine(item, await myName($))) return { result: `${id} 不是交给这个窗口的(收件:${item.to}),没改。` }
    await setStatus($, id, 'done', input.note ? { note: String(input.note) } : {})
    // 手上没有接手中的了:任务标签收起来
    if ((await acceptedFor($, await myName($))).length === 0) {
      await update($, currentTag, () => '')
      await $.store.set(`tag:${await $.session.id()}`, '')
    }
    return { result: `已把 ${id} 标为做完。${item.from} 那个窗口会弹提醒。` }
  })

  on('tool.call', { tool: SHIFT_FULL }, async ($, e) => {
    const input = ((e as { input?: unknown }).input ?? e) as Record<string, unknown>
    const department = await read($, name)
    if (!(await loadBoard($)) || !department) return { result: '这个窗口不是部门员工,没有班可交。' }
    const note = String(input.note ?? '').trim()
    if (!note) return { result: '交班笔记没写进去:note 要写。' }
    const me = await $.session.id()
    const now = Date.now()
    const all = await loadAll($)
    const self = all.find(one => one.sessionId === me)
    const existing = (await loadShifts($)).find(one => one.fromSession === me && (one.status === 'asked' || one.status === 'writing'))
    const handoffs = (await loadHandoffs($))
      .filter(one => one.toSession === me && (one.status === 'waiting' || one.status === 'accepted'))
      .map(one => one.id)
    const tag = await read($, currentTag)
    const item: HubShift = {
      ...(existing ?? {
        id: newShiftId(),
        department,
        from: self ? employeeLabel(self, all) : department,
        fromSession: me,
        createdAt: now,
      }),
      status: 'written',
      note,
      ...(tag ? { tag } : {}),
      handoffs,
      updatedAt: now,
    }
    await saveShift($, item)
    await update($, retired, () => true)
    await $.store.set(`retired:${me}`, true)
    await update($, currentTag, () => '')
    await $.store.set(`tag:${me}`, '')
    await report($, 'idle', '已交班')
    return {
      result: `交班笔记已存(${item.id})${handoffs.length > 0 ? `,${handoffs.length} 条交接会转给接班的人` : ''}。同部门空闲的员工或新开的窗口会自动接班。你已退休:不要再开始新的事,告诉老板这个窗口可以关了。`,
    }
  })

  on('tool.call', { tool: DECISION_FULL }, async ($, e) => {
    const input = ((e as { input?: unknown }).input ?? e) as Record<string, unknown>
    const me = await sender($)
    if (!(await loadBoard($))) return { result: '这个项目没开指挥台,问题没登记。直接在聊天里问老板。' }
    const question = String(input.question ?? '').trim()
    if (!question) return { result: '问题没登记:question 要写。' }
    const options = Array.isArray(input.options) ? input.options.map(String).map(one => one.trim()).filter(Boolean).slice(0, 4) : []
    const now = Date.now()
    const item: HubDecision = {
      id: newDecisionId(),
      from: me.name,
      fromSession: me.sessionId,
      question,
      options,
      context: input.context ? String(input.context) : undefined,
      status: 'open',
      createdAt: now,
      updatedAt: now,
    }
    await saveDecision($, item)
    void $.ui.notify(question, { title: `${me.name} 等你决定` }).catch(() => undefined)
    return {
      result: `已登记到「等你决定」(${item.id})。现在停下来等老板;老板在面板上回答后,答案会作为一条新消息送进这个窗口。老板在聊天里直接回答的话,用 close_decision 把它拿掉。`,
    }
  })

  on('tool.call', { tool: DECISION_CLOSE_FULL }, async ($, e) => {
    const input = ((e as { input?: unknown }).input ?? e) as Record<string, unknown>
    const id = String(input.id ?? '')
    const me = await myName($)
    const item = (await loadDecisions($)).find(one => one.id === id)
    if (!item) return { result: `没有编号 ${id} 的问题。` }
    if (item.fromSession !== me.sessionId && (!me.name || item.from !== me.name)) return { result: `${id} 不是这个窗口问的,没改。` }
    await closeDecision($, id)
    return { result: `已把 ${id} 从「等你决定」拿掉。` }
  })

  on('command.run', { command: 'hub' }, async $ => {
    await openPane($)
    return { text: (await loadBoard($)) ? '已打开指挥台。' : '这个项目还没开指挥台,面板里按「开启」就好。' }
  })

  on('command.run', { command: 'office' }, async $ => {
    if (!(await loadBoard($))) return { text: '这个项目还没开指挥台。先用 /hub 开启。' }
    if ((await $.env.get('OS')) !== 'Windows_NT') return { text: '办公室网页目前只支持 Windows。' }
    serverStartedAt = 0
    await ensureServer($)
    await writeFloor($).catch(() => undefined)
    const url = await officeUrl($)
    await $.process.run(['rundll32', 'url.dll,FileProtocolHandler', url]).catch(() => undefined)
    return { text: `已在浏览器打开办公室。打不开的话手动打开:${url}` }
  })

  on('command.run', { command: 'hub-merge' }, async ($, e) => {
    const [from, into] = e.args.split(/[|｜]/).map(one => one.trim())
    if (!from || !into) return { text: '用法:/hub-merge 要并掉的部门 | 并进哪个部门' }
    return { text: await mergeDepartment($, from, into) }
  })

  on('command.run', { command: 'hub-name' }, async ($, e) => {
    const [rawName, ...rest] = e.args.split(/[|｜]/)
    const value = (rawName ?? '').trim()
    const duty = rest.join('|').trim()
    if (value === '' || value === '部门名称') {
      return { text: `这个窗口现在${(await read($, name)) ? `是「${await read($, name)}」` : '还没选部门'}。用 /hub-name 代码部门 | 页面、模板、JS 来设定。` }
    }
    await setName($, value, duty)
    return { text: `这个窗口已加入指挥台:「${value}」${duty ? `(${duty})` : ''}。` }
  })

  on('prompt.submit', async ($, e, next) => {
    // 这一轮老板交代的事:第一行的开头,做完时拿来写通知;一轮里接着补充的话不换掉它
    const firstLine = String(e.text ?? '').trim().split('\n')[0] ?? ''
    if ((await read($, since)) === 0 && firstLine && !firstLine.startsWith('/')) await update($, task, () => clip(firstLine, 40))
    // 任务窗口的名字:第一句交代的事;之后不改
    if (firstLine && !firstLine.startsWith('/') && !firstLine.startsWith('【') && !(await read($, name)) && !(await read($, taskLabel))) {
      const label = taskLabelFrom(firstLine)
      await update($, taskLabel, () => label)
      await $.store.set(`task:${await $.session.id()}`, label)
    }
    // 老板回到这个窗口说话了:交接结果的提醒算看过了
    await update($, repliesPending, () => [])
    await update($, since, n => (n > 0 ? n : Date.now()))
    await report($, 'busy', '收到新指令')
    await checkVersion($)

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    const input = e as unknown as Record<string, unknown>
    await update($, since, n => (n > 0 ? n : Date.now()))
    await report($, 'busy', describe(tool, input))
    const ran = await next(e)
    if (tool === 'TodoWrite' || tool === 'TaskCreate' || tool === 'TaskUpdate') {
      try {
        const doneBefore = planOf(await read($, steps))?.done ?? 0
        await trackSteps($, tool, input, String((ran as { text?: unknown }).text ?? ''))
        const doneAfter = planOf(await read($, steps))?.done ?? 0
        // 又做完了几步:记下每步用时,给以后估时用
        const department = await read($, name)
        if (doneAfter > doneBefore && department) {
          const now = Date.now()
          const from = (await read($, stepMark)) || (await read($, since)) || now
          const key = await historyKey($, 'stepms', department)
          for (let i = doneBefore; i < doneAfter; i += 1) await pushHistory($, key, (now - from) / (doneAfter - doneBefore))
          await update($, stepMark, () => now)
        }
        await report($, 'busy')
      } catch {
        // 步骤记不下来不影响工作
      }
    }

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    // 子代理的回合结束不算这个窗口空闲
    if ((e as { agentId?: string }).agentId === undefined) {
      const startedAt = await read($, since)
      const department = await read($, name)
      const now = Date.now()
      const ms = startedAt > 0 ? now - startedAt : 0
      if (startedAt > 0 && department) await pushHistory($, await historyKey($, 'turns', department), ms)
      const doneTask = await read($, task)
      await update($, since, () => 0)
      await update($, stepMark, () => 0)
      await update($, task, () => '')
      // 清单全做完了就收起;没做完留着,下一轮接着走
      await update($, steps, list => (list.every(one => one.status === 'completed') ? [] : list))
      // 做了一轮长活:记下来让其他窗口弹提示,系统通知由这个窗口自己发一次
      const longTurn = department && ms >= NOTIFY_DONE_AFTER
      await report($, 'idle', undefined, longTurn ? { at: now, ms, task: doneTask } : undefined)
      if (longTurn) {
        void $.ui
          .notify(`${doneTask ? `${doneTask} · ` : ''}用了 ${minutesText(ms)}`, { title: `${department} 做完了` })
          .catch(() => undefined)
      }
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await report($, 'offline')

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    await read($, tick)
    const board = await loadBoard($)

    // 这个项目还没开:只放一个「开启」
    if (!board) {
      const { Box, Text, Button } = $.ui.resolve(e)
      const project = baseName(await projectRoot($))
      return (
        <Box flexDirection="column" paddingX={1} paddingY={1} gap={1}>
          <Text bold>{project} 还没开指挥台</Text>
          <Text dimColor>开了以后,这个项目的每个 Claude 窗口选一个部门,就能互相看到在做什么、互相交接。只开一个窗口的项目不用开。</Text>
          <Box>
            <Button key="hub-enable" variant="primary" onPress={() => void enableBoard($)}>
              开启指挥台
            </Button>
          </Box>
        </Box>
      )
    }

    const me = await $.session.id()
    const self = await myName($)
    const all = await loadAll($)
    const handoffs = await loadHandoffs($)
    const now = Date.now()
    const waiting = handoffs.filter(one => one.status === 'waiting' && isMine(one, self))
    const shown = visibleHandoffs(handoffs, now)
    const open = handoffs.filter(one => one.status === 'waiting' || one.status === 'accepted').length
    const usage = await readUsage($)
    const asked = (await loadDecisions($)).filter(one => one.status === 'open')
    const offline = all.filter(one => one.state === 'offline')
    const pendingRemove = await read($, removing)

    const accept = async (item: HubHandoff) => {
      const saved = (await loadHandoffs($)).find(one => one.id === item.id)
      if (!saved || saved.status !== 'waiting') return
      await takeOver($, [saved])
      $.ui.toast(`已接手 ${item.title}`)
      await $.prompt.submit({ text: acceptPrompt(item) })
    }
    const decline = async (item: HubHandoff) => {
      await setStatus($, item.id, 'declined')
      $.ui.toast(`已退回 ${item.title}`)
    }
    // 全部接手:按下那一刻还在等的才算(别的窗口可能刚处理掉),合成一条指令送进来
    const acceptAll = async () => {
      const me = await myName($)
      const still = (await loadHandoffs($)).filter(one => one.status === 'waiting' && isMine(one, me))
      if (still.length === 0) return
      await takeOver($, still)
      await update($, batchOpen, () => false)
      $.ui.toast(`已接手 ${still.length} 条交接`)
      await $.prompt.submit({ text: still.length === 1 ? acceptPrompt(still[0]) : acceptAllPrompt(still) })
    }
    // 两条以上在等:默认合成一张收起的卡片;点「逐条处理」才展开成一条一张
    const batched = waiting.length > 1 && !(await read($, batchOpen))
    const senders = [...new Set(waiting.map(one => one.from))]
    const batchTitle = senders.length === 1 ? `${senders[0]} 交接给你 · ${waiting.length} 条` : `${waiting.length} 条交接等你接手`
    const byAge = [...waiting].sort((a, b) => a.createdAt - b.createdAt)
    // × 只给已经结束的(完成 / 退回):点了马上清掉
    const canClear = (item: HubHandoff) => ENDED.includes(item.status)
    const pendingClose = await read($, closing)
    // 交接写给谁:部门有几个员工时写到「员工 N」
    const toLabel = (item: HubHandoff) => {
      const who = all.find(one => one.sessionId === item.toSession && one.name === item.to)
      return who ? employeeLabel(who, all) : item.to
    }
    // 进行中的任务:按任务标签,一个任务一行(交接一路传下去都算这个任务);全做完就不列
    const shownItems = handoffs.filter(one => !one.clearedAt)
    const myTag = self.name ? await read($, currentTag) : (await sender($)).name
    const taskRows = [...new Set(shownItems.map(tagOf).filter((tag): tag is string => Boolean(tag)))]
      .map(tag => {
        const items = shownItems.filter(one => tagOf(one) === tag)
        const running = items.filter(one => !ENDED.includes(one.status))
        return { session: tag, label: tag, done: items.filter(one => one.status === 'done').length, total: items.length, running }
      })
      .filter(row => row.running.length > 0)
    const taskLine = (row: (typeof taskRows)[number]) =>
      `${row.done}/${row.total} 做完 · ${row.running.map(one => `${toLabel(one)}${one.status === 'waiting' ? '等接手' : '在做'}`).join('、')}`
    // 还在等的交接能改派给同部门其他在线员工
    const others = (item: HubHandoff) =>
      item.status !== 'waiting' || item.toTask
        ? []
        : all.filter(one => one.name === item.to && one.state !== 'offline' && one.sessionId !== item.toSession)

    // 换班:进行中的换班各一行;上下文超过 85% 的员工一行提醒带按钮
    const shifts = await loadShifts($)
    const shifting = new Set(shifts.filter(one => SHIFT_ACTIVE.includes(one.status)).map(one => one.fromSession))
    const shiftRows: { id: string; text: string; tone: 'warning' | 'error' | undefined; button: boolean }[] = [
      ...shifts
        .filter(one => SHIFT_ACTIVE.includes(one.status))
        .map(one => ({
          id: one.fromSession,
          text:
            one.status === 'written'
              ? `${one.from} 已交班 · 等同部门空闲的员工或新开的窗口接班`
              : `${one.from} 正在写交班笔记…`,
          tone: undefined,
          button: false,
        })),
      ...shifts
        .filter(one => one.status === 'claimed' && now - one.updatedAt < 10 * 60000)
        .map(one => ({ id: `c-${one.id}`, text: `${one.claimedName ?? '新员工'} 接了 ${one.from} 的班`, tone: undefined, button: false })),
      ...all
        .filter(one => one.state !== 'offline' && (one.contextPct ?? 0) >= 85 && !shifting.has(one.sessionId))
        .map(one => ({ id: one.sessionId, text: `${employeeLabel(one, all)} 上下文 ${one.contextPct}%,该换班了`, tone: 'error' as const, button: true })),
    ]
    const shiftable = all.filter(one => one.state !== 'offline' && !shifting.has(one.sessionId))

    if (e.surface === 'desktop') {
      const { Box, Svg, Text, Button, Select, Input } = $.ui.resolve(e)
      const busy = all.filter(one => one.state === 'busy').map(one => one.name)
      const top = boardSvg(all, me, ago, elapsed, { project: board.project, usage, duties: dutiesOf(board) })
      const options = [
        ...Object.keys(board.departments).map(one => ({ value: one, label: one })),
        { value: NEW_DEPARTMENT, label: '新部门…' },
      ]
      const { Link } = $.ui.resolve(e)
      const office = (await $.env.get('OS')) === 'Windows_NT' ? await officeUrl($) : ''
      return (
        <Box flexDirection="column" paddingX={1} paddingY={1}>
          {office && Link !== undefined ? (
            <Box key="office" flexDirection="row" paddingX={1} marginBottom={1}>
              <Link href={office} label="打开像素办公室 ↗" />
            </Box>
          ) : (
            ''
          )}
          {!self.name && (
            // 窄面板里文字和下拉放同一行会叠在一起:字一行、下拉另起一行
            <Box key="join" flexDirection="column" gap={1} alignItems="flex-start" paddingX={1} marginBottom={1}>
              <Text dimColor size="caption">任务窗口 · 不用加入也能交接;要长期当部门再选:</Text>
              <Select
                key="pane-join"
                label="设为部门"
                options={options}
                onSelect={value =>
                  void (value === NEW_DEPARTMENT
                    ? $.prompt.fill({ text: '/hub-name 部门名称 | 一句话分工', mode: 'replace' }).catch(() => undefined)
                    : setName($, value))
                }
              />
            </Box>
          )}
          {/* 等你决定:点一个选项、或者写一句回答;已经在聊天里答过就点「已回答」 */}
          {asked.map(item => (
            <Box key={`d-${item.id}`} flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1} marginBottom={1}>
              <Text bold color="warning">
                {item.from} 等你决定 · {ago(item.createdAt)}
              </Text>
              <Text bold>{item.question}</Text>
              {item.context ? <Text dimColor>{clip(item.context.replace(/\s+/g, ' '), 140)}</Text> : ''}
              {item.options.length > 0 && (
                <Box flexDirection="row" flexWrap="wrap" gap={1} marginTop={1}>
                  {item.options.map((option, index) => (
                    <Button key={`d-${item.id}-${index}`} variant={index === 0 ? 'primary' : 'secondary'} onPress={() => answerDecision($, item.id, option)}>
                      {option}
                    </Button>
                  ))}
                </Box>
              )}
              <Box flexDirection="row" gap={1} marginTop={1} alignItems="center">
                {Input !== undefined ? (
                  <Input
                    key={`d-${item.id}-text`}
                    placeholder={item.options.length > 0 ? '或者写你的回答…' : '写你的回答…'}
                    submitLabel="回答"
                    onSubmit={value => void answerDecision($, item.id, value)}
                  />
                ) : (
                  ''
                )}
                <Button key={`d-${item.id}-closed`} plain dimColor label="已在聊天里回答" onPress={() => closeDecision($, item.id)} />
              </Box>
            </Box>
          ))}
          {batched && (
            <Box key="w-batch" flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1} marginBottom={1}>
              <Text bold color="warning">
                {batchTitle}
              </Text>
              {byAge.map((item, index) => (
                <Text key={`w-batch-${item.id}`}>
                  {index + 1}. {item.title}
                  {senders.length > 1 ? <Text dimColor> · {item.from}</Text> : ''}
                </Text>
              ))}
              <Box flexDirection="row" gap={1} marginTop={1}>
                <Button key="ok-all" variant="primary" onPress={() => acceptAll()}>
                  全部接手，一起做
                </Button>
                <Button key="batch-open" onPress={() => update($, batchOpen, () => true)}>
                  逐条处理
                </Button>
              </Box>
            </Box>
          )}
          {!batched && waiting.length > 1 && (
            <Box key="w-batch-close" flexDirection="row" gap={1} marginBottom={1}>
              <Button key="ok-all" variant="primary" onPress={() => acceptAll()}>
                全部接手，一起做
              </Button>
              <Button key="batch-close" plain dimColor label="收起" onPress={() => update($, batchOpen, () => false)} />
            </Box>
          )}
          {!batched && waiting.map(item => (
            <Box key={`w-${item.id}`} flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1} marginBottom={1}>
              <Text bold color="warning">
                {item.from} 交接给你
              </Text>
              <Text bold>{item.title}</Text>
              <Text dimColor>{clip(item.body.replace(/\s+/g, ' '), 120)}</Text>
              <Box flexDirection="row" gap={1} marginTop={1}>
                <Button key={`ok-${item.id}`} variant="primary" onPress={() => accept(item)}>
                  接手，开始做
                </Button>
                <Button key={`no-${item.id}`} onPress={() => decline(item)}>
                  退回
                </Button>
              </Box>
            </Box>
          ))}
          <Svg
            source={top.source}
            alt={`${board.project} 指挥台:${all.length} 个部门,工作中:${busy.join('、') || '无'}`}
          />
          {/* 换班:上下文快满的员工一行提醒 + 按钮;别的员工从下拉里选 */}
          {shiftRows.map(row => (
            <Box key={`sh-${row.id}`} flexDirection="row" gap={1} alignItems="center" paddingX={1} marginBottom={1}>
              <Text color={row.tone} size="caption">
                {row.text}
              </Text>
              {row.button ? (
                <Button key={`shift-${row.id}`} label="换班" variant="primary" onPress={() => startShift($, row.id)}>
                  <Text size="caption">换班</Text>
                </Button>
              ) : (
                ''
              )}
            </Box>
          ))}
          {shiftable.length > 0 && Select !== undefined && (
            <Box key="shift-pick" flexDirection="row" paddingX={1} marginBottom={1}>
              <Select
                key="shift"
                label="换班…"
                options={shiftable.map(one => ({ value: one.sessionId, label: `${employeeLabel(one, all)}${one.contextPct !== undefined ? ` · 上下文 ${one.contextPct}%` : ''}` }))}
                onSelect={value => void startShift($, value)}
              />
            </Box>
          )}
          {offline.length > 0 && <Svg source={sectionSvg('离线', offline.length)} alt={`离线 ${offline.length} 个部门`} />}
          {offline.map(one => (
            <Box key={`off-${one.sessionId}`} flexDirection="column" marginBottom={1}>
              <Box flexDirection="row" alignItems="center" gap={1}>
                <Box flexGrow={1} flexShrink={1} minWidth={0}>
                  <Svg source={offlineCardSvg(one, ago(one.at), W - 36, dutiesOf(board)[one.name])} alt={`${one.name} 离线`} />
                </Box>
                <Button key={`off-x-${one.sessionId}`} plain label="×" onPress={() => update($, removing, () => one.sessionId)} />
              </Box>
              {pendingRemove === one.sessionId && (
                <Box flexDirection="row" gap={1} alignItems="center" paddingX={1}>
                  {/* 桌面版按钮没有尺寸设定:只有主按钮带框,字都用最小一档;其余去掉框 */}
                  <Button key={`off-hide-${one.sessionId}`} label="只收起卡片" variant="primary" onPress={() => hideCard($, one.sessionId)}>
                    <Text size="caption">只收起卡片</Text>
                  </Button>
                  <Button key={`off-drop-${one.sessionId}`} label="连部门一起删" plain dimColor onPress={() => removeDepartment($, one.sessionId, one.name)}>
                    <Text size="caption">连部门一起删</Text>
                  </Button>
                  <Button key={`off-cancel-${one.sessionId}`} label="取消" plain dimColor onPress={() => update($, removing, () => '')}>
                    <Text size="caption">取消</Text>
                  </Button>
                </Box>
              )}
            </Box>
          ))}
          {taskRows.length > 0 && <Svg source={sectionSvg('进行中的任务', taskRows.length)} alt={`进行中的任务 ${taskRows.length} 个`} />}
          {taskRows.map(row => (
            <Box key={`t-${row.session}`} flexDirection="column" paddingX={1} marginBottom={1}>
              <Text bold>
                {row.label}
                {row.label === myTag ? <Text dimColor>(本窗口)</Text> : ''}
              </Text>
              <Text dimColor>{taskLine(row)}</Text>
            </Box>
          ))}
          <Svg source={sectionSvg('交接队列', open)} alt={`交接队列 ${open} 条未了结`} />
          {shown.length === 0 && <Svg source={emptyQueueSvg()} alt="还没有交接" />}
          {shown.map(item => (
            <Box key={`q-${item.id}`} flexDirection="column" marginBottom={1}>
              <Box flexDirection="row" alignItems="center" gap={1}>
                {/* 卡片放进可收缩的盒子:面板窄时卡片缩小,× 留在面板里看得到 */}
                <Box flexGrow={1} flexShrink={1} minWidth={0}>
                  <Svg
                    source={handoffRowSvg(item, isMine(item, self), ago(item.updatedAt), W - 36, toLabel(item))}
                    alt={`${item.from} 交接给 ${toLabel(item)}:${item.title}`}
                  />
                </Box>
                <Button
                  key={`x-${item.id}`}
                  plain
                  label="×"
                  onPress={() => (canClear(item) ? clearHandoff($, item) : update($, closing, () => item.id))}
                />
              </Box>
              {others(item).length > 0 && Select !== undefined && (
                <Box flexDirection="row" paddingX={1}>
                  <Select
                    key={`re-${item.id}`}
                    label="改派给"
                    options={others(item).map(one => ({ value: one.sessionId, label: employeeLabel(one, all) }))}
                    onSelect={value => void reassign($, item.id, value)}
                  />
                </Box>
              )}
              {pendingClose === item.id && (
                <Box flexDirection="row" gap={1} alignItems="center" paddingX={1}>
                  <Button key={`close-ok-${item.id}`} label="关掉，不做了" variant="primary" onPress={() => closeHandoff($, item.id)}>
                    <Text size="caption">关掉，不做了</Text>
                  </Button>
                  <Button key={`close-cancel-${item.id}`} label="取消" plain dimColor onPress={() => update($, closing, () => '')}>
                    <Text size="caption">取消</Text>
                  </Button>
                </Box>
              )}
            </Box>
          ))}
        </Box>
      )
    }

    const { Box, Text, Button } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {!self.name && <Text dimColor>这是任务窗口,不用加入也能交接;要长期当一个部门:/hub-name 部门名称 | 一句话分工</Text>}
        {asked.map(item => (
          <Box key={`d-${item.id}`} flexDirection="column" marginBottom={1}>
            <Text bold color="warning">
              {item.from} 等你决定:{item.question}
            </Text>
            <Box flexDirection="row" gap={1}>
              {item.options.map((option, index) => (
                <Button key={`d-${item.id}-${index}`} onPress={() => answerDecision($, item.id, option)}>
                  {option}
                </Button>
              ))}
              <Button key={`d-${item.id}-closed`} plain label="已在聊天里回答" onPress={() => closeDecision($, item.id)} />
            </Box>
          </Box>
        ))}
        {waiting.length > 1 && (
          <Box key="w-batch" flexDirection="row" gap={1} marginBottom={1}>
            <Text bold color="warning">
              {batchTitle}
            </Text>
            <Button key="ok-all" variant="primary" onPress={() => acceptAll()}>
              全部接手
            </Button>
          </Box>
        )}
        {waiting.map(item => (
          <Box key={`w-${item.id}`} flexDirection="column" marginBottom={1}>
            <Text bold color="warning">
              {item.from} 交接给你：{item.title}
            </Text>
            <Box flexDirection="row" gap={1}>
              <Button key={`ok-${item.id}`} variant="primary" onPress={() => accept(item)}>
                接手
              </Button>
              <Button key={`no-${item.id}`} onPress={() => decline(item)}>
                退回
              </Button>
            </Box>
          </Box>
        ))}
        <Text bold>{board.project} 指挥台</Text>
        {all.length === 0 && <Text dimColor>还没有部门加入。</Text>}
        {all.map(one => (
          <Box key={`d-${one.sessionId}`} flexDirection="column" marginTop={1}>
            <Text dimColor={one.state === 'offline'}>
              <Text color={one.state === 'busy' ? 'success' : undefined} bold>
                {one.state === 'busy' ? '● 工作中' : one.state === 'idle' ? '○ 空闲' : '— 离线'}
              </Text>
              {'  '}
              <Text bold>{employeeLabel(one, all.filter(other => other.state !== 'offline'))}</Text>
              {one.sessionId === me ? <Text dimColor>（本窗口）</Text> : ''}
              {one.taskTag && one.state !== 'offline' ? <Text color="success"> 在做「{one.taskTag}」</Text> : ''}
            </Text>
            <Text dimColor>
              {'   '}
              {one.last || '—'} · {ago(one.at)}
              {one.plan ? ` · ${one.plan.done}/${one.plan.total} 步` : ''}
              {one.state === 'busy' && one.since ? ` · ${elapsed(one.since)}` : ''}
            </Text>
          </Box>
        ))}
        {taskRows.length > 0 && <Text bold>进行中的任务</Text>}
        {taskRows.map(row => (
          <Text key={`t-${row.session}`}>
            {row.label} · <Text dimColor>{taskLine(row)}</Text>
          </Text>
        ))}
        <Text bold>交接队列</Text>
        {shown.length === 0 && <Text dimColor>还没有交接。</Text>}
        {shown.map(item => (
          <Box key={`q-${item.id}`} flexDirection="row" gap={1}>
            <Text>
              {item.from} → {toLabel(item)}:{item.title}
            </Text>
            <Button
              key={`x-${item.id}`}
              plain
              label={canClear(item) ? '×' : '关掉'}
              onPress={() => (canClear(item) ? clearHandoff($, item) : closeHandoff($, item.id))}
            />
          </Box>
        ))}
      </Box>
    )
  })
}
