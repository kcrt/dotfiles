import type { EngineInterface, Register } from 'claude-code'

const WAIT_BEFORE_NOTIFY_MS = 15 * 60_000
const POLL_MS = 60_000
// Each running Claude Code writes `<pid>.json` here, with its status and what it waits for.
// Read instead of hooking the prompts, since classic.PermissionRequest can be passed over by a plugin ahead of this one.
const SESSIONS_DIR = '.claude/sessions'
const WAITING_LABELS: Record<string, string> = {
  'permission prompt': '許可の確認',
  'input needed': '質問',
}

/** The fields of this session's `<pid>.json` record that the check reads. */
type WaitingRecord = { status: string; statusUpdatedAt: number; waitingFor: string | undefined }

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const parseRecord = (text: string, sessionId: string): WaitingRecord | null => {
  const value: unknown = JSON.parse(text)
  if (!isRecordObject(value) || value.sessionId !== sessionId) return null
  const { status, statusUpdatedAt, waitingFor } = value
  return typeof status === 'string' && typeof statusUpdatedAt === 'number'
    ? { status, statusUpdatedAt, waitingFor: typeof waitingFor === 'string' ? waitingFor : undefined }
    : null
}

// The record's path once found, and the wait already notified (its statusUpdatedAt), so each wait notifies once.
let ownRecordPath: string | undefined
let notifiedWaitStartedAt: number | undefined

async function readOwnRecord($: EngineInterface): Promise<WaitingRecord | null> {
  const sessionId = await $.session.id()
  if (ownRecordPath !== undefined) {
    const record = await $.fs.read(ownRecordPath).then(text => parseRecord(text, sessionId)).catch(() => null)
    if (record !== null) return record
  }
  const home = await $.env.get('HOME')
  if (home === undefined) return null
  const directory = `${home}/${SESSIONS_DIR}`
  for (const entry of await $.fs.list(directory)) {
    if (!entry.name.endsWith('.json')) continue
    const path = `${directory}/${entry.name}`
    const record = await $.fs.read(path).then(text => parseRecord(text, sessionId)).catch(() => null)
    if (record !== null) {
      ownRecordPath = path
      return record
    }
  }
  return null
}

async function notifyIfWaitedLong($: EngineInterface): Promise<void> {
  const record = await readOwnRecord($)
  if (record === null || record.status !== 'waiting') return
  const waitedMs = (await $.clock.now()) - record.statusUpdatedAt
  if (waitedMs < WAIT_BEFORE_NOTIFY_MS || notifiedWaitStartedAt === record.statusUpdatedAt) return

  notifiedWaitStartedAt = record.statusUpdatedAt
  const what = WAITING_LABELS[record.waitingFor ?? ''] ?? '確認'
  const minutes = Math.floor(waitedMs / 60_000)
  await $.ui.notify(`${what}が ${minutes} 分間、返事を待っています`, { title: 'Claude Code' })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    $.clock.every(POLL_MS, () => void notifyIfWaitedLong($).catch(() => undefined))

    return started
  })
}
