import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { PeerSession, PeerState, Peers, RoadmapStatus, RoadmapStep, TodoList, TodoSection } from '../types'

// The first file that exists in the session's working directory wins.
const TODO_FILES = ['URGENT_TODO.md', 'TODO.md'] as const
// With neither, the TODO section of the README, if it has one.
const README_FILE = 'README.md'
const TODO_HEADING = /^(#{1,6})\s+TODO\b/i
const ANY_HEADING = /^(#{1,6})\s+(.*)$/
const REFRESH_MS = 30_000
// A top-level list item (no indent) with an open checkbox: `- [ ]`, `* [ ]`, `1. [ ]`.
const OPEN_TOP_LEVEL_ITEM = /^(?:[-*+]|\d+[.)])\s+\[ \]\s*/
// Under these models (a small local LLM behind Claude Code) the sidebar and band stay off unless `/kcrt` asks.
const QUIET_MODELS = /qwen|lfm|deepseek|lm[-_ ]?studio|llm|ollama/i
const PANE = 'todo'
const PANE_COLUMNS = 48
// The sidebar shows from this terminal width, and the band (where the sidebar is not up) too:
// below it (a split zellij pane) neither shows. The engine keeps a pane up once it counts as asked for,
// so the module closes it below this width and opens it again above.
const SIDEBAR_MIN_COLUMNS = 144
// What lies beside the band's and a docked pane's bodies across the terminal: the band's `[-]` at its
// right end, and the pane's frame on each side. The dock is not always PANE_COLUMNS wide (a width the
// person dragged it to wins, and it is at most 45% of the terminal), so the width is added up from these.
const BAND_MARK_COLUMNS = 5
const PANE_FRAME_COLUMNS = 2
// The pane's bottom: the other local Claude Code sessions, polled while the pane is shown.
const PEERS_REFRESH_MS = 20_000
// Each running Claude Code writes `<pid>.json` here: its name, status, folder and session id.
const SESSIONS_DIR = '.claude/sessions'
const LOCAL_SESSION_KIND = 'interactive'
const TITLE_LINE = /"type":"(custom-title|ai-title|last-prompt)"/
const TITLE_FIELDS = { 'custom-title': 'customTitle', 'ai-title': 'aiTitle', 'last-prompt': 'lastPrompt' } as const
// Preferred first: the title the person set (`/rename`), the generated one, then their last prompt.
const TITLE_KINDS = ['custom-title', 'ai-title', 'last-prompt'] as const
const STATE_ORDER: readonly PeerState[] = ['permission', 'input', 'busy', 'idle', 'other']
const STATE_LABELS: Record<PeerState, string> = {
  permission: '許可待ち',
  input: '入力待ち',
  busy: '作業中',
  idle: '待機中',
  other: '不明',
}
// The pane's middle: this session's task list, which the task tools keep as `<id>.json` files here under the session id.
const TASKS_DIR = '.claude/tasks'
const ROADMAP_STATUSES: readonly RoadmapStatus[] = ['pending', 'in_progress', 'completed']
const ROADMAP_MARKS: Record<RoadmapStatus, string> = { pending: '[ ]', in_progress: '[*]', completed: '[v]' }
// Characters the terminal draws two columns wide: CJK, kana, hangul and full-width forms.
const WIDE_CHAR = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/
// Rows the pane keeps clear of the TODO list besides the roadmap and the peers (its frame, title and gaps).
const PANE_RESERVED_ROWS = 6
// The pane is as tall as the terminal, but the prompt below always covers its last rows.
const INPUT_AREA_ROWS = 3
// The TODO list keeps at least this many rows, whatever the rest takes.
const MIN_TODO_ROWS = 6

const todo = atom({ plugin: 'todo-band', key: 'todo' } as const, null, { shape: 'todo-2' })
// Set when the person closes the pane by hand: the band and the unasked open stay off until `/kcrt`.
const isDismissed = atom({ plugin: 'todo-band', key: 'isDismissed' } as const, false)
// Bumped by `/kcrt`. The band's drawing opens the pane for it, so the open is not the person's own:
// an open the person asks for stays at any width, while this one hides again on a narrow terminal.
const openRequests = atom({ plugin: 'todo-band', key: 'openRequests' } as const, 0)
const peers = atom({ plugin: 'todo-band', key: 'peers' } as const, null, { shape: 'peers-3' })
const roadmap = atom({ plugin: 'todo-band', key: 'roadmap' } as const, [], { shape: 'roadmap-1' })

/** Text without markdown emphasis or code ticks, cut before its ` — ` details. */
const headline = (text: string): string =>
  text
    .replace(/\*\*|__|`/g, '')
    .split(' — ')[0]
    ?.trim() ?? ''

/** Open top-level items grouped under the heading they sit below; headings with none are left out. */
const openSections = (markdown: string): TodoSection[] => {
  const sections: TodoSection[] = []
  let current: TodoSection = { heading: '', items: [] }
  for (const line of markdown.split('\n')) {
    const heading = line.match(ANY_HEADING)?.[2]
    if (heading !== undefined) {
      sections.push(current)
      current = { heading: headline(heading), items: [] }
    } else if (OPEN_TOP_LEVEL_ITEM.test(line)) {
      current.items.push(headline(line.replace(OPEN_TOP_LEVEL_ITEM, '')))
    }
  }
  sections.push(current)
  return sections.filter(section => section.items.length > 0)
}

const toTodoList = (file: string, markdown: string): TodoList => {
  const sections = openSections(markdown)
  const total = sections.reduce((sum, section) => sum + section.items.length, 0)
  return { file, total, sections }
}

/** The lines under the first `# TODO` heading, up to the next heading of the same or a higher level. */
const todoSection = (markdown: string): string | undefined => {
  const lines = markdown.split('\n')
  const start = lines.findIndex(line => TODO_HEADING.test(line))
  if (start === -1) return undefined
  const level = lines[start]?.match(TODO_HEADING)?.[1]?.length ?? 1
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(line => (line.match(ANY_HEADING)?.[1]?.length ?? Infinity) <= level)
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

async function findTodoList($: EngineInterface): Promise<TodoList | null> {
  for (const file of TODO_FILES) {
    if (await $.fs.exists(file)) {
      return toTodoList(file, await $.fs.read(file))
    }
  }
  if (await $.fs.exists(README_FILE)) {
    const section = todoSection(await $.fs.read(README_FILE))
    if (section !== undefined) {
      return toTodoList(`${README_FILE} (TODO)`, section)
    }
  }
  return null
}

// Read again on each refresh, since `/model` can switch it mid-session; drawing reads it from here.
let isQuietModel = false

async function refresh($: EngineInterface): Promise<void> {
  isQuietModel = QUIET_MODELS.test(await $.session.model())
  const found = await findTodoList($)
  await update($, todo, () => found)
  // Also after a restart or a subagent's task call, which no hook of this session's may have seen.
  await refreshRoadmap($)
}

/** The fields of a `~/.claude/sessions/<pid>.json` record this pane reads. */
type SessionRecord = {
  pid: number
  sessionId: string
  cwd: string
  kind: string
  name: string
  status: string
  statusUpdatedAt: number
  waitingFor: string | undefined
}

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const parseSessionRecord = (text: string): SessionRecord | null => {
  const value: unknown = JSON.parse(text)
  if (!isRecordObject(value)) return null
  const { pid, sessionId, cwd, kind, name, status, statusUpdatedAt, waitingFor } = value
  return typeof pid === 'number' && typeof sessionId === 'string' && typeof cwd === 'string' &&
    typeof kind === 'string' && typeof name === 'string' && typeof status === 'string' &&
    typeof statusUpdatedAt === 'number'
    ? { pid, sessionId, cwd, kind, name, status, statusUpdatedAt, waitingFor: typeof waitingFor === 'string' ? waitingFor : undefined }
    : null
}

const peerState = (record: SessionRecord): PeerState => {
  if (record.status === 'waiting') return record.waitingFor === 'permission prompt' ? 'permission' : 'input'
  if (record.status === 'busy' || record.status === 'idle') return record.status
  return 'other'
}

const formatElapsed = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'たった今'
  if (minutes < 60) return `${minutes}分`
  return `${Math.floor(minutes / 60)}時間`
}

/** Columns a string takes in the terminal: two for a wide (CJK, full-width) character. */
const displayWidth = (text: string): number => [...text].reduce((width, char) => width + (WIDE_CHAR.test(char) ? 2 : 1), 0)

/** The text padded with spaces to `width` columns. */
const padToWidth = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - displayWidth(text)))

