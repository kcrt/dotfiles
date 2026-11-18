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
}

/** The local peer sessions, or why they could not be listed. */
export type Peers = { sessions: PeerSession[]; error: string | null }

declare module 'claude-code' {
  interface PluginState {
    'todo-band': {
      todo: Shaped<TodoList | null>
      isDismissed: boolean
      openRequests: number
      peers: Shaped<Peers | null>
    }
  }
}
