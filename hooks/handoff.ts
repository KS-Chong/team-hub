// 部门之间的交接:一个文件一条,收件的窗口弹提醒,老板按「接手」才开始做
import type { HubHandoff, HubStatus } from '../types'

export const HANDOFF_TOOL = 'handoff'
export const HANDOFF_DONE_TOOL = 'handoff_done'

export const HANDOFF_SPEC = {
  name: HANDOFF_TOOL,
  isDeferred: false,
  description: [
    '把一件事交接给这个项目的另一个部门窗口(例如数据部门做完数据层,把函数和规矩交给代码部门)。',
    '写进交接队列后,对方窗口会弹提醒;老板在那边按「接手」,对方才会开始做。不要在聊天里贴交接内容让老板转述。',
    '只在老板要你交接、或你做完的东西明确需要另一个部门接着做时用。收到交接的窗口不要马上再转交给第三个部门。',
    'body 要能独立看懂:做了什么、对方要用的函数 / 文件 / 字段、必须遵守的规矩、没做完或没核验的部分。',
  ].join(''),
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: '收件部门的名称,照指挥台上的写(例如「前端部门」),写一部分也能认;部门有好几个员工时只写部门名,指挥台会挑人;也可以写给交过事给你们的任务窗口(例如「任务 · 优化官网页面」)' },
      title: { type: 'string', description: '一句话标题,例如「订单报表的数据层已接上」' },
      body: { type: 'string', description: '交接正文,Markdown' },
      task: { type: 'string', description: '可选:这件事属于哪个任务。不写就照你手上那件(接手交接时的任务名;任务窗口就是你自己)' },
    },
    required: ['to', 'title', 'body'],
  },
} as const

export const HANDOFF_DONE_SPEC = {
  name: HANDOFF_DONE_TOOL,
  isDeferred: false,
  description: '把别的部门交给你、你已接手的一条交接标记为做完(编号在接手时的指令里)。只在真的做完、并已向老板汇报时用。',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '交接编号,例如 H-20261015-0930-ab12' },
      note: { type: 'string', description: '一句话:做了什么,有没有没核验的部分' },
    },
    required: ['id'],
  },
} as const

export const SHIFT_TOOL = 'shift_note'

export const SHIFT_SPEC = {
  name: SHIFT_TOOL,
  isDeferred: false,
  description: [
    '换班:老板让你交班时(上下文快满了,由同部门另一个员工接手),用这个写交班笔记。',
    '写完你就退休:不再接新交接,手上没做完的交接会转给接班的人。笔记要能独立看懂,接班的人只看得到这份笔记。',
  ].join(''),
  inputSchema: {
    type: 'object',
    properties: {
      note: {
        type: 'string',
        description:
          '交班笔记,Markdown:1 正在做什么、做到哪;2 手上的交接(编号)各自进度;3 没提交 / 没核验的改动;4 踩过的坑、要守的规矩;5 相关文件和函数',
      },
    },
    required: ['note'],
  },
} as const

export const shiftPrompt = () =>
  [
    '【换班】老板让你交班:你的上下文快满了,接下来由同部门的另一个员工接手。',
    '现在不要再开始新的事。马上调用 shift_note 写一份交班笔记(接班的人只看得到这份笔记):',
    '1 正在做什么、做到哪;2 手上的交接(编号)各自进度;3 没提交 / 没核验的改动;4 踩过的坑、要守的规矩;5 相关文件和函数。',
    '写完就停,跟老板说一句「已交班,这个窗口可以关了」。',
  ].join('\n')