/** A peer's state and how long it has been in it (`作業中 4分`). */
const peerStateText = (session: PeerSession): string => `${STATE_LABELS[session.state]} ${session.elapsed}`

/** Claude Code's folder for a working directory's transcripts: every other character becomes `-`. */
const projectFolder = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-')

const folderName = (path: string): string => path.split('/').filter(part => part !== '').pop() ?? path

/** The session's latest title of the most preferred kind in TITLE_KINDS, else its name. */
async function sessionTitle($: EngineInterface, home: string, record: SessionRecord): Promise<string> {
  const transcript = `${home}/.claude/projects/${projectFolder(record.cwd)}/${record.sessionId}.jsonl`
  const found = await $.process.run(['grep', '-h', '-E', TITLE_LINE.source, transcript])
  const titles = found.stdout.split('\n').flatMap(line => {
    try {
      const value: unknown = JSON.parse(line)
      if (!isRecordObject(value)) return []
      const kind = TITLE_KINDS.find(known => known === value.type)
      const title = kind === undefined ? undefined : value[TITLE_FIELDS[kind]]
      return kind !== undefined && typeof title === 'string' ? [{ kind, title: title.replace(/\s+/g, ' ') }] : []
    } catch {
      return []
    }
  })
  for (const kind of TITLE_KINDS) {
    const latest = titles.filter(title => title.kind === kind).pop()
    if (latest !== undefined) return latest.title
  }
  return record.name
}

