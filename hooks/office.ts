// 办公室网页的数据:每个项目一层楼,开着的窗口每 5 秒把自己这层楼写成一份快照,本机小服务原样交给网页
import type { HubBoard, HubDecision, HubHandoff, HubShift, HubStatus } from '../types'
import { employeeLabel, tagOf } from './handoff'

export const OFFICE_PORT = 47820

export type OfficeEmployee = {
  sessionId: string
  department: string
  label: string
  seat: number
  state: HubStatus['state']
  last: string
  at: number
  since?: number
  taskTag?: string
  contextPct?: number
  plan?: { done: number; total: number; current: string }
}

export type OfficeFloor = {
  key: string
  project: string
  at: number
  departments: { name: string; duty: string }[]
  employees: OfficeEmployee[]
  handoffs: Array<
    Pick<HubHandoff, 'id' | 'from' | 'fromSession' | 'to' | 'toSession' | 'title' | 'status' | 'createdAt' | 'updatedAt'> & {
      toLabel: string
      taskTag?: string
      fromTask?: boolean
      toTask?: boolean
      note?: string
    }
  >
  decisions: Array<Pick<HubDecision, 'id' | 'from' | 'fromSession' | 'question' | 'options' | 'createdAt'> & { context?: string }>
  shifts: Array<Pick<HubShift, 'id' | 'department' | 'from' | 'fromSession' | 'status' | 'claimedName' | 'updatedAt'>>
}

const DAY = 24 * 3600000

export const buildFloor = (
  key: string,
  board: HubBoard,
  employees: HubStatus[],
  handoffs: HubHandoff[],
  decisions: HubDecision[],
  shifts: HubShift[],
  now: number,
): OfficeFloor => {
  const live = employees.filter(one => one.state !== 'offline')
  const labelOf = (one: HubStatus) => employeeLabel(one, live.length > 0 ? [...live, ...employees.filter(o => o.state === 'offline')] : employees)
  const toLabel = (item: HubHandoff) => {
    const who = employees.find(one => one.sessionId === item.toSession && one.name === item.to)
    return who ? labelOf(who) : item.to
  }
  return {
    key,
    project: board.project,
    at: now,
    departments: Object.entries(board.departments).map(([name, info]) => ({ name, duty: info.duty })),
    employees: employees.map(one => ({
      sessionId: one.sessionId,
      department: one.name,
      label: labelOf(one),
      seat: one.seat ?? 1,
      state: one.state,
      last: one.last,
      at: one.at,
      ...(one.since ? { since: one.since } : {}),
      ...(one.taskTag && one.state !== 'offline' ? { taskTag: one.taskTag } : {}),
      ...(one.contextPct !== undefined ? { contextPct: one.contextPct } : {}),
      ...(one.plan ? { plan: one.plan } : {}),
    })),
    handoffs: handoffs
      .filter(one => !one.clearedAt && (one.status === 'waiting' || one.status === 'accepted' || now - one.updatedAt < DAY))
      .slice(0, 60)
      .map(one => ({
        id: one.id,
        from: one.from,
        fromSession: one.fromSession,
        to: one.to,
        toSession: one.toSession,
        toLabel: toLabel(one),
        title: one.title,
        status: one.status,
        createdAt: one.createdAt,
        updatedAt: one.updatedAt,
        ...(tagOf(one) ? { taskTag: tagOf(one) } : {}),
        ...(one.fromTask ? { fromTask: true } : {}),
        ...(one.toTask ? { toTask: true } : {}),
        ...(one.note ? { note: one.note } : {}),
      })),
    decisions: decisions
      .filter(one => one.status === 'open')
      .map(one => ({
        id: one.id,
        from: one.from,
        fromSession: one.fromSession,
        question: one.question,
        options: one.options,
        createdAt: one.createdAt,
        ...(one.context ? { context: one.context } : {}),
      })),
    shifts: shifts
      .filter(one => one.status !== 'claimed' || now - one.updatedAt < 10 * 60000)
      .map(one => ({
        id: one.id,
        department: one.department,
        from: one.from,
        fromSession: one.fromSession,
        status: one.status,
        updatedAt: one.updatedAt,
        ...(one.claimedName ? { claimedName: one.claimedName } : {}),
      })),
  }
}

// 网页按的按钮:写成一个文件,这一层楼的窗口取走照做
export type OfficeAction = {
  floor: string
  kind: 'accept' | 'decline' | 'answer' | 'close-decision' | 'shift' | 'reassign'
  handoff?: string
  decision?: string
  answer?: string
  session?: string
  claimedBy?: string
  claimedAt?: number
  doneAt?: number
  result?: string
}

export const randomToken = () =>
  Array.from({ length: 4 }, () => Math.random().toString(36).slice(2, 8)).join('')