const pad = (n: number) => String(n).padStart(2, '0')
const newId = () => {
  const d = new Date()
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  return `H-${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

// 收件部门按名字认:先认完全一样的,再认包含的;认到多个就不猜
export const findDepartment = (all: HubStatus[], me: string, to: string) => {
  const others = all.filter(one => one.sessionId !== me)
  const wanted = to.trim().toLowerCase()
  const exact = others.filter(one => one.name.toLowerCase() === wanted)
  if (exact.length > 0) return { match: exact[0], candidates: exact }
  const partial = others.filter(one => one.name.toLowerCase().includes(wanted) || wanted.includes(one.name.toLowerCase()))
  return { match: partial.length === 1 ? partial[0] : undefined, candidates: partial }
}

// 任务窗口没有状态文件:从队列里认 —— 交接过东西的任务窗口(一个会话一个,名字取最新那条)
export type TaskWindow = { sessionId: string; name: string }
export const knownTaskWindows = (handoffs: HubHandoff[], now: number, days = 14): TaskWindow[] => {
  const latest = new Map<string, HubHandoff>()
  for (const one of handoffs) {
    if (!one.fromTask || now - one.updatedAt > days * 86400000) continue
    const seen = latest.get(one.fromSession)
    if (!seen || seen.createdAt < one.createdAt) latest.set(one.fromSession, one)
  }
  return [...latest.values()].map(one => ({ sessionId: one.fromSession, name: one.from }))
}

// ---------- 一个部门好几个员工:交接写部门名,指挥台挑一个员工 ----------

const OPEN: HubHandoff['status'][] = ['waiting', 'accepted']

// 这一条属于哪个任务:新交接带 taskTag;旧的从任务窗口交出来的,任务就是那个任务窗口
export const tagOf = (item: HubHandoff) => item.taskTag ?? (item.fromTask ? item.from : undefined)

// 员工的名字:部门里只有一个人时就是部门名;两个以上加「员工 N」
export const employeeLabel = (one: { name: string; seat?: number }, all: { name: string }[]) =>
  all.filter(other => other.name === one.name).length > 1 ? `${one.name} · 员工${one.seat ?? 1}` : one.name

// 挑员工:同一个任务之前派给谁就还给谁(他有上下文);否则空闲的、手上最少的;全离线就给最近在线的那个
export const pickEmployee = (employees: HubStatus[], handoffs: HubHandoff[], tag: string | undefined, now: number) => {
  const live = employees.filter(one => one.state !== 'offline')
  const load = (one: HubStatus) =>
    handoffs.filter(item => item.toSession === one.sessionId && OPEN.includes(item.status)).length
  if (tag) {
    const before = handoffs
      .filter(item => tagOf(item) === tag && item.status !== 'declined' && item.status !== 'withdrawn' && now - item.updatedAt < 14 * 86400000)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(item => live.find(one => one.sessionId === item.toSession))
      .find(Boolean)
    if (before) return { pick: before, why: 'same-task' as const }
  }
  if (live.length > 0) {
    const ranked = [...live].sort(
      (a, b) => (a.state === 'idle' ? 0 : 1) - (b.state === 'idle' ? 0 : 1) || load(a) - load(b) || (a.seat ?? 1) - (b.seat ?? 1),
    )
    const first = ranked[0] as HubStatus
    return { pick: first, why: first.state === 'idle' ? ('idle' as const) : ('least-busy' as const) }
  }
  const latest = [...employees].sort((a, b) => (b.seen ?? b.at) - (a.seen ?? a.at))[0] as HubStatus
  return { pick: latest, why: 'offline' as const }
}

const WHY_TEXT = {
  'same-task': '这个任务之前就是他做的',
  idle: '他现在空闲',
  'least-busy': '大家都在忙,他手上最少',
  offline: '这个部门现在没有窗口开着,他最近在线;他开窗口时会收到',
} as const

// 只拼出一条交接,写文件由调用方做
export const buildHandoff = (
  departments: HubStatus[],
  me: { sessionId: string; name: string; isTask?: boolean },
  input: { to?: unknown; title?: unknown; body?: unknown; task?: unknown },
  duties: Record<string, string> = {},
  tasks: TaskWindow[] = [],
  context: { handoffs?: HubHandoff[]; tag?: string; now?: number } = {},
): { text: string; item?: HubHandoff } => {
  const to = String(input.to ?? '')
  const title = String(input.title ?? '').trim()
  const body = String(input.body ?? '').trim()
  if (title === '' || body === '') return { text: '交接没写进去:title 和 body 都要写。' }
  const now = context.now ?? Date.now()
  const handoffs = context.handoffs ?? []
  // 先认部门名(同一个部门几个员工只算一个名字),自己的部门不算;对不上再认任务窗口
  const names = [...new Set([...Object.keys(duties), ...departments.map(one => one.name)])].filter(one => one !== me.name)
  const asNames = names.map(one => ({ sessionId: `dept:${one}`, name: one, state: 'idle', last: '', at: 0 }) as HubStatus)
  const taskStatus = tasks
    .filter(one => one.sessionId !== me.sessionId && !names.includes(one.name))
    .map(one => ({ sessionId: one.sessionId, name: one.name, state: 'idle', last: '', at: 0 }) as HubStatus)
  const deptHit = findDepartment(asNames, me.sessionId, to)
  const { match, candidates } = deptHit.match ? deptHit : findDepartment([...asNames, ...taskStatus], me.sessionId, to)
  const known = names.map(one => (duties[one] ? `「${one}」(${duties[one]})` : `「${one}」`))
  if (match === undefined) {
    const why = candidates.length > 1 ? `「${to}」同时对上 ${candidates.map(one => `「${one.name}」`).join('、')},不猜` : `没有叫「${to}」的部门`
    return { text: `交接没写进去:${why}。指挥台上现在有:${known.join('、') || '(还没有别的部门报到)'}。` }
  }
  const tag = String(input.task ?? '').trim() || (me.isTask ? me.name : context.tag) || undefined
  const base = {
    id: newId(),
    from: me.name,
    fromSession: me.sessionId,
    title,
    body,
    status: 'waiting' as const,
    createdAt: now,
    updatedAt: now,
    ...(tag ? { taskTag: tag } : {}),
    ...(me.isTask ? { fromTask: true } : {}),
  }
  if (!match.sessionId.startsWith('dept:')) {
    const item: HubHandoff = { ...base, to: match.name, toSession: match.sessionId, toTask: true }
    return {
      item,
      text: `已写入交接 ${item.id},收件:任务窗口「${item.to}」。老板在那边按「接手」后才会开始做;现在还没有人开始做。`,
    }
  }
  const employees = departments.filter(one => one.name === match.name)
  if (employees.length === 0) {
    // 部门登记过、但还没有窗口报到:按部门名放着,第一个开窗口的员工收
    const item: HubHandoff = { ...base, to: match.name, toSession: '' }
    return { item, text: `已写入交接 ${item.id},收件:${item.to}。这个部门现在没有窗口,有员工开窗口时会收到;老板按「接手」后才会开始做。` }
  }
  const { pick, why } = pickEmployee(employees, handoffs, tag, now)
  const item: HubHandoff = { ...base, to: match.name, toSession: pick.sessionId, assigned: true }
  const who = employees.length > 1 ? `${employeeLabel(pick, departments)}(${WHY_TEXT[why]})` : item.to
  return {
    item,
    text: `已写入交接 ${item.id},收件:${who}${tag ? `,任务「${tag}」` : ''}。对方窗口会弹提醒,老板在那边按「接手」后才会开始做;现在还没有人开始做。对方做完时,这个窗口会弹提醒。`,
  }
}

export const acceptPrompt = (item: HubHandoff) =>
  [
    `【接手交接 ${item.id}】来自 ${item.from}:${item.title}`,
    '',
    item.body,
    '',
    `老板已确认接手。先用三五句说你打算怎么做,然后开始。做完向老板汇报后,调用 handoff_done 把 ${item.id} 标为完成;没核验的部分照实写。`,
  ].join('\n')

// 好几条交接一起接手:按交来的先后放进同一条指令,内容原样不改写,完成时每条各自标记
export const acceptAllPrompt = (items: HubHandoff[]) => {
  const ordered = [...items].sort((a, b) => a.createdAt - b.createdAt)
  const ids = ordered.map(one => one.id).join('、')
  return [
    `【一起接手 ${ordered.length} 条交接】${ids}`,
    '',
    ...ordered.flatMap((one, index) => [`## ${index + 1}. ${one.id} · 来自 ${one.from}:${one.title}`, '', one.body, '']),
    `老板已确认全部接手,要你一起看、一起做。先用三五句说你打算怎么做(哪几条有关联、先做哪条),然后开始。`,
    `做完向老板汇报后,每一条都要调用 handoff_done 标为完成(${ids});没做完的那条不要标,照实说做到哪。`,
  ].join('\n')
}

