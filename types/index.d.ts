// 一个窗口的步骤清单:AI 用 TodoWrite / TaskCreate 列出来的,mod 照抄,不估算
export type HubStep = { id: string; title: string; status: 'pending' | 'in_progress' | 'completed' }

export type HubPlan = { done: number; total: number; current: string }

export type HubStatus = {
  sessionId: string
  name: string
  state: 'busy' | 'idle' | 'offline'
  last: string
  at: number
  // 心跳:窗口还开着就每 30 秒更新一次;超过 3 分钟没更新就当离线
  seen?: number
  // 这一轮从什么时候开始工作(只在工作中时有)
  since?: number
  // 有步骤清单时才有
  plan?: HubPlan
  // 上一次有步骤做完的时间(算这一轮每步平均用时)
  stepMark?: number
  // 这个部门过去几轮 / 每步的用时中位数(算预估剩余时间)
  typicalTurnMs?: number
  typicalStepMs?: number
  // 这一轮老板交代的事(第一句的开头),做完时拿来写通知
  task?: string
  // 上一次做完一轮长活:其他窗口看到就提醒老板「XX 部门做完了」
  lastDone?: { at: number; ms: number; task: string }
  // 老板在离线卡片上按 × 收起的时间;那个窗口又开工(重新报到)就自动回来
  hiddenAt?: number
  // 同一个部门可以开好几个窗口(员工):第几号员工,加入时取最小的空位,之后不变
  seat?: number
  // 这个员工手上那件事属于哪个任务(接手交接时带过来的),面板上写「在做『…』」
  taskTag?: string
  // 上下文用了多少(0–100):快满了老板就让他换班
  contextPct?: number
  // 换班交完笔记了:不再派活,员工号空出来,窗口可以关
  retired?: boolean
}

// 换班:老板按「换班」→ 旧窗口写交班笔记(shift_note)→ 同部门空闲的员工(或新开的窗口)接班,手上的交接转过去
export type HubShift = {
  id: string
  department: string
  from: string
  fromSession: string
  // asked = 老板按了换班、等旧窗口写;writing = 已经叫它写了;written = 写好了等人接;claimed = 有人接了
  status: 'asked' | 'writing' | 'written' | 'claimed'
  note?: string
  tag?: string
  // 转给接班人的交接(旧窗口手上还在等 / 已接手的)
  handoffs?: string[]
  claimedBy?: string
  claimedName?: string
  createdAt: number
  updatedAt: number
}

// 等老板拍板的事:AI 用 ask_decision 登记,面板最上面列出来,老板回答后把答案送回那个窗口
export type HubDecision = {
  id: string
  from: string
  fromSession: string
  question: string
  options: string[]
  context?: string
  // open = 等老板;answered = 老板在面板上回答了(答案还要送回去);delivered = 已送回那个窗口;closed = 在聊天里答过 / 不用答了
  status: 'open' | 'answered' | 'delivered' | 'closed'
  answer?: string
  createdAt: number
  updatedAt: number
}

// 一次交接:一个文件一条,存在看板的 queue/<id>.json
export type HubHandoff = {
  id: string
  from: string
  fromSession: string
  to: string
  toSession: string
  title: string
  body: string
  // waiting = 等老板在对方窗口按「接手」;accepted = 已开始做;done = 做完;declined = 老板不接;withdrawn = 发出的部门撤回
  status: 'waiting' | 'accepted' | 'done' | 'declined' | 'withdrawn'
  createdAt: number
  updatedAt: number
  note?: string
  // 从任务窗口(没选部门、一件事开一个对话的窗口)交出来的:from 是「任务 · …」,结果只回提醒给那个会话
  fromTask?: boolean
  // 交给任务窗口的(部门交回给交过事的任务窗口):toSession 是那个会话
  toTask?: boolean
  // 从队列里清掉的时间:面板不再显示,文件留着当存档(插件删不了文件)
  clearedAt?: number
  // 属于哪个任务(最早是哪个任务窗口交出来的):一路交接下去都带着,同一个任务的后续优先派给做过的员工
  taskTag?: string
  // 1.4.0 起:派给了部门里的某一个员工(toSession),只有他收得到;他的窗口离线了,同部门其他员工才看得到
  // 没有这个字段的旧交接照旧按部门名认
  assigned?: boolean
}

// 一个项目的看板:有这个文件 = 这个项目开了指挥台
export type HubBoard = {
  project: string
  root: string
  createdAt: number
  // 部门名称 → 一句话分工
  departments: Record<string, { duty: string }>
  // 并掉的部门 → 并进哪个部门:那些窗口下次报到时自动改成新部门的员工
  aliases?: Record<string, string>
}

declare module 'claude-code' {
  interface PluginState {
    'team-hub': {
      tick: number
      name: string
      last: string
      since: number
      steps: HubStep[]
      stepMark: number
      notified: string[]
      task: string
      stale: boolean
      doneSeen: Record<string, number>
      removing: string
      closing: string
      batchOpen: boolean
      taskLabel: string
      replied: string[]
      repliesPending: string[]
      currentTag: string
      reassigning: string
      retired: boolean
    }
  }
}
