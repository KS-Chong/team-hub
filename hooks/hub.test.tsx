import { expect, mock, test } from 'claude-code/testing'
import { buildHandoff, knownTaskWindows } from './handoff'

const ROOT = 'C:/proj'
const BOARD = 'C:/home/.claude/team-hub/boards/C-proj'
const DIR = `${BOARD}/status`
const QUEUE = `${BOARD}/queue`
const ME = 'sess-me-123456'
const norm = (p: string) => p.split('\\').join('/')

const PANE_PROPS = { title: 'proj 指挥台', isFocused: false, bodyColumns: 60, placement: 'dock' } as any
const COMPOSE = { model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop'], tools: [], outputStyle: null, traits: [] } as any
const BAND = { hasSurvey: false, isWorking: false, maxRows: 2 } as any

type Setup = { board?: boolean; departments?: Record<string, string>; usage?: unknown[]; root?: string; contextPct?: number }

// 一个假的磁盘 + 引擎底层:session、env、额度、提示框、通知
const setup = (on: any, options: Setup = {}) => {
  const files = new Map<string, string>()
  const prompts: string[] = []
  const filled: string[] = []
  const opened: string[] = []
  const toasts: string[] = []
  const notices: string[] = []
  mock.store(on)
  mock.env(on, { USERPROFILE: 'C:/home' })
  on('session.id', () => ({ value: ME }))
  on('session.root', () => ({ value: options.root ?? ROOT }))
  on('session.repo', () => ({ value: { root: ROOT, remote: null, internal: false } }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200000, percent: options.contextPct }, rateLimits: options.usage ?? [] } }))
  on('fs.write', (_$: unknown, e: { path: string; text: string }) => {
    files.set(norm(e.path), e.text)
    return { value: undefined }
  })
  on('fs.exists', (_$: unknown, e: { path: string }) => ({
    value: files.has(norm(e.path)) || [...files.keys()].some(p => p.startsWith(`${norm(e.path)}/`)),
  }))
  on('fs.list', (_$: unknown, e: { path: string }) => {
    const dir = `${norm(e.path)}/`
    return {
      value: [...files.keys()]
        .filter(p => p.startsWith(dir) && !p.slice(dir.length).includes('/'))
        .map(p => ({ name: p.slice(dir.length), kind: 'file', size: 1, mtimeMs: 0, isLink: false })),
    }
  })
  on('fs.read', (_$: unknown, e: { path: string }) => {
    // 插件自己的版本文件:测试里放在 VERSION_FILE 这一格
    const path = norm(e.path)
    const text = files.get(path) ?? (path.endsWith('/hooks/version.ts') ? files.get('VERSION_FILE') : undefined)
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('tool.call', () => ({ result: {}, text: 'ok' }) as any)
  on('prompt.submit', (_$: unknown, e: { text: string }) => {
    prompts.push(e.text)
    return { text: e.text } as any
  })
  on('prompt.fill', (_$: unknown, e: { text: string }) => {
    filled.push(e.text)
    return { isFilled: true } as any
  })
  on('ui.toast', (_$: unknown, e: { text: string }) => {
    toasts.push(e.text)
    return { value: undefined } as any
  })
  on('ui.notify', (_$: unknown, e: { text: string; title?: string }) => {
    notices.push(`${e.title ?? ''}|${e.text}`)
    return { value: { isSent: false, reason: 'no-surface' } } as any
  })
  on('command.register', () => ({ value: undefined }) as any)
  on('session.start', (_$: unknown, e: { cwd: string }) => ({ cwd: e.cwd }) as any)
  on('ui.open', (_$: unknown, e: { id: string }) => {
    opened.push(e.id)
    return { value: { isPlaced: true } } as any
  })
  on('tool.register', () => ({ value: undefined }) as any)
  if (options.board !== false) {
    const departments = Object.fromEntries(Object.entries(options.departments ?? {}).map(([n, duty]) => [n, { duty }]))
    files.set(`${BOARD}/board.json`, JSON.stringify({ project: 'proj', root: ROOT, createdAt: 0, departments }))
  }
  const status = (sessionId: string, extra: Record<string, unknown>) =>
    files.set(`${DIR}/${sessionId}.json`, JSON.stringify({ sessionId, state: 'idle', last: '', at: Date.now(), seen: Date.now(), ...extra }))
  const handoff = (id: string, extra: Record<string, unknown>) =>
    files.set(
      `${QUEUE}/${id}.json`,
      JSON.stringify({ id, from: 'SQL 数据部门', fromSession: 'sess-sql', to: '代码部门', toSession: 'sess-code', title: `标题 ${id}`, body: 'b', status: 'waiting', createdAt: Date.now(), updatedAt: Date.now(), ...extra }),
    )
  const mine = () => JSON.parse(files.get(`${DIR}/${ME}.json`) ?? '{}')
  const queued = (id: string) => JSON.parse(files.get(`${QUEUE}/${id}.json`) ?? '{}')
  return { files, prompts, filled, opened, toasts, notices, status, handoff, mine, queued }
}

const svgOf = (drawn: any): string => {
  const out: string[] = []
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'Svg') out.push(String(node.props.source))
    for (const child of node.children ?? []) walk(child)
  }
  walk(drawn)
  return out.join('\n')
}

test('没开指挥台的项目:不报到、交接工具拒绝;面板里按「开启」才建看板', async ($, on) => {
  const disk = setup(on, { board: false })
  await $.command.run({ command: 'hub-name', args: '' } as any)
  await $.tool.call({ tool: 'Edit', file_path: 'a.py', old_string: 'a', new_string: 'b' } as any)
  expect([...disk.files.keys()].some(p => p.includes('/status/'))).toBe(false)
  const refused = await $.tool.call({ tool: 'mcp__team-hub__handoff', to: 'x', title: 't', body: 'b' } as any)
  expect(JSON.stringify(refused)).toContain('没开指挥台')

  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  expect(await pane.find({ text: 'proj 还没开指挥台' })).toBeDefined()
  await pane.press({ key: 'hub-enable' } as any)
  expect(JSON.parse(disk.files.get(`${BOARD}/board.json`) ?? '{}')).toMatchObject({ project: 'proj', departments: {} })
  await pane.unmount()
})