// 开了指挥台的窗口,每次都会在系统提示里看到这一段:协作规矩由插件自带,项目的 CLAUDE.md 不用再写
// 这个部门已接手、还没标完成的交接:每一轮都提醒,做完了才记得 handoff_done
export type OpenHandoff = { id: string; from: string; title: string; acceptedAgo: string; task?: string }

const openList = (open: OpenHandoff[]) =>
  open.length === 0
    ? ''
    : [
        '你手上还没完成的交接(老板已按「接手」):',
        ...open.map(one => `- ${one.id}:${one.from} 交来的「${one.title}」${one.task ? `(任务「${one.task}」)` : ''},${one.acceptedAgo}接手`),
        '做完、向老板汇报之后,调用 handoff_done 把它标为完成(没核验的部分写进 note);还没做完就照实告诉老板做到哪,不要标。',
      ].join('\n')

export const rulesText = (
  project: string,
  me: string,
  duties: Record<string, string>,
  open: OpenHandoff[] = [],
  asked: { id: string; question: string }[] = [],
  shifts: { from: string; note: string }[] = [],
  retired = false,
) => {
  if (retired) {
    return [
      `# ${project} 指挥台`,
      `你是「${me}」的一名员工,已经交班(写过交班笔记)。不要再开始新的事,也不要再接交接;老板问起就说这个窗口可以关了。`,
    ].join('\n')
  }
  const list = Object.entries(duties)
    .map(([name, duty]) => `- ${name}${name === me ? '(就是你)' : ''}:${duty || '(没写分工)'}`)
    .join('\n')
  return [
    `# ${project} 指挥台:多窗口协作`,
    `这个项目同时开了几个 Claude 窗口,一个部门可以有几个窗口(员工)。你是「${me}」。各管各的,不越界改别人的部分。`,
    list ? `部门与分工:\n${list}` : '',
    '- 要另一个部门接着做时,用 handoff 工具写进交接队列(收件只写部门名,指挥台会派给那个部门合适的员工;同一个任务会派回做过的人);不要在聊天里写「下面这段可以转给 X」让老板转述。正文要能独立看懂:做了什么、对方要用的函数 / 文件 / 字段、必须遵守的规矩、没做完或没核验的部分。',
    '- 收到交接:老板在指挥台按「接手」后才开始,先用三五句说打算怎么做;做完向老板汇报后调用 handoff_done。收到的交接不要马上再转给第三个部门。',
    '- 三步以上的任务先用 TodoWrite 列步骤清单,做一步勾一步 —— 指挥台的进度条和剩余时间靠它估。',
    '- 「做完」分层说:本地改好 / 测试通过 / 已提交 / 已推送 / 已部署是不同的事,分开讲;没做的照实说没做,不说「应该已经」。',
    '- 需要老板拍板才做得下去时(几个方案选一个、要不要做、怎么取舍),用 ask_decision 登记到「等你决定」,然后停下来等;老板在聊天里直接回答了,就用 close_decision 把它拿掉。',
    '- 老板让你换班(上下文快满了)时,用 shift_note 写交班笔记,写完就停。',
    ...shifts.map(one =>
      [
        `## 你接了「${one.from}」的班,这是他的交班笔记:`,
        one.note,
        '老板说「继续」时照这份笔记接着做;转给你的交接在下面「你手上还没完成的交接」里。',
      ].join('\n'),
    ),
    openList(open),
    asked.length === 0
      ? ''
      : ['你登记了、老板还没回答的问题:', ...asked.map(one => `- ${one.id}:${one.question}`)].join('\n'),
  ]
    .filter(Boolean)
    .join('\n')
}