/** The pids among `pids` whose process is still running. */
async function runningPids($: EngineInterface, pids: readonly number[]): Promise<Set<number>> {
  if (pids.length === 0) return new Set()
  const listed = await $.process.run(['ps', '-o', 'pid=', '-p', pids.join(',')])
  return new Set(listed.stdout.split('\n').map(line => Number(line.trim())).filter(pid => pid > 0))
}

async function listPeerSessions($: EngineInterface): Promise<PeerSession[]> {
  const home = await $.env.get('HOME')
  if (home === undefined) throw new Error('HOME is not set')
  const ownId = await $.session.id()
  const ownCwd = await $.session.cwd()
  const directory = `${home}/${SESSIONS_DIR}`

  const files = (await $.fs.list(directory)).filter(entry => entry.name.endsWith('.json'))
  const records = (
    await Promise.all(
      files.map(file => $.fs.read(`${directory}/${file.name}`).then(parseSessionRecord).catch(() => null)),
    )
  ).filter((record): record is SessionRecord =>
    record !== null && record.kind === LOCAL_SESSION_KIND && record.sessionId !== ownId)
  const running = await runningPids($, records.map(record => record.pid))
  const now = await $.clock.now()

  const sessions = await Promise.all(
    records
      .filter(record => running.has(record.pid))
      .map(async (record): Promise<PeerSession> => ({
        name: record.name,
        title: await sessionTitle($, home, record).catch(() => record.name),
        state: peerState(record),
        elapsed: formatElapsed(now - record.statusUpdatedAt),
        otherFolder: record.cwd === ownCwd ? null : folderName(record.cwd),
        currentTask: await currentTask($, home, record.sessionId).catch(() => null),
      })),
  )
  return sessions.sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state))
}

async function refreshPeers($: EngineInterface): Promise<void> {
  const isPaneShown = (await $.ui.panes()).some(pane => pane.id === PANE && pane.isPlaced)
  if (!isPaneShown) return

  let found: Peers
  try {
    found = { sessions: await listPeerSessions($), error: null }
  } catch (error) {
    found = { sessions: [], error: String(error) }
  }
  await update($, peers, () => found)
}

type PaneLine = { key: string; text: string; style: 'title' | 'heading' | 'item' | 'gap' | 'more' }