test('加入指挥台:下拉选已有部门就接替那张卡片;新部门把 /hub-name 填进输入框;/hub-name 记下分工', async ($, on) => {
  const disk = setup(on, { departments: { 'SQL 数据部门': '数据层、同步', 代码部门: '页面' } })
  disk.status('sess-old', { name: '代码部门', seen: Date.now() - 20 * 60000, at: Date.now() - 20 * 60000 })

  const band = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: '任务窗口 · 不用加入也能交接给部门' })).toBeDefined()
  await band.select({ key: 'hub-join', value: '__new__' } as any)
  expect(disk.filled[0]).toBe('/hub-name 部门名称 | 一句话分工')
  await band.select({ key: 'hub-join', value: '代码部门' } as any)
  expect(disk.mine()).toMatchObject({ name: '代码部门', state: 'idle' })
  await band.unmount()

  // 同名的旧窗口那张卡片不再列出来
  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  const svg = svgOf(await pane.drawn())
  expect(svg.split('>代码部门</text>').length - 1).toBe(1)
  expect(svg).toContain('>页面</text>')
  await pane.unmount()

  await $.command.run({ command: 'hub-name', args: '设计部门 | 设计稿' } as any)
  expect(JSON.parse(disk.files.get(`${BOARD}/board.json`) ?? '{}').departments['设计部门']).toEqual({ duty: '设计稿' })
})

test('协作规矩由插件自带:没选部门是任务窗口的规矩,选了部门换成部门的,列出各部门分工和手上没完成的交接', async ($, on) => {
  ;(globalThis as any).__disk = setup(on, { departments: { 'SQL 数据部门': '数据层、同步', 代码部门: '页面' } })
  on('prompt.compose', () => ({ sections: [{ id: 'base', text: 'base', scope: 'shared' }] }) as any)
  const before = await $.prompt.compose(COMPOSE)
  expect(JSON.stringify(before)).toContain('你是任务窗口')
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)
  const after = (await $.prompt.compose(COMPOSE)) as any
  const section = after.sections.find((one: any) => one.id === 'team-hub')
  expect(section.scope).toBe('session')
  expect(section.text).toContain('你是「代码部门」')
  expect(section.text).toContain('- SQL 数据部门:数据层、同步')
  expect(section.text).toContain('handoff')
  expect(section.text).not.toContain('你手上还没完成的交接')

  // 已接手、还没标完成的交接,每一轮都列出来;等确认的和别人的不列
  const disk = (globalThis as any).__disk
  disk.handoff('H-acc', { to: '代码部门', toSession: 'sess-x', status: 'accepted', title: '删旧的报表页' })
  disk.handoff('H-wait', { to: '代码部门', toSession: 'sess-x', status: 'waiting', title: '还没接' })
  disk.handoff('H-other', { to: 'SQL 数据部门', toSession: 'sess-sql', status: 'accepted', title: '别人的' })
  const again = (await $.prompt.compose(COMPOSE)) as any
  const text = again.sections.find((one: any) => one.id === 'team-hub').text
  expect(text).toContain('你手上还没完成的交接')
  expect(text).toContain('H-acc:SQL 数据部门 交来的「删旧的报表页」')
  expect(text).not.toContain('H-wait')
  expect(text).not.toContain('H-other')
})

test('步骤清单照抄 AI 列的,进度条按预估平滑走;Windows 路径只留文件名', async ($, on) => {
  const disk = setup(on, { departments: { 代码部门: '' } })
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)
  await $.tool.call({ tool: 'Edit', file_path: String.raw`C:\proj\core\views.py`, old_string: 'a', new_string: 'b' } as any)
  expect(disk.mine().last).toBe('改 views.py')
  await $.tool.call({
    tool: 'TodoWrite',
    todos: [
      { content: '建表', activeForm: '建表中', status: 'completed' },
      { content: '写页面', activeForm: '写页面中', status: 'in_progress' },
      { content: '跑测试', activeForm: '跑测试中', status: 'pending' },
    ],
  } as any)
  expect(disk.mine().plan).toEqual({ done: 1, total: 3, current: '写页面中' })
  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  const svg = svgOf(await pane.drawn())
  expect(svg).toContain('第 2/3 步：写页面中')
  expect(svg).toMatch(/\d+% · (约剩|快好了|比预估久)/)
  expect(svg).toContain('attributeName="width"')
  // 卡片左边不再有工作中的竖线
  expect(svg).not.toContain('width="3" height="40"')
  await pane.unmount()
})

test('额度:标题下两条小量条,重置时间只在提示里;超过 80% 时输入框上方多一段', async ($, on) => {
  const resetsAt = new Date(Date.now() + 2 * 3600000 + 14 * 60000).toISOString()
  setup(on, {
    departments: { 代码部门: '' },
    usage: [
      { kind: 'five_hour', percentUsed: 86, resetsAt },
      { kind: 'seven_day', percentUsed: 30 },
    ],
  })
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)
  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  const svg = svgOf(await pane.drawn())
  expect(svg).toContain('>5h</text>')
  expect(svg).toContain('>86%</text>')
  expect(svg).toContain('>周</text>')
  expect(svg).toMatch(/>2h1[34]m<\/text>/)
  expect(svg).toMatch(/<title>5h 额度用了 86% · 2 小时 1[34] 分后重置<\/title>/)
  await pane.unmount()
  const band = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: '· 5h 86%' })).toBeDefined()
  await band.unmount()
})