// ---------- 任务窗口:一件事开一个对话,不用成立部门也能交接 ----------

// 任务窗口的名字:老板交代的第一句,截短
export const taskLabelFrom = (text: string) => {
  // 按宽度截:中文算 2、其余算 1,最多约 14 个中文字宽
  const line = text.trim().split('\n')[0]?.trim() ?? ''
  const width = (ch: string) => (/[⺀-￯]/.test(ch) ? 2 : 1)
  let out = ''
  let used = 0
  for (const ch of line) {
    if (used + width(ch) > 28) return `任务 · ${out}…`
    out += ch
    used += width(ch)
  }
  return `任务 · ${out}`
}

export type SentHandoff = { id: string; to: string; title: string; status: HubHandoff['status']; note?: string }

const SENT_LABEL: Record<HubHandoff['status'], string> = {
  waiting: '等老板在对方窗口按「接手」',
  accepted: '对方在做',
  done: '做完了',
  declined: '被退回',
  withdrawn: '已撤回',
}

export const taskRulesText = (
  project: string,
  label: string,
  duties: Record<string, string>,
  sent: SentHandoff[] = [],
  asked: { id: string; question: string }[] = [],
  open: OpenHandoff[] = [],
) => {
  const list = Object.entries(duties)
    .map(([name, duty]) => `- ${name}:${duty || '(没写分工)'}`)
    .join('\n')
  return [
    `# ${project} 指挥台:你是任务窗口`,
    `这个项目同时开了几个 Claude 窗口:几个长期的部门窗口,加上老板一件事开一个对话的任务窗口。你是任务窗口「${label}」,不是部门;只有你交过事的部门会把相关的东西交回给你。`,
    list ? `部门与分工:\n${list}` : '',
    '- 小改动你可以自己顺手做。要部门接着做的(老板说明了,或者你判断该交给某个部门时先向老板建议),用 handoff 工具写进交接队列,不要在聊天里写「下面这段可以转给 X」让老板转述。正文要能独立看懂:做了什么、对方要用的函数 / 文件 / 字段、必须遵守的规矩、没做完或没核验的部分。',
    '- 交出去以后不用等着;部门做完时这个窗口会弹提醒,老板回来说「继续」时,你根据下面列的结果汇总或安排下一步。你交出去的那些不用调用 handoff_done(那是收件部门用的)。',
    '- 部门交回给你的交接:老板在指挥台按「接手」后才开始,先用三五句说打算怎么做;做完向老板汇报后调用 handoff_done 标为完成。',
    '- 三步以上的任务先用 TodoWrite 列步骤清单,做一步勾一步。',
    '- 「做完」分层说:本地改好 / 测试通过 / 已提交 / 已推送 / 已部署是不同的事,分开讲;没做的照实说没做,不说「应该已经」。',
    '- 需要老板拍板才做得下去时,用 ask_decision 登记到「等你决定」,然后停下来等;老板在聊天里直接回答了,就用 close_decision 把它拿掉。',
    sent.length === 0
      ? ''
      : [
          '你交出去的交接:',
          ...sent.map(one => `- ${one.id} → ${one.to}「${one.title}」:${SENT_LABEL[one.status]}${one.note ? `。对方说:${one.note}` : ''}`),
        ].join('\n'),
    openList(open),
    asked.length === 0
      ? ''
      : ['你登记了、老板还没回答的问题:', ...asked.map(one => `- ${one.id}:${one.question}`)].join('\n'),
  ]
    .filter(Boolean)
    .join('\n')
}

