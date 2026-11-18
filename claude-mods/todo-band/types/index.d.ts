/** The open top-level items under one heading; `heading` is '' for items before any heading. */
export type TodoSection = { heading: string; items: string[] }

export type TodoList = { file: string; total: number; sections: TodoSection[] }

/** What another session is doing: waiting on a permission prompt or other input, working, or done. */
export type PeerState = 'permission' | 'input' | 'busy' | 'idle' | 'other'

/** Another local Claude Code session, from ~/.claude/sessions and its transcript's title. */
export type PeerSession = {
  name: string
  title: string
  state: PeerState
  /** How long it has been in `state`, as shown (`3分`). */
  elapsed: string
  /** The working folder's name when it is not this session's. */
  otherFolder: string | null
  /** Its in-progress task step (the step's activeForm, else its subject), from its task list. */
  currentTask: string | null
}

/** The local peer sessions, or why they could not be listed. */
export type Peers = { sessions: PeerSession[]; error: string | null }

export type RoadmapStatus = 'pending' | 'in_progress' | 'completed'

/** One step of this session's task list, as the task tools keep it in ~/.claude/tasks/<session id>/<id>.json. */
export type RoadmapStep = {
  id: string
  subject: string
  /** What is being done right now, shown under the step while it is in progress. */
  activeForm: string | null
  status: RoadmapStatus
}

declare module 'claude-code' {
  interface PluginState {
    'todo-band': {
      todo: Shaped<TodoList | null>
      isDismissed: boolean
      openRequests: number
      peers: Shaped<Peers | null>
      roadmap: Shaped<RoadmapStep[]>
    }
  }
}