test('交接:写进队列;收件窗口按「接手」才提交指令;结束的可以 × 掉,1 小时后自动消失;还在进行的 × 要确认,记成撤回', async ($, on) => {
  const disk = setup(on, { departments: { 'SQL 数据部门': '数据', 代码部门: '页面' } })
  disk.status('sess-code', { name: '代码部门' })
  disk.status('sess-sql', { name: 'SQL 数据部门' })
  await $.command.run({ command: 'hub-name', args: '设计部门' } as any)

  const bad = await $.tool.call({ tool: 'mcp__team-hub__handoff', to: '财务部门', title: 't', body: 'b' } as any)
  expect(JSON.stringify(bad)).toContain('「代码部门」(页面)')
  const good = await $.tool.call({ tool: 'mcp__team-hub__handoff', to: '代码部门', title: '版式', body: '见设计稿' } as any)
  expect(JSON.stringify(good)).toContain('收件:代码部门')
  const sentId = [...disk.files.keys()].find(p => p.startsWith(`${QUEUE}/`))!.slice(QUEUE.length + 1, -5)

  const hour = 3600000
  disk.handoff('H-in', { to: '设计部门', toSession: ME, title: '字段表' })
  disk.handoff('H-done', { status: 'done', updatedAt: Date.now() - 10 * 60000 })
  disk.handoff('H-old', { status: 'done', updatedAt: Date.now() - 2 * hour })
  disk.handoff('H-others', { status: 'waiting' })

  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  const svg = svgOf(await pane.drawn())
  expect(svg).toContain('标题 H-done')
  expect(svg).not.toContain('标题 H-old')
  expect(await pane.find({ key: 'x-H-done' })).toBeDefined()
  // 还没做完的也有 ×:先问一句,按「关掉，不做了」才记成撤回并拿掉
  await pane.press({ key: 'x-H-others' } as any)
  expect(disk.queued('H-others').status).toBe('waiting')
  await pane.press({ key: 'close-cancel-H-others' } as any)
  expect(await pane.find({ key: 'close-ok-H-others' })).toBeUndefined()
  await pane.press({ key: 'x-H-others' } as any)
  await pane.press({ key: 'close-ok-H-others' } as any)
  expect(disk.queued('H-others')).toMatchObject({ status: 'withdrawn' })
  expect(disk.queued('H-others').clearedAt).toBeGreaterThan(0)
  expect(svgOf(await pane.drawn())).not.toContain('标题 H-others')
  expect(disk.queued(sentId).status).toBe('waiting')

  await pane.press({ key: 'x-H-done' } as any)
  expect(disk.queued('H-done').clearedAt).toBeGreaterThan(0)

  expect(disk.prompts.length).toBe(0)
  await pane.press({ key: 'ok-H-in' } as any)
  expect(disk.queued('H-in').status).toBe('accepted')
  expect(disk.prompts[0]).toContain('【接手交接 H-in】来自 SQL 数据部门:字段表')
  await pane.unmount()

  disk.handoff('H-others2', { status: 'waiting' })
  const notMine = await $.tool.call({ tool: 'mcp__team-hub__handoff_done', id: 'H-others2' } as any)
  expect(JSON.stringify(notMine)).toContain('不是交给这个窗口的')
  await $.tool.call({ tool: 'mcp__team-hub__handoff_done', id: 'H-in', note: '做完了' } as any)
  expect(disk.queued('H-in').status).toBe('done')
})

test('超过 3 分钟没心跳的窗口显示离线;输入框上方写谁在工作、按「指挥台」打开面板', async ($, on) => {
  const disk = setup(on, { departments: { 设计部门: '', 数据部门: '', 代码部门: '' } })
  const now = Date.now()
  disk.status('sess-gone', { name: '设计部门', at: now - 10 * 60000, seen: now - 10 * 60000 })
  disk.status('sess-busy', { name: '数据部门', state: 'busy', since: now - 60000 })
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)

  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  const svg = svgOf(await pane.drawn())
  expect(svg.slice(svg.indexOf('>设计部门<'))).toContain('>离线</text>')
  await pane.unmount()

  const band = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: /数据部门 \d+% · 约剩/ })).toBeDefined()
  await band.press({ key: 'hub-open' } as any)
  expect(disk.opened).toContain('team-hub')
  await band.unmount()
})

test('开在 worktree 里的新窗口:算回主项目,用同一块看板', async ($, on) => {
  const WT = `${ROOT}/.claude/worktrees/hub-1234`
  const disk = setup(on, { root: WT, departments: { 代码部门: '页面' } })
  disk.files.set(`${WT}/.git`, `gitdir: ${ROOT}/.git/worktrees/hub-1234`)
  const band = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: '任务窗口 · 不用加入也能交接给部门' })).toBeDefined()
  await band.select({ key: 'hub-join', value: '代码部门' } as any)
  expect(disk.mine()).toMatchObject({ name: '代码部门' })
  expect([...disk.files.keys()].some(p => p.includes('worktrees-hub-1234'))).toBe(false)
  await band.unmount()
})

test('插件更新了、这个窗口还在跑旧版:输入框上方提醒 /reload-plugins', async ($, on) => {
  const disk = setup(on, { departments: { 代码部门: '' } })
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)
  const before = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await before.find({ text: /指挥台已更新/ })).toBeUndefined()
  await before.unmount()
  disk.files.set('VERSION_FILE', "export const VERSION = '9.9.9'")
  await $.prompt.submit({ text: '继续' } as any)
  const after = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await after.find({ text: '指挥台已更新,请在这个窗口执行 /reload-plugins' })).toBeDefined()
  await after.unmount()
})

test('别的部门做完一轮长活:这个窗口弹提示,同一次只弹一次', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  const disk = setup(on, { departments: { 代码部门: '', 'SQL 数据部门': '' } })
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)
  disk.status('sess-sql', { name: 'SQL 数据部门', lastDone: { at: Date.now(), ms: 12 * 60000, task: '建订单表' } })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  await clock.advance(5000)
  expect(disk.toasts.filter(t => t.includes('SQL 数据部门 做完了:建订单表(12 分钟)')).length).toBe(1)
  await clock.advance(5000)
  expect(disk.toasts.filter(t => t.includes('SQL 数据部门 做完了')).length).toBe(1)
})