/** The TODO list as pane lines, cut to `budget` rows with a count of what was left out. */
const todoLines = (list: TodoList, budget: number): PaneLine[] => {
  const lines: PaneLine[] = list.sections.flatMap((section, sectionIndex) => [
    { key: `gap-${sectionIndex}`, text: ' ', style: 'gap' as const },
    ...(section.heading === '' ? [] : [{ key: `heading-${sectionIndex}`, text: section.heading, style: 'heading' as const }]),
    ...section.items.map((item, itemIndex) => ({
      key: `item-${sectionIndex}-${itemIndex}`,
      text: `  ・${item}`,
      style: 'item' as const,
    })),
  ])
  if (lines.length <= budget) return lines
  const shown = lines.slice(0, Math.max(1, budget - 1))
  const hiddenItems = lines.slice(shown.length).filter(line => line.style === 'item').length
  return [...shown, { key: 'more', text: `  … ほか ${hiddenItems} 件`, style: 'more' }]
}

const isRoadmapStatus = (value: unknown): value is RoadmapStatus => ROADMAP_STATUSES.some(status => status === value)

/** The fields of a `~/.claude/tasks/<session id>/<id>.json` record the pane shows. */
const parseTaskRecord = (text: string): RoadmapStep | null => {
  const value: unknown = JSON.parse(text)
  if (!isRecordObject(value)) return null
  const { id, subject, activeForm, status } = value
  return typeof id === 'string' && typeof subject === 'string' && isRoadmapStatus(status)
    ? { id, subject, activeForm: typeof activeForm === 'string' ? activeForm : null, status }
    : null
}

/** A session's task list from disk, in the order the steps were made; none when it has no list. */
async function readTaskSteps($: EngineInterface, home: string, sessionId: string): Promise<RoadmapStep[]> {
  const directory = `${home}/${TASKS_DIR}/${sessionId}`
  if (!(await $.fs.exists(directory))) return []

  const files = (await $.fs.list(directory)).filter(entry => entry.name.endsWith('.json'))
  const steps = (
    await Promise.all(files.map(file => $.fs.read(`${directory}/${file.name}`).then(parseTaskRecord).catch(() => null)))
  ).filter((step): step is RoadmapStep => step !== null)
  return steps.sort((a, b) => Number(a.id) - Number(b.id))
}

/** What a session says it is doing now: its first in-progress step's activeForm, else that step's subject. */
async function currentTask($: EngineInterface, home: string, sessionId: string): Promise<string | null> {
  const active = (await readTaskSteps($, home, sessionId)).find(step => step.status === 'in_progress')
  return active === undefined ? null : active.activeForm ?? active.subject
}

/** Reads this session's task list from disk; on a failed read the pane keeps the list it has. */
async function refreshRoadmap($: EngineInterface): Promise<void> {
  try {
    const home = await $.env.get('HOME')
    if (home === undefined) return
    const steps = await readTaskSteps($, home, await $.session.id())
    await update($, roadmap, () => steps)
  } catch {
    // The pane then shows the roadmap as it was.
  }
}

/** The line under an in-progress step: its activeForm, unless that only repeats the subject. */
const activeDetail = (step: RoadmapStep): string | null =>
  step.status === 'in_progress' && step.activeForm !== null && step.activeForm !== step.subject ? step.activeForm : null

/** Rows the roadmap's steps take in the pane, with the detail line under the step in progress. */
const roadmapStepRows = (steps: readonly RoadmapStep[]): number =>
  steps.length + steps.filter(step => activeDetail(step) !== null).length

async function openPane($: EngineInterface): Promise<boolean> {
  const opened = await $.ui.open({ id: PANE, title: 'TODO / Claude', columns: PANE_COLUMNS })

  return opened.isPlaced
}