// ---------- 等老板决定的事 ----------

export const DECISION_TOOL = 'ask_decision'
export const DECISION_CLOSE_TOOL = 'close_decision'

export const DECISION_SPEC = {
  name: DECISION_TOOL,
  isDeferred: false,
  description: [
    '把一个需要老板拍板的问题登记到指挥台的「等你决定」(例如几个方案选一个、要不要做、怎么取舍)。',
    '老板可能不在这个窗口,登记了才不会被埋在聊天里。登记后就停下来等,不要自己替老板选;老板在面板上回答后,答案会作为一条新消息送回这个窗口。',
    '只登记真的要老板决定、而且你没有答案就做不下去的事;一般的确认、进度汇报不要登记。',
  ].join(''),
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: '一句话问题,老板不看上下文也能懂,例如「左栏分组标题用 A / B / C 哪一版?」' },
      options: { type: 'array', items: { type: 'string' }, description: '可选的答案(2–4 个,每个尽量短,例如「B:深蓝墨加粗」);没有固定选项就不填' },
      context: { type: 'string', description: '可选:一两句背景、你的推荐和理由' },
    },
    required: ['question'],
  },
} as const

export const DECISION_CLOSE_SPEC = {
  name: DECISION_CLOSE_TOOL,
  isDeferred: false,
  description: '老板已经在聊天里直接回答了你登记的问题、或者这个问题不用再问了,用这个把它从「等你决定」里拿掉。',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: '问题编号,例如 D-20261016-1030-ab12' } },
    required: ['id'],
  },
} as const

export const newShiftId = () => {
  const d = new Date()
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  return `S-${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

export const newDecisionId = () => {
  const d = new Date()
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  return `D-${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

export const answerPrompt = (question: string, answer: string, id: string) =>
  [`【老板的决定 ${id}】你问:「${question}」`, `老板选:${answer}`, '', '照这个决定继续做;做之前先用一两句说你接下来要做什么。'].join('\n')