test('等你决定:登记 → 面板上点选项 → 答案送回问的那个窗口;已在聊天里回答就拿掉', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  const disk = setup(on, { departments: { '设计部门': '设计稿' } })
  on('prompt.compose', () => ({ sections: [{ id: 'base', text: 'base', scope: 'shared' }] }) as any)
  await $.command.run({ command: 'hub-name', args: '设计部门' } as any)

  const asked = await $.tool.call({ tool: 'mcp__team-hub__ask_decision', question: '左栏分组标题用哪一版?', options: ['A', 'B', 'C'], context: '推荐 B' } as any)
  expect(JSON.stringify(asked)).toContain('已登记到「等你决定」')
  expect(disk.notices.some(n => n.startsWith('设计部门 等你决定|左栏分组标题用哪一版?'))).toBe(true)
  const path = [...disk.files.keys()].find(p => p.startsWith(`${BOARD}/decisions/`))!
  const id = path.slice(`${BOARD}/decisions/`.length, -5)

  const rules = ((await $.prompt.compose(COMPOSE)) as any).sections.find((one: any) => one.id === 'team-hub').text
  expect(rules).toContain(`${id}:左栏分组标题用哪一版?`)

  const band = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: '设计部门 等你决定:左栏分组标题用哪一版?' })).toBeDefined()
  await band.unmount()

  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  expect(await pane.find({ text: '左栏分组标题用哪一版?' })).toBeDefined()
  expect(await pane.find({ text: '推荐 B' })).toBeDefined()
  await pane.press({ key: `d-${id}-1` } as any)
  await pane.unmount()
  expect(JSON.parse(disk.files.get(path)!)).toMatchObject({ status: 'answered', answer: 'B' })

  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  await clock.advance(5000)
  expect(JSON.parse(disk.files.get(path)!).status).toBe('delivered')
  expect(disk.prompts.filter(p => p.startsWith(`【老板的决定 ${id}】`)).length).toBe(1)
  expect(disk.prompts.find(p => p.startsWith('【老板的决定'))).toContain('老板选:B')
  await clock.advance(5000)
  expect(disk.prompts.filter(p => p.startsWith('【老板的决定')).length).toBe(1)

  // 第二个问题:老板在聊天里答了,AI 用 close_decision 拿掉
  await $.tool.call({ tool: 'mcp__team-hub__ask_decision', question: '要不要画手机版?' } as any)
  const second = [...disk.files.keys()].find(p => p.startsWith(`${BOARD}/decisions/`) && p !== path)!
  const secondId = second.slice(`${BOARD}/decisions/`.length, -5)
  await $.tool.call({ tool: 'mcp__team-hub__close_decision', id: secondId } as any)
  expect(JSON.parse(disk.files.get(second)!).status).toBe('closed')
})

test('离线卡片的 ×:只收起卡片(窗口再开工会回来),或者连部门一起删', async ($, on) => {
  const disk = setup(on, { departments: { 代码部门: '', 测试部门: '', 设计部门: '' } })
  const old = Date.now() - 10 * 60000
  disk.status('sess-test', { name: '测试部门', at: old, seen: old })
  disk.status('sess-design', { name: '设计部门', at: old, seen: old })
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)

  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  expect(svgOf(await pane.drawn())).toContain('>离线</text>')
  expect(await pane.find({ key: 'off-drop-sess-test' })).toBeUndefined()
  await pane.press({ key: 'off-x-sess-test' } as any)
  expect(await pane.find({ key: 'off-hide-sess-test' })).toBeDefined()
  await pane.press({ key: 'off-drop-sess-test' } as any)
  expect(JSON.parse(disk.files.get(`${BOARD}/board.json`)!).departments['测试部门']).toBeUndefined()

  await pane.press({ key: 'off-x-sess-design' } as any)
  await pane.press({ key: 'off-hide-sess-design' } as any)
  expect(JSON.parse(disk.files.get(`${BOARD}/board.json`)!).departments['设计部门']).toBeDefined()
  const after = svgOf(await pane.drawn())
  expect(after).not.toContain('>测试部门</text>')
  expect(after).not.toContain('>设计部门</text>')
  await pane.unmount()

  // 设计部门的窗口又开工(重新报到):卡片回来
  disk.status('sess-design', { name: '设计部门', at: Date.now(), seen: Date.now() })
  const back = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  expect(svgOf(await back.drawn())).toContain('>设计部门</text>')
  await back.unmount()
})

test('早期版本的看板(~/.claude/lighthouse-hub)照旧用;记不得部门名就从自己的卡片读回来', async ($, on) => {
  const disk = setup(on, { board: false })
  const LEGACY = 'C:/home/.claude/lighthouse-hub/boards/C-proj'
  disk.files.set(`${LEGACY}/board.json`, JSON.stringify({ project: 'proj', root: ROOT, createdAt: 0, departments: { 前端部门: '页面' } }))
  disk.files.set(`${LEGACY}/status/${ME}.json`, JSON.stringify({ sessionId: ME, name: '前端部门', state: 'idle', last: '', at: Date.now(), seen: Date.now() }))
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  const band = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ key: 'hub-open' })).toBeDefined()
  await band.unmount()
  await $.tool.call({ tool: 'Edit', file_path: 'a.py', old_string: 'a', new_string: 'b' } as any)
  expect(JSON.parse(disk.files.get(`${LEGACY}/status/${ME}.json`)!).last).toBe('改 a.py')
  expect([...disk.files.keys()].some(p => p.includes('/team-hub/'))).toBe(false)
})

