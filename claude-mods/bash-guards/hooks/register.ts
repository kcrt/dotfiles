import type { EngineInterface, Register } from 'claude-code'

// In command position (start, after a separator, `(` or `$(`), so prose that mentions them does not count.
const COMMAND_START = String.raw`(?:^|[;&|(\n]\s*|\$\(\s*)`
const GIT_COMMIT = new RegExp(String.raw`${COMMAND_START}git\b(?:\s+-C\s+\S+)?\s+commit\b`)
const GH_PR_WRITE = new RegExp(String.raw`${COMMAND_START}gh\s+pr\s+(?:create|edit)\b`)
// A heredoc's body (`<<EOF` … `EOF`), which is data, not commands.
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g
// Stages files in the same command, so the index alone is not what gets committed.
const STAGES_IN_COMMAND = /\bgit\b(?:\s+-C\s+\S+)?\s+add\b|\bcommit\b[^|;&]*\s(?:-[a-zA-Z]*a[a-zA-Z]*|--all)\b/
const MESSAGE_FILE = /\scommit\b[^|;&]*\s(?:-F\s*|--file[=\s])(['"]?)([^\s'"]+)\1/

const ATTRIBUTION_LINES: readonly RegExp[] = [
  /Co-Authored-By:/i,
  /Claude-Session:/i,
  /claude\.ai\/code\/session_/i,
  /Generated with \[?Claude Code/i,
]

const SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'Anthropic API key', pattern: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'OpenAI API key', pattern: /sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/ },
  { name: 'AWS access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { name: 'GitLab token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'Slack webhook', pattern: /hooks\.slack\.com\/services\/T[A-Za-z0-9_]+\/B[A-Za-z0-9_]+\/[A-Za-z0-9_]+/ },
  { name: 'Stripe secret key', pattern: /\b[sr]k_live_[A-Za-z0-9]{20,}/ },
  { name: 'Hugging Face token', pattern: /\bhf_[A-Za-z0-9]{30,}/ },
  { name: 'private key', pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY( BLOCK)?-----/ },
]

// `timeout` in command position (start, after a separator or `$(`), not `uu-timeout` or `--timeout`.
const TIMEOUT_COMMAND = /(^|[;&|(`!]\s*|\$\(\s*|\n\s*)timeout(?=\s)/g

const MAX_UNTRACKED_BYTES = 1_000_000

type SecretHit = { where: string; name: string }

/** The directory a command works in: `git -C dir`, else a leading `cd dir &&`, else the session's (undefined). */
const commandDirectory = (command: string): string | undefined =>
  command.match(/\bgit\s+-C\s+(['"]?)([^\s'"]+)\1/)?.[2] ??
  command.match(/^\s*cd\s+(['"]?)([^\s'"&;]+)\1\s*&&/)?.[2]

/** `~` and `~/…` as the shell expands them; `$.process.run` takes its `cwd` literally. */
async function expandHome($: EngineInterface, path: string | undefined): Promise<string | undefined> {
  if (path === undefined || !/^~(\/|$)/.test(path)) return path
  const home = await $.env.get('HOME')
  return home === undefined ? path : `${home}${path.slice(1)}`
}

const findSecrets = (text: string, where: string): SecretHit[] =>
  SECRET_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(({ name }) => ({ where, name }))

/** Secrets on the `+` lines of a diff, each with the file it is in. */
const findSecretsInDiff = (diff: string): SecretHit[] => {
  const hits: SecretHit[] = []
  let file = '(unknown file)'
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.replace(/^\+\+\+ (b\/)?/, '')
    } else if (line.startsWith('+')) {
      hits.push(...findSecrets(line, file))
    }
  }
  return hits
}

const git = async ($: EngineInterface, cwd: string | undefined, args: readonly string[]): Promise<string> => {
  const ran = await $.process.run(['git', ...args], { cwd })
  return ran.exitCode === 0 ? ran.stdout : ''
}

const scanCommitForSecrets = async ($: EngineInterface, command: string): Promise<SecretHit[]> => {
  const cwd = await expandHome($, commandDirectory(command))
  const hits = findSecretsInDiff(await git($, cwd, ['diff', '--cached', '-U0', '--no-color']))

  if (STAGES_IN_COMMAND.test(command)) {
    hits.push(...findSecretsInDiff(await git($, cwd, ['diff', '-U0', '--no-color'])))
    const root = (await git($, cwd, ['rev-parse', '--show-toplevel'])).trim()
    const untracked = (await git($, cwd, ['ls-files', '-o', '--exclude-standard', '--full-name', '-z']))
      .split('\0')
      .filter(path => path !== '')
    for (const path of untracked) {
      const fullPath = `${root}/${path}`
      const stat = await $.fs.stat(fullPath).catch(() => null)
      if (stat === null || stat.size > MAX_UNTRACKED_BYTES) continue
      const text = await $.fs.read(fullPath).catch(() => '')
      hits.push(...findSecrets(text, path))
    }
  }
  return hits
}

const findAttribution = async ($: EngineInterface, command: string): Promise<string | undefined> => {
  const messageFile = command.match(MESSAGE_FILE)?.[2]
  const fileText = messageFile === undefined ? '' : await $.fs.read(messageFile).catch(() => '')
  const text = `${command}\n${fileText}`
  return ATTRIBUTION_LINES.find(pattern => pattern.test(text))?.source
}

export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const command = e.command.replace(TIMEOUT_COMMAND, '$1uu-timeout')
    // Which command runs is read without heredoc bodies; the message check reads them too (`git commit -F - <<EOF`).
    const commandsOnly = command.replace(HEREDOC, '')
    const isCommit = GIT_COMMIT.test(commandsOnly)

    if (isCommit || GH_PR_WRITE.test(commandsOnly)) {
      const attribution = await findAttribution($, command)
      if (attribution !== undefined) {
        return {
          deny: `${$.plugin.name}: the commit message or PR body has an attribution line (${attribution}). The user does not want Co-Authored-By, Claude-Session or similar lines; remove it and run again.`,
        }
      }
    }

    if (isCommit) {
      const hits = await scanCommitForSecrets($, command)
      if (hits.length > 0) {
        const listed = hits.map(hit => `${hit.where}: ${hit.name}`).join(', ')
        return {
          deny: `${$.plugin.name}: what would be committed looks like it holds an API key or secret (${listed}). Do not commit it; tell the user and ask how to proceed.`,
        }
      }
    }

    return next(command === e.command ? e : { ...e, command })
  }).catch(($, e, next) =>
    next.called ? next(e) : { deny: `${$.plugin.name}: its guard failed, so the command was not run.` },
  )
}