export const register: Register = on => {
  // Drawing may not write state, so what it decided lives in the module.
  let hasAutoOpened = false
  let handledOpenRequests = 0
  // The sidebar is wanted: shown while the terminal is wide, closed by the module while it is narrow.
  let wantsSidebar = false
  // Opened by `/kcrt` on a narrow terminal: kept up at any width until it is closed.
  let isPinned = false
  // The pane's last line, to see whether its bottom is cut off.
  let hostname = ''
  // Where the surface last seated the pane and how wide its body was, from its drawing.
  let paneSeat: { placement: 'dock' | 'inline'; bodyColumns: number } | undefined

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    hostname = (await $.process.run(['hostname', '-s'])).stdout.trim()
    await $.command.register({ name: 'kcrt', description: 'Show the sidebar of open TODO items, this session\'s task list and the other Claude sessions' })
    await refresh($)
    $.clock.every(REFRESH_MS, () => void refresh($))
    $.clock.every(PEERS_REFRESH_MS, () => void refreshPeers($))

    return started
  })

  on('command.run', { command: 'kcrt' }, async ($, e) => {
    await refresh($)
    await update($, isDismissed, () => false)

    // Narrow: open it now and keep it, since the person asked for it at this width.
    if (e.presentation.columns < SIDEBAR_MIN_COLUMNS) {
      isPinned = true
      const isPlaced = await openPane($)
      await refreshPeers($)
      return { text: isPlaced ? 'Sidebar opened.' : 'Sidebar is waiting for room.' }
    }

    // Wide: the drawing opens it and closes it again if the terminal narrows.
    isPinned = false
    await update($, openRequests, count => count + 1)

    return { text: 'Sidebar opens while the terminal is wide enough.' }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) {
      isPinned = false
      paneSeat = undefined
    }
    if (e.id === PANE && e.origin.kind === 'person') {
      wantsSidebar = false
      await update($, isDismissed, () => true)
    }

    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    await refresh($)

    return completed
  })

  // The task tools write the list to disk; read it again as soon as one has answered.
  on('tool.call', { tool: 'TaskCreate' }, async ($, e, next) => {
    const done = await next(e)
    await refreshRoadmap($)

    return done
  })

  on('tool.call', { tool: 'TaskUpdate' }, async ($, e, next) => {
    const done = await next(e)
    await refreshRoadmap($)

    return done
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // Sized before the band's own checks: the pane shows the task list and the peers with no TODO file too.
    const panes = await $.ui.panes()
    const isPaneOpen = panes.some(pane => pane.id === PANE)

    // Wanted on fullscreen, where the pane docks as a sidebar, and after each `/kcrt`.
    const requests = await read($, openRequests)
    if (requests > handledOpenRequests) {
      handledOpenRequests = requests
      wantsSidebar = true
    }
    if (e.viewport?.isFullscreen === true && !hasAutoOpened && !isQuietModel) {
      hasAutoOpened = true
      wantsSidebar = true
    }

    const isPaneShown = panes.some(pane => pane.id === PANE && pane.isPlaced)
    const columns = e.viewport?.columns ?? 0
    // Docked, the terminal is the transcript's column and the dock beside it. Inline (main screen, or
    // fullscreen below 110 columns) or waiting undrawn, the band spans the terminal.
    // Placed but not drawn yet, the dock's width is unknown: the pane's drawing redraws this.
    const terminalColumns = !isPaneShown
      ? columns
      : paneSeat === undefined
        ? undefined
        : paneSeat.placement === 'dock'
          ? e.props.bodyColumns + BAND_MARK_COLUMNS + paneSeat.bodyColumns + PANE_FRAME_COLUMNS
          : columns
    if (terminalColumns !== undefined) {
      if (isPaneOpen && !isPinned && terminalColumns < SIDEBAR_MIN_COLUMNS) {
        void $.ui.close({ id: PANE })
      } else if (!isPaneOpen && wantsSidebar && terminalColumns >= SIDEBAR_MIN_COLUMNS) {
        void openPane($)
      }
    }

    const list = await read($, todo)
    const isNarrow = columns < SIDEBAR_MIN_COLUMNS

    if (e.props.hasSurvey || list === null || (await read($, isDismissed)) || isPaneShown || isNarrow || isQuietModel) {
      return next(e)
    }

    const { Text } = $.ui.resolve(e)
    const isUrgent = list.file === 'URGENT_TODO.md' && list.total > 0

    return (
      <Text color={isUrgent ? 'warning' : undefined} dimColor={!isUrgent}>
        {list.file}: 未完了 {list.total} 件
      </Text>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    // The band decides from the seat: redraw it when the pane moves between dock and inline or is resized.
    const { placement, bodyColumns } = e.props
    if (paneSeat?.placement !== placement || paneSeat.bodyColumns !== bodyColumns) {
      paneSeat = { placement, bodyColumns }
      $.ui.invalidate('ui.render')
    }
    const list = await read($, todo)
    const peerList = await read($, peers)
    const steps = await read($, roadmap)

    // Each: the heading and its gap, then the steps or peers (or the line saying there are none).
    const roadmapRows = 2 + Math.max(1, roadmapStepRows(steps))
    // With a line under each peer that has a task in progress, and the hostname line.
    const peerSessions = peerList?.sessions ?? []
    const peerTaskRows = peerSessions.filter(session => session.currentTask !== null).length
    const peerRows = 2 + Math.max(1, peerSessions.length) + peerTaskRows + 1
    // The state and elapsed column is as wide as its widest entry, so the titles start in one column.
    const peerStateWidth = Math.max(0, ...peerSessions.map(session => displayWidth(peerStateText(session))))
    const peerTaskIndent = ' '.repeat(2 + peerStateWidth + 2)
    const paneRows = (e.viewport?.rows ?? 40) - INPUT_AREA_ROWS - PANE_RESERVED_ROWS
    const todoBudget = Math.max(MIN_TODO_ROWS, paneRows - roadmapRows - peerRows)
    const isUrgent = list !== null && list.file === 'URGENT_TODO.md' && list.total > 0
    const completedSteps = steps.filter(step => step.status === 'completed').length

    return (
      <Box flexDirection="column">
        {list === null ? (
          <Text dimColor>TODO ファイルが見つかりません</Text>
        ) : (
          <Box flexDirection="column">
            <Text bold color={isUrgent ? 'warning' : undefined}>
              {list.file} 未完了 {list.total} 件
            </Text>
            {list.total === 0 && <Text dimColor>未完了なし</Text>}
            {todoLines(list, todoBudget).map(line => (
              <Text key={line.key} bold={line.style === 'heading'} dimColor={line.style !== 'heading'} wrap="truncate-end">
                {line.text}
              </Text>
            ))}
          </Box>
        )}
        <Box flexDirection="column" marginTop={1}>
          <Text bold>
            いまの作業{steps.length === 0 ? '' : ` ${completedSteps}/${steps.length}`}
          </Text>
          {steps.length === 0 && <Text dimColor>  タスクなし</Text>}
          {steps.map(step => {
            const detail = activeDetail(step)
            const isActive = step.status === 'in_progress'
            return (
              <Box key={`step-${step.id}`} flexDirection="column">
                <Text bold={isActive} color={isActive ? 'success' : undefined} dimColor={step.status === 'completed'} wrap="truncate-end">
                  {'  '}
                  {ROADMAP_MARKS[step.status]} {step.subject}
                </Text>
                {detail !== null && (
                  <Text dimColor wrap="truncate-end">
                    {'      '}
                    {detail}
                  </Text>
                )}
              </Box>
            )
          })}
        </Box>
        <Box flexDirection="column" marginTop={1}>
          <Text bold>他の Claude</Text>
          {peerList === null && <Text dimColor>  取得中…</Text>}
          {peerList?.error != null && <Text color="error" wrap="truncate-end">  取得できません: {peerList.error}</Text>}
          {peerList !== null && peerList.error === null && peerList.sessions.length === 0 && (
            <Text dimColor>  ほかのセッションなし</Text>
          )}
          {peerList?.sessions.map(session => {
            const isWaiting = session.state === 'permission' || session.state === 'input'
            return (
              <Box key={`peer-${session.name}`} flexDirection="column">
                <Text wrap="truncate-end">
                  {'  '}
                  <Text bold={isWaiting} color={isWaiting ? 'warning' : session.state === 'busy' ? 'success' : undefined} dimColor={session.state === 'idle'}>
                    {padToWidth(peerStateText(session), peerStateWidth)}
                  </Text>
                  {'  '}
                  <Text dimColor={session.state === 'idle'}>
                    {session.title}
                    {session.otherFolder === null ? '' : ` (${session.otherFolder})`}
                  </Text>
                </Text>
                {session.currentTask !== null && (
                  <Text dimColor wrap="truncate-end">
                    {peerTaskIndent}
                    {ROADMAP_MARKS.in_progress} {session.currentTask}
                  </Text>
                )}
              </Box>
            )
          })}
        </Box>
        <Text dimColor wrap="truncate-end"> --- {hostname} --- </Text>
      </Box>
    )
  })
}