test('两条以上交接在等:合成一张收起的卡片,全部接手 = 一条指令按先后放进全部内容;也能展开逐条处理', async ($, on) => {
  const disk = setup(on, { departments: { 前端部门: '', 设计部门: '' } })
  await $.command.run({ command: 'hub-name', args: '前端部门' } as any)
  const now = Date.now()
  disk.handoff('H-2', { from: '设计部门', to: '前端部门', toSession: ME, title: '补充:长度上限的排版', body: '第二条正文', createdAt: now })
  disk.handoff('H-1', { from: '设计部门', to: '前端部门', toSession: ME, title: '简报各状态', body: '第一条正文', createdAt: now - 60000 })

  const band = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: '设计部门 的 2 条交接等你接手' })).toBeDefined()
  await band.unmount()

  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  expect(await pane.find({ text: '设计部门 交接给你 · 2 条' })).toBeDefined()
  expect(await pane.find({ text: '1. 简报各状态' })).toBeDefined()
  expect(await pane.find({ key: 'ok-H-1' })).toBeUndefined()

  // 展开 → 逐条的按钮出来;收起 → 回到合成卡片
  await pane.press({ key: 'batch-open' } as any)
  expect(await pane.find({ key: 'ok-H-1' })).toBeDefined()
  await pane.press({ key: 'batch-close' } as any)
  expect(await pane.find({ key: 'ok-H-1' })).toBeUndefined()

  await pane.press({ key: 'ok-all' } as any)
  await pane.unmount()
  expect(disk.queued('H-1').status).toBe('accepted')
  expect(disk.queued('H-2').status).toBe('accepted')
  expect(disk.prompts.length).toBe(1)
  const text = disk.prompts[0]
  expect(text.startsWith('【一起接手 2 条交接】H-1、H-2')).toBe(true)
  expect(text.indexOf('第一条正文')).toBeLessThan(text.indexOf('第二条正文'))
  expect(text).toContain('每一条都要调用 handoff_done')
})

test('重新加载以后,旧版留下的「已更新」提醒要自己消失;提醒时「指挥台」按钮照样在', async ($, on) => {
  const disk = setup(on, { departments: { 前端部门: '' } })
  await $.command.run({ command: 'hub-name', args: '前端部门' } as any)
  disk.files.set('VERSION_FILE', "export const VERSION = '9.9.9'")
  await $.prompt.submit({ text: '继续' } as any)
  const stale = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await stale.find({ text: /指挥台已更新/ })).toBeDefined()
  expect(await stale.find({ key: 'hub-open' })).toBeDefined()
  await stale.unmount()
  // 换上新版(磁盘和运行中的版本一样了)再加载一次
  disk.files.delete('VERSION_FILE')
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  const fresh = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await fresh.find({ text: /指挥台已更新/ })).toBeUndefined()
  await fresh.unmount()
})

test('任务窗口:不选部门也能交接,名字取第一句;部门做完只弹提醒,老板说话后提醒消失,结果写进系统提示', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  const disk = setup(on, { departments: { 代码部门: '页面', 'SQL 数据部门': '数据' } })
  on('prompt.compose', () => ({ sections: [{ id: 'base', text: 'base', scope: 'shared' }] }) as any)
  disk.status('sess-code', { name: '代码部门' })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  await $.prompt.submit({ text: '加一张 Gross margin 的指标卡片\n细节如下' } as any)

  const sent = await $.tool.call({ tool: 'mcp__team-hub__handoff', to: '代码部门', title: '加指标卡', body: '见下' } as any)
  expect(JSON.stringify(sent)).toContain('收件:代码部门')
  const path = [...disk.files.keys()].find(p => p.startsWith(`${QUEUE}/`))!
  const id = path.slice(QUEUE.length + 1, -5)
  expect(disk.queued(id)).toMatchObject({ from: '任务 · 加一张 Gross margin 的指标卡…', fromSession: ME, fromTask: true })
  // 任务窗口不写状态卡片
  expect(disk.files.has(`${DIR}/${ME}.json`)).toBe(false)

  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  expect(svgOf(await pane.drawn())).toContain('进行中的任务')
  expect(await pane.find({ text: /0\/1 做完 · 代码部门等接手/ })).toBeDefined()
  await pane.unmount()

  const running = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await running.find({ text: '任务窗口 · 交出去 1 条在进行' })).toBeDefined()
  await running.unmount()

  // 代码部门做完:只弹提醒,不自己送指令
  disk.files.set(path, JSON.stringify({ ...disk.queued(id), status: 'done', note: '卡片已加,测试通过', updatedAt: Date.now() }))
  const before = disk.prompts.length
  await clock.advance(5000)
  expect(disk.toasts.some(t => t.startsWith('代码部门 做完了「加指标卡」:卡片已加,测试通过'))).toBe(true)
  expect(disk.notices.some(n => n.startsWith('任务 · 加一张 Gross margin 的指标卡… 有结果了|'))).toBe(true)
  expect(disk.prompts.length).toBe(before)
  await clock.advance(5000)
  expect(disk.toasts.filter(t => t.includes('做完了「加指标卡」')).length).toBe(1)

  const back = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await back.find({ text: '代码部门 做完了 · 说「继续」接着做' })).toBeDefined()
  await back.unmount()

  const section = ((await $.prompt.compose(COMPOSE)) as any).sections.find((one: any) => one.id === 'team-hub').text
  expect(section).toContain('你是任务窗口「任务 · 加一张 Gross margin 的指标卡…」')
  expect(section).toContain('小改动你可以自己顺手做')
  expect(section).toContain(`${id} → 代码部门「加指标卡」:做完了。对方说:卡片已加,测试通过`)

  await $.prompt.submit({ text: '继续' } as any)
  const after = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await after.find({ text: /说「继续」/ })).toBeUndefined()
  await after.unmount()
})

test('部门交回给任务窗口:收件名写任务窗口的名字就能交;任务窗口弹提醒、按「接手」开始,做完能 handoff_done', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  const disk = setup(on, { departments: { 代码部门: '页面', 页面优化: '优化' } })
  on('prompt.compose', () => ({ sections: [{ id: 'base', text: 'base', scope: 'shared' }] }) as any)
  disk.status('sess-code', { name: '代码部门' })
  disk.status('sess-polish', { name: '页面优化' })
  // 这个窗口是任务窗口,之前交过一件事给代码部门
  disk.handoff('H-first', { from: '任务 · 优化官网页面', fromSession: ME, fromTask: true, to: '代码部门', toSession: 'sess-code', status: 'done' })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  // 代码部门交回给这个任务窗口
  disk.handoff('H-back', { from: '代码部门', fromSession: 'sess-code', to: '任务 · 优化官网页面', toSession: ME, toTask: true, title: '取数函数已接上' })
  await clock.advance(5000)
  expect(disk.toasts.some(t => t.startsWith('代码部门 交接给你:取数函数已接上'))).toBe(true)

  const band = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: '代码部门 交来「取数函数已接上」 · 在指挥台按「接手」' })).toBeDefined()
  await band.unmount()

  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  await pane.press({ key: 'ok-H-back' } as any)
  await pane.unmount()
  expect(disk.queued('H-back').status).toBe('accepted')
  expect(disk.prompts.at(-1)).toContain('【接手交接 H-back】来自 代码部门')

  const section = ((await $.prompt.compose(COMPOSE)) as any).sections.find((one: any) => one.id === 'team-hub').text
  expect(section).toContain('你是任务窗口')
  expect(section).toContain('H-back:代码部门 交来的「取数函数已接上」')

  const done = await $.tool.call({ tool: 'mcp__team-hub__handoff_done', id: 'H-back', note: '页面接好了' } as any)
  expect(JSON.stringify(done)).toContain('已把 H-back 标为做完')
})

test('交接给任务窗口:按名字认交过事的任务窗口;部门名优先,对不上才认任务窗口', async () => {

  const now = Date.now()
  const queue = [
    { id: 'H-1', from: '任务 · 优化官网页面', fromSession: 'sess-task', fromTask: true, to: '代码部门', toSession: 'sess-code', title: 't', body: 'b', status: 'done', createdAt: now, updatedAt: now },
    { id: 'H-2', from: '任务 · 很久以前', fromSession: 'sess-old', fromTask: true, to: '代码部门', toSession: 'sess-code', title: 't', body: 'b', status: 'done', createdAt: 0, updatedAt: 0 },
  ] as any
  const tasks = knownTaskWindows(queue, now)
  expect(tasks).toEqual([{ sessionId: 'sess-task', name: '任务 · 优化官网页面' }])
  const depts = [
    { sessionId: 'sess-code', name: '代码部门', state: 'idle', last: '', at: 0 },
    { sessionId: 'sess-sql', name: 'SQL 数据部门', state: 'idle', last: '', at: 0 },
  ] as any
  const me = { sessionId: 'sess-sql', name: 'SQL 数据部门' }
  const made = buildHandoff(depts, me, { to: '优化官网页面', title: '数据好了', body: '见下' }, {}, tasks)
  expect(made.item).toMatchObject({ to: '任务 · 优化官网页面', toSession: 'sess-task', toTask: true })
  const dept = buildHandoff(depts, me, { to: '代码部门', title: 't', body: 'b' }, {}, tasks)
  expect(dept.item).toMatchObject({ to: '代码部门', toSession: 'sess-code' })
  expect(dept.item?.toTask).toBeUndefined()
  const miss = buildHandoff(depts, me, { to: '官网', title: 't', body: 'b' }, {}, [])
  expect(miss.item).toBeUndefined()
})

test('一个部门几个员工:同任务派回做过的员工,否则派给空闲的;任务窗口交出去的任务就是它自己', async () => {
  const now = Date.now()
  const team = [
    { sessionId: 'sess-c1', name: '代码部门', seat: 1, state: 'busy', last: '', at: now, seen: now },
    { sessionId: 'sess-c2', name: '代码部门', seat: 2, state: 'idle', last: '', at: now, seen: now },
    { sessionId: 'sess-sql', name: 'SQL 数据部门', seat: 1, state: 'idle', last: '', at: now, seen: now },
  ] as any
  const me = { sessionId: 'sess-sql', name: 'SQL 数据部门' }
  // 没有任务标签:给空闲的员工2
  const fresh = buildHandoff(team, me, { to: '代码部门', title: 't', body: 'b' }, {}, [], { now })
  expect(fresh.item).toMatchObject({ to: '代码部门', toSession: 'sess-c2', assigned: true })
  expect(fresh.text).toContain('代码部门 · 员工2')
  // 同一个任务之前是员工1做的:就算他在忙也还给他
  const before = [{ id: 'H-0', from: 'x', fromSession: 'x', to: '代码部门', toSession: 'sess-c1', title: 't', body: 'b', status: 'done', taskTag: '任务 · Meta 页面', createdAt: now, updatedAt: now }] as any
  const sticky = buildHandoff(team, me, { to: '代码部门', title: 't', body: 'b' }, {}, [], { now, handoffs: before, tag: '任务 · Meta 页面' })
  expect(sticky.item).toMatchObject({ toSession: 'sess-c1', taskTag: '任务 · Meta 页面' })
  // 写明 task 参数的照写的算
  const named = buildHandoff(team, me, { to: '代码部门', title: 't', body: 'b', task: '任务 · 官网' }, {}, [], { now, tag: '任务 · Meta 页面' })
  expect(named.item?.taskTag).toBe('任务 · 官网')
  // 任务窗口交出去:任务就是它自己
  const fromTask = buildHandoff(team, { sessionId: 'sess-t', name: '任务 · 官网', isTask: true }, { to: '代码', title: 't', body: 'b' }, {}, [], { now })
  expect(fromTask.item).toMatchObject({ taskTag: '任务 · 官网', fromTask: true, to: '代码部门' })
  // 整个部门都离线:给最近在线的那个,照样写进去
  const away = team.map((one: any) => ({ ...one, state: 'offline' }))
  away[0].seen = now - 1000
  away[1].seen = now - 9000
  const offline = buildHandoff(away, me, { to: '代码部门', title: 't', body: 'b' }, {}, [], { now })
  expect(offline.item?.toSession).toBe('sess-c1')
})

test('员工:派给同事的交接不弹给我;同事离线了我能替他接,接了任务标签跟着走、再交出去也带着;做完收起', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  const disk = setup(on, { departments: { 代码部门: '页面', 'SQL 数据部门': '数据' } })
  on('prompt.compose', () => ({ sections: [{ id: 'base', text: 'base', scope: 'shared' }] }) as any)
  disk.status('sess-c1', { name: '代码部门', seat: 1 })
  disk.status('sess-sql', { name: 'SQL 数据部门', seat: 1 })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)
  expect(disk.mine().seat).toBe(2)

  // 派给员工1 的:我这边不弹
  disk.handoff('H-c1', { to: '代码部门', toSession: 'sess-c1', assigned: true, taskTag: '任务 · Meta 页面' })
  await clock.advance(5000)
  expect(disk.toasts.some(t => t.includes('标题 H-c1'))).toBe(false)

  // 面板上能改派给我
  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  expect(svgOf(await pane.drawn())).toContain('代码部门 · 员工1')
  await pane.select({ key: 're-H-c1', value: ME } as any)
  await pane.unmount()
  expect(disk.queued('H-c1')).toMatchObject({ toSession: ME, assigned: true })
  await clock.advance(5000)
  expect(disk.toasts.some(t => t.includes('标题 H-c1'))).toBe(true)
  disk.handoff('H-c1', { to: '代码部门', toSession: ME, assigned: true, status: 'declined' })

  // 派给员工1、他离线了:我也看得到,接了就算我的
  disk.handoff('H-away', { to: '代码部门', toSession: 'sess-c1', assigned: true, taskTag: '任务 · 官网' })
  disk.status('sess-c1', { name: '代码部门', seat: 1, seen: Date.now() - 10 * 60000, at: Date.now() - 10 * 60000 })
  const pane2 = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  await pane2.press({ key: 'ok-H-away' } as any)
  await pane2.unmount()
  expect(disk.queued('H-away')).toMatchObject({ status: 'accepted', toSession: ME })
  await $.tool.call({ tool: 'Read', file_path: 'a.py' } as any)
  expect(disk.mine().taskTag).toBe('任务 · 官网')

  // 再交给数据部门:任务标签带过去
  const out = await $.tool.call({ tool: 'mcp__team-hub__handoff', to: 'SQL', title: '要一个取数函数', body: '见下' } as any)
  const id = /H-\d{8}-\d{4}-[a-z0-9]{4}/.exec(JSON.stringify(out))?.[0] ?? ''
  expect(disk.queued(id)).toMatchObject({ to: 'SQL 数据部门', toSession: 'sess-sql', taskTag: '任务 · 官网' })

  const section = ((await $.prompt.compose(COMPOSE)) as any).sections.find((one: any) => one.id === 'team-hub').text
  expect(section).toContain('H-away:SQL 数据部门 交来的「标题 H-away」(任务「任务 · 官网」)')

  await $.tool.call({ tool: 'mcp__team-hub__handoff_done', id: 'H-away' } as any)
  await $.tool.call({ tool: 'Read', file_path: 'a.py' } as any)
  expect(disk.mine().taskTag).toBeUndefined()
})

test('/hub-merge:代码部门2 并进代码部门,那个窗口变成代码部门的员工,部门名单不再列旧名', async ($, on) => {
  mock.clock(on, { now: Date.now() })
  const disk = setup(on, { departments: { 代码部门: '页面', 代码部门2: '' } })
  disk.status('sess-c1', { name: '代码部门', seat: 1 })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  await $.command.run({ command: 'hub-name', args: '代码部门2' } as any)
  const said = await $.command.run({ command: 'hub-merge', args: '代码部门2 | 代码部门' } as any)
  expect(JSON.stringify(said)).toContain('已把「代码部门2」并进「代码部门」')
  const board = JSON.parse(disk.files.get(`${BOARD}/board.json`) ?? '{}')
  expect(Object.keys(board.departments)).toEqual(['代码部门'])
  expect(board.aliases).toEqual({ 代码部门2: '代码部门' })
  // 这个窗口下次报到就改名,拿空着的员工号
  await $.tool.call({ tool: 'Read', file_path: 'a.py' } as any)
  expect(disk.mine()).toMatchObject({ name: '代码部门', seat: 2 })
  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  const drawn = svgOf(await pane.drawn())
  expect(drawn).toContain('代码部门 · 员工2')
  expect(drawn).toContain('代码部门 · 员工1')
  await pane.unmount()
})

test('换班:上下文快满的员工卡片标红、按「换班」;旧窗口写交班笔记后退休,空闲的同事接班,交接和任务标签转过去', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  const disk = setup(on, { departments: { 代码部门: '页面' } })
  on('prompt.compose', () => ({ sections: [{ id: 'base', text: 'base', scope: 'shared' }] }) as any)
  disk.status('sess-c1', { name: '代码部门', seat: 1, contextPct: 91, taskTag: '任务 · 官网' })
  disk.handoff('H-a', { to: '代码部门', toSession: 'sess-c1', assigned: true, status: 'accepted', taskTag: '任务 · 官网' })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)

  const pane = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'Pane', requestId: 'team-hub', props: PANE_PROPS })
  expect(svgOf(await pane.drawn())).toContain('上下文 91%')
  expect(await pane.find({ text: '代码部门 · 员工1 上下文 91%,该换班了' })).toBeDefined()
  await pane.press({ key: 'shift-sess-c1' } as any)
  await pane.unmount()
  const shiftPath = [...disk.files.keys()].find(p => p.startsWith(`${BOARD}/shifts/`)) ?? ''
  expect(JSON.parse(disk.files.get(shiftPath) ?? '{}')).toMatchObject({ status: 'asked', fromSession: 'sess-c1', from: '代码部门 · 员工1' })

  // 员工1 的窗口写好笔记、退休了
  disk.files.set(shiftPath, JSON.stringify({ ...JSON.parse(disk.files.get(shiftPath) ?? '{}'), status: 'written', note: '做到第 3 步,卡片还没提交', tag: '任务 · 官网', handoffs: ['H-a'] }))
  disk.status('sess-c1', { name: '代码部门', seat: 1, retired: true })
  await clock.advance(5000)
  expect(disk.queued('H-a')).toMatchObject({ toSession: ME, status: 'accepted' })
  expect(JSON.parse(disk.files.get(shiftPath) ?? '{}')).toMatchObject({ status: 'claimed', claimedBy: ME })
  expect(disk.toasts.some(t => t.startsWith('你接了 代码部门 · 员工1 的班:交班笔记和 1 条交接转给你了'))).toBe(true)
  const section = ((await $.prompt.compose(COMPOSE)) as any).sections.find((one: any) => one.id === 'team-hub').text
  expect(section).toContain('你接了「代码部门 · 员工1」的班')
  expect(section).toContain('做到第 3 步,卡片还没提交')
  expect(section).toContain('H-a:SQL 数据部门 交来的「标题 H-a」(任务「任务 · 官网」)')
  await $.tool.call({ tool: 'Read', file_path: 'a.py' } as any)
  expect(disk.mine()).toMatchObject({ taskTag: '任务 · 官网', seat: 2 })
})

test('换班(旧窗口这边):老板按了换班就送指令写笔记;shift_note 存笔记、退休,输入框上方写可以关了', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  const disk = setup(on, { departments: { 代码部门: '页面' }, contextPct: 88 })
  on('prompt.compose', () => ({ sections: [{ id: 'base', text: 'base', scope: 'shared' }] }) as any)
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)
  expect(disk.mine().contextPct).toBe(88)
  disk.handoff('H-b', { to: '代码部门', toSession: ME, assigned: true, status: 'accepted' })
  disk.files.set(`${BOARD}/shifts/S-1.json`, JSON.stringify({ id: 'S-1', department: '代码部门', from: '代码部门', fromSession: ME, status: 'asked', createdAt: Date.now(), updatedAt: Date.now() }))
  await clock.advance(5000)
  expect(disk.prompts.at(-1)).toContain('【换班】')
  const out = await $.tool.call({ tool: 'mcp__team-hub__shift_note', note: '交班笔记内容' } as any)
  expect(JSON.stringify(out)).toContain('1 条交接会转给接班的人')
  expect(JSON.parse(disk.files.get(`${BOARD}/shifts/S-1.json`) ?? '{}')).toMatchObject({ status: 'written', note: '交班笔记内容', handoffs: ['H-b'] })
  expect(disk.mine().retired).toBe(true)
  const band = await $.ui.mount({ plugin: 'team-hub', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: '已交班 · 这个窗口可以关了' })).toBeDefined()
  await band.unmount()
  const section = ((await $.prompt.compose(COMPOSE)) as any).sections.find((one: any) => one.id === 'team-hub').text
  expect(section).toContain('已经交班')
})

test('办公室网页:每 5 秒写这层楼的快照;网页按的「接手」由收件窗口取走照做,别的窗口不碰', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  const disk = setup(on, { departments: { 代码部门: '页面', 设计部门: '设计' } })
  const OFFICE = 'C:/home/.claude/team-hub/office'
  disk.status('sess-d1', { name: '设计部门', seat: 1, taskTag: '任务 · Meta' })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true } as any)
  await $.command.run({ command: 'hub-name', args: '代码部门' } as any)
  disk.handoff('H-w', { from: '设计部门', fromSession: 'sess-d1', to: '代码部门', toSession: ME, assigned: true, taskTag: '任务 · Meta' })
  disk.handoff('H-other', { from: '设计部门', fromSession: 'sess-d1', to: '设计部门', toSession: 'sess-d1', assigned: true })
  disk.files.set(`${OFFICE}/actions/A-1.json`, JSON.stringify({ floor: 'C-proj', kind: 'accept', handoff: 'H-w' }))
  disk.files.set(`${OFFICE}/actions/A-2.json`, JSON.stringify({ floor: 'C-proj', kind: 'accept', handoff: 'H-other' }))
  disk.files.set(`${OFFICE}/actions/A-3.json`, JSON.stringify({ floor: 'other-project', kind: 'decline', handoff: 'H-w' }))
  await clock.advance(5000)

  const floor = JSON.parse(disk.files.get(`${OFFICE}/floor-C-proj.json`) ?? '{}')
  expect(floor.project).toBe('proj')
  expect(floor.employees.map((one: any) => one.label).sort()).toEqual(['代码部门', '设计部门'])
  expect(floor.handoffs.find((one: any) => one.id === 'H-w')).toMatchObject({ taskTag: '任务 · Meta', toLabel: '代码部门' })

  expect(disk.queued('H-w').status).toBe('accepted')
  expect(disk.prompts.at(-1)).toContain('【接手交接 H-w】')
  expect(JSON.parse(disk.files.get(`${OFFICE}/actions/A-1.json`) ?? '{}')).toMatchObject({ claimedBy: ME })
  expect(JSON.parse(disk.files.get(`${OFFICE}/actions/A-1.json`) ?? '{}').doneAt).toBeDefined()
  // 不是交给我的、别的楼层的:不碰
  expect(disk.queued('H-other').status).toBe('waiting')
  expect(JSON.parse(disk.files.get(`${OFFICE}/actions/A-2.json`) ?? '{}').claimedBy).toBeUndefined()
  expect(disk.queued('H-w').status).not.toBe('declined')
})
