/**
 * At-Pet bridge for DeepSeek Harness.
 *
 * At-Pet (https://github.com/At-PetAdmin/At-Pet) is a desktop pet that animates
 * whichever coding agent is running. This Host plugin is the DeepSeek Harness
 * sender for it: one process, no hook scripts, no extra processes to manage.
 *
 * Three capabilities, all against At-Pet's local HTTP API (127.0.0.1:8765):
 *
 * 1. Activity mirroring — durable session events (`turn/start`, `tool/call`,
 *    `tool/result`, `turn/end`, session disposal) become At-Pet `POST /event`
 *    calls, so the pet thinks, digs, celebrates, and errors in step with the
 *    Harness. Reading the committed log instead of interception hooks keeps the
 *    mirror exact through retries, replays, and delegated subagents.
 * 2. Approval relay — the `approval/request` waterfall is claimed only while
 *    At-Pet answers `/health`; the pet window shows the command or files and the
 *    reason, and its decision is returned as the tool approval outcome. Any
 *    failure, timeout, or missing pet, and a call that the window cannot show in
 *    full, delegates to `next()`, leaving the normal Harness approval UI intact.
 * 3. Question relay — a single-question `user-questions/request` is offered to
 *    the pet bubble, whose selection becomes the tool answer.
 *
 * At-Pet 1.3.4+ authenticates every endpoint except `GET /health` with a bearer
 * token, so the plugin discovers its own agent token from the app's client store
 * (or an environment override) and attaches it only to loopback URLs.
 *
 * Events also carry the ordered-stream metadata that release requires —
 * `runId`, `sequence`, `eventId`, `occurredAt`, `turnStart` and `toolCallId` —
 * so retries, late deliveries and concurrent tools cannot roll the pet back to
 * an older turn.
 *
 * The plugin holds no durable state and writes no session events; unload removes
 * every listener and aborts in-flight polling.
 *
 * @module dsh-atpet
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { setMaxListeners } from 'node:events'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Documented defaults; every key can be overridden from `cordis.patch.yml`. */
export const DEFAULTS = Object.freeze({
  baseUrl: 'http://127.0.0.1:8765',
  agentApp: 'deepseek-harness',
  reportEvents: true,
  reportSubagents: true,
  includePromptText: true,
  bridgeApprovals: true,
  bridgeQuestions: true,
  requestTimeoutMs: 1200,
  healthTtlMs: 5000,
  pollIntervalMs: 250,
  approvalTimeoutMs: 120_000,
  questionTimeoutMs: 180_000,
  maxMessageChars: 160,
  credentialsPath: '',
})

/** At-Pet event token per committed `turn/end` reason; `null` stays quiet. */
const TURN_END_EVENTS = Object.freeze({
  completed: 'done',
  aborted: 'cancelled',
  blocked: 'cancelled',
  interrupted: 'cancelled',
  error: 'error',
  'max-tokens': 'done',
  forked: null,
})

const UNREACHABLE_REASONS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
])

/**
 * At-Pet cancels pending permission/question records after 10 minutes, so a
 * longer local wait would only poll a record that no longer exists.
 */
const MAX_PENDING_MS = 600_000

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function asString(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function asBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function asInteger(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

function normalizeBaseUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.toString().replace(/\/+$/, '')
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/** Store location relative to the platform data directory. */
const CREDENTIAL_STORE_PARTS = ['Ni-ShuWu', 'At-Pet', 'api-security', 'clients.json']

/** The registry key At-Pet normalizes this integration to (`deepseek-harness`). */
export function normalizeAgentKey(agentApp) {
  return String(agentApp ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Where the app keeps its client store; explicit overrides win. */
export function credentialStorePath(configured) {
  const explicit = asString(configured, '') || asString(process.env.AT_PET_CREDENTIALS, '')
  if (explicit !== '') return explicit
  if (process.platform === 'win32') {
    const localAppData = asString(process.env.LOCALAPPDATA, '') || join(homedir(), 'AppData', 'Local')
    return join(localAppData, ...CREDENTIAL_STORE_PARTS)
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', ...CREDENTIAL_STORE_PARTS)
  }
  const dataHome = asString(process.env.XDG_DATA_HOME, '')
  return join(dataHome !== '' ? dataHome : join(homedir(), '.local', 'share'), ...CREDENTIAL_STORE_PARTS)
}

/**
 * At-Pet only ever listens on loopback, and a bearer token must never travel
 * further than that. Anything else stays unauthenticated and therefore silent.
 */
export function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/**
 * Resolve this integration's bearer token.
 *
 * Precedence: an explicit `AT_PET_API_TOKEN`, then a per-agent
 * `AT_PET_API_TOKEN_<AGENTKEY>`, then the app's client store. The administrator
 * credential is never selected, and an unreadable store degrades to "no token"
 * — the plugin then backs off instead of retrying an unauthorized call.
 */
function createCredentials(settings) {
  const agentKey = normalizeAgentKey(settings.agentApp)
  const envName = `AT_PET_API_TOKEN_${agentKey.toUpperCase()}`
  let token
  let storeMtime = -1

  function fromEnvironment() {
    const explicit = asString(process.env.AT_PET_API_TOKEN, '')
    if (explicit !== '') return explicit
    return asString(process.env[envName], '')
  }

  function readStore(path) {
    let mtime
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      return ''
    }
    // Re-read only when the file changed: a rejected token is cleared by
    // `invalidate()`, which also resets the cached mtime.
    if (token !== undefined && mtime === storeMtime) return token
    storeMtime = mtime
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      // The store is `{ clients: [...] }`; a bare array is tolerated so a hand-
      // edited store still works instead of silently disabling the bridge.
      const clients = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.clients) ? parsed.clients : [])
      const match = clients.find((client) => normalizeAgentKey(client?.agentKey) === agentKey
        && client?.administrator !== true
        && typeof client?.token === 'string'
        && client.token.length >= 32)
      return typeof match?.token === 'string' ? match.token : ''
    } catch {
      return ''
    }
  }

  return {
    token() {
      if (token === undefined) {
        const envToken = fromEnvironment()
        token = envToken !== '' ? envToken : readStore(credentialStorePath(settings.credentialsPath))
      }
      return token
    },
    /** Forget the cached credential so the next call re-resolves it. */
    invalidate() {
      token = undefined
      storeMtime = -1
    },
  }
}


/**
 * Normalize the patch row's `config` object. Unknown keys are ignored and
 * malformed values fall back per key, because a broken bridge config must never
 * take the Harness down with it.
 */
function resolveConfig(raw) {
  const source = typeof raw === 'object' && raw !== null ? raw : {}
  return {
    baseUrl: normalizeBaseUrl(asString(source.baseUrl, DEFAULTS.baseUrl)) ?? DEFAULTS.baseUrl,
    agentApp: asString(source.agentApp, DEFAULTS.agentApp).slice(0, 64),
    reportEvents: asBoolean(source.reportEvents, DEFAULTS.reportEvents),
    reportSubagents: asBoolean(source.reportSubagents, DEFAULTS.reportSubagents),
    includePromptText: asBoolean(source.includePromptText, DEFAULTS.includePromptText),
    bridgeApprovals: asBoolean(source.bridgeApprovals, DEFAULTS.bridgeApprovals),
    bridgeQuestions: asBoolean(source.bridgeQuestions, DEFAULTS.bridgeQuestions),
    requestTimeoutMs: asInteger(source.requestTimeoutMs, DEFAULTS.requestTimeoutMs, 100, 30_000),
    healthTtlMs: asInteger(source.healthTtlMs, DEFAULTS.healthTtlMs, 250, 60_000),
    pollIntervalMs: asInteger(source.pollIntervalMs, DEFAULTS.pollIntervalMs, 100, 10_000),
    approvalTimeoutMs: asInteger(source.approvalTimeoutMs, DEFAULTS.approvalTimeoutMs, 5_000, MAX_PENDING_MS),
    questionTimeoutMs: asInteger(source.questionTimeoutMs, DEFAULTS.questionTimeoutMs, 5_000, MAX_PENDING_MS),
    maxMessageChars: asInteger(source.maxMessageChars, DEFAULTS.maxMessageChars, 16, 400),
    credentialsPath: asString(source.credentialsPath, DEFAULTS.credentialsPath),
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clip(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join(' ')
}

/** Prefer the user's own language for a localized reason, then the other one. */
function pickLocalized(value) {
  if (typeof value !== 'object' || value === null) return ''
  let locale = ''
  try {
    locale = (Intl.DateTimeFormat().resolvedOptions().locale || '').toLowerCase()
  } catch {
    locale = ''
  }
  const keys = locale.startsWith('zh') ? ['zh', 'en'] : ['en', 'zh']
  for (const key of keys) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  return ''
}

function errorMessage(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (typeof error === 'object' && error !== null && typeof error.message === 'string') return error.message
  return ''
}

// ---------------------------------------------------------------------------
// Text of a permission prompt
// ---------------------------------------------------------------------------

/**
 * At-Pet 1.4 shows the details of a request in a label of at most 444 x 140 px. It cuts
 * off what does not fit without a sign, and also makes the label too low for a text that
 * it has to wrap itself. Nobody should allow a command of which they saw only a part, so
 * the plugin breaks the lines and sends no more of them than fit.
 */
const PROMPT_LINES = 8
const PROMPT_WIDTH = 444

/** Characters by the most px that they take in the 9 pt interface fonts of Windows. */
const WIDTHS = [
  [6, /[ !"'(),\-./:;?IJ[\]fijlrstz{|}]/],
  [8, /[$*0-9BCEFKLPRSTXYZ_`a-eghknopquvxy]/],
  [12, /[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}\u3000-\u303F\uFF00-\uFF9F]/u],
  [13, /[!-~]/],
]
const OTHER_WIDTH = 17

/** Where a line can break: at blanks, and at Chinese and Japanese characters, but not before a closing mark. */
const TOKENS = /\s+|(?:[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}（《「『【“‘]|[^\s\p{sc=Han}\p{sc=Hira}\p{sc=Kana}（《「『【“‘，。、；：！？）》」』】”’…]+)[，。、；：！？）》」』】”’…]*|[，。、；：！？）》」』】”’…]+/gu

/** Good places to break a word that is longer than a line, such as a path or an address. */
const SEPARATORS = '\\/,;=&|'

/**
 * Characters that are invisible, or that change the order of the others. With them, a
 * command could look like a different one.
 */
const HIDDEN = /(?!\n)[\p{C}\p{Zl}\p{Zp}]|(?![ \u3000])\p{Zs}|[\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFE00-\uFE0F\uFFA0\u{E0100}-\u{E01EF}]/gu

function reveal(text) {
  return text.replace(/\r\n/g, '\n').replace(/\t/g, '    ')
    .replace(HIDDEN, (char) => `[U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`)
}

function widthOf(text) {
  let width = 0
  for (const char of text) width += WIDTHS.find(([, chars]) => chars.test(char))?.[0] ?? OTHER_WIDTH
  return width
}

/** Split a word that is longer than a line into pieces, behind a separator where possible. */
function splitWord(word) {
  const pieces = []
  let rest = [...word]
  while (widthOf(rest) > PROMPT_WIDTH) {
    let end = 1
    while (widthOf(rest.slice(0, end + 1)) <= PROMPT_WIDTH) end += 1
    const separator = rest.slice(0, end).findLastIndex((char) => SEPARATORS.includes(char)) + 1
    if (separator > end / 2) end = separator
    pieces.push(rest.slice(0, end).join(''))
    rest = rest.slice(end)
  }
  return [...pieces, rest.join('')]
}

/** Break a text into lines that fit into the pet's window. */
function wrap(text) {
  return text.split('\n').flatMap((paragraph) => {
    const lines = ['']
    for (const token of paragraph.match(TOKENS) ?? []) {
      for (const piece of splitWord(token)) {
        if (widthOf(lines.at(-1) + piece.trimEnd()) <= PROMPT_WIDTH) lines[lines.length - 1] += piece
        else lines.push(piece.trimStart())
      }
    }
    return lines.map((line) => line.trimEnd())
  })
}

/** The files that a patch names; the lines in between are their new content. */
function patchedFiles(patch) {
  if (typeof patch !== 'string') return ''
  return patch.split(/\r?\n/)
    .filter((line) => line.includes('***') && !/^\*\*\* (?:Begin Patch|End Patch|End of File)$/.test(line))
    .map((line) => line.replace(/^\*\*\* /, ''))
    .join('\n')
}

/** The part of a known tool's arguments that a person needs to see before they allow it. */
function subjectOf(name, args) {
  switch (name) {
    case 'bash':
    case 'pwsh':
      return args.command
    case 'run_code':
      return args.code
    case 'edit':
    case 'read':
    case 'read_image':
    case 'write':
      return args.file_path
    case 'apply_patch':
      return patchedFiles(args.input)
    default:
      return undefined
  }
}

/** The arguments of a committed call: JSON text, or the value itself for a call of a program. */
function argumentsOf(call) {
  if (typeof call.arguments !== 'string') return call.arguments
  try {
    return call.arguments === '' ? {} : JSON.parse(call.arguments)
  } catch {
    return call.arguments
  }
}

/** Describe a call by its command, program or files, and that of any other tool by all its arguments. */
function describeCall(name, args) {
  if (typeof args === 'string') return args
  if (typeof args !== 'object' || args === null) return JSON.stringify(args) ?? ''
  const subject = subjectOf(name, args)
  if (typeof subject === 'string' && subject.trim() !== '') return subject
  // Quotes keep a value with line breaks from looking like several arguments.
  const plain = (value) => (typeof value === 'string' && !/[\r\n]/.test(value) ? value : JSON.stringify(value))
  return Object.entries(args).map(([key, value]) => `${plain(key)}: ${plain(value)}`).join('\n')
}

/**
 * Put together what the pet shows: all of `facts`, and as much of the reason as fits.
 * Returns `undefined` if the facts are too long.
 */
function promptDetails(facts, reason) {
  // More characters than this cannot fit, however narrow they are.
  const most = PROMPT_LINES * PROMPT_WIDTH / 6
  const what = facts.map((fact) => reveal(fact).trim()).filter((fact) => fact !== '').join('\n')
  if (what.length > most) return undefined
  const shown = what === '' ? [] : wrap(what)
  const why = clip(reveal(reason), most)
  if (why === '') return shown.length > PROMPT_LINES ? undefined : shown.join('\n')
  if (shown.length >= PROMPT_LINES) return undefined
  // An empty line sets the reason apart, if there is room for it.
  if (shown.length > 0 && shown.length < PROMPT_LINES - 2) shown.push('')
  const lines = [...shown, ...wrap(why)]
  if (lines.length > PROMPT_LINES) {
    lines.length = PROMPT_LINES
    let last = lines.pop()
    while (widthOf(`${last}…`) > PROMPT_WIDTH) last = last.slice(0, -1)
    lines.push(`${last.trimEnd()}…`)
  }
  return lines.join('\n')
}

/** One-shot abortable delay; resolves `false` when the signal fires first. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    // Deliberately not unref'd: a pending wait for the user is real work, and an
    // unref'd timer would let a standalone process exit before it settles.
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function combineSignals(signals) {
  const live = signals.filter((signal) => signal instanceof AbortSignal)
  if (live.length === 0) return undefined
  if (live.length === 1) return live[0]
  const controller = new AbortController()
  const abort = (event) => {
    controller.abort(event?.target?.reason)
    for (const signal of live) signal.removeEventListener('abort', abort)
  }
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener('abort', abort, { once: true })
  }
  return controller.signal
}

// ---------------------------------------------------------------------------
// At-Pet HTTP client
// ---------------------------------------------------------------------------

/**
 * Minimal JSON client for At-Pet's local API. `node:http` is used instead of
 * `fetch` so the bridge works on every supported Host runtime and keeps the
 * connection lifecycle (and its timeouts) under our control. `auth` is `null`
 * for non-loopback targets, which keeps the token off the wire entirely.
 */
function createClient(config, auth) {
  const base = new URL(config.baseUrl)
  const transport = base.protocol === 'https:' ? httpsRequest : httpRequest
  const basePath = base.pathname.replace(/\/+$/, '')

  function call(method, path, body, options = {}) {
    const { timeoutMs = config.requestTimeoutMs, signal, auth: useAuth = true } = options
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('aborted'))
        return
      }
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
      const headers = { accept: 'application/json', connection: 'close' }
      // `/health` is the only public endpoint; everything else needs the bearer
      // token At-Pet 1.3.4+ issues to this integration.
      if (useAuth) {
        const token = auth?.token() ?? ''
        if (token !== '') headers.authorization = `Bearer ${token}`
      }
      if (payload !== undefined) {
        headers['content-type'] = 'application/json'
        headers['content-length'] = String(payload.length)
      }
      const request = transport({
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port === '' ? undefined : base.port,
        method,
        path: `${basePath}${path}`,
        headers,
      }, (response) => {
        const chunks = []
        let bytes = 0
        response.on('data', (chunk) => {
          bytes += chunk.length
          if (bytes <= 4 * 1024 * 1024) chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json
          if (text !== '') {
            try {
              json = JSON.parse(text)
            } catch {
              json = undefined
            }
          }
          resolve({ status: response.statusCode ?? 0, json, text })
        })
      })
      const timer = setTimeout(() => {
        request.destroy(Object.assign(new Error(`${method} ${path} timed out`), { code: 'ETIMEDOUT' }))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      request.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      request.on('close', () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      })
      function onAbort() {
        request.destroy(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }

  return { call }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Register the At-Pet bridge on this plugin's context.
 *
 * @param ctx - the plugin context; every listener registered here is disposed
 *   with it.
 * @param config - the patch row's `config` object.
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config)
  const base = new URL(settings.baseUrl)
  const loopback = isLoopbackHost(base.hostname)
  const credentials = createCredentials(settings)
  const client = createClient(settings, loopback ? credentials : null)
  const lifetime = new AbortController()
  // Every approval/question adds a listener to this signal; keep Node quiet.
  setMaxListeners(0, lifetime.signal)
  ctx.effect(() => () => lifetime.abort(), 'dsh-atpet: abort in-flight requests')

  const log = (level, message) => {
    try {
      const logger = ctx.logger
      if (typeof logger?.[level] === 'function') logger[level](message)
      else if (typeof logger?.info === 'function') logger.info(message)
    } catch {
      // A logging quirk must never break the bridge.
    }
  }

  // Credential and quota problems repeat on every turn; say each one once.
  const warned = new Set()
  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    log('warn', message)
  }

  if (!loopback) {
    warnOnce('non-loopback', `dsh-atpet: refusing to bridge ${settings.baseUrl}: At-Pet's API must stay on loopback because its bearer token never leaves the host`)
  }

  let reachable
  let reachableAt = 0
  let authenticationRequired = false

  function setReachable(next) {
    if (reachable === next) return
    const known = reachable !== undefined
    reachable = next
    if (next) {
      log('info', `dsh-atpet: connected to At-Pet at ${settings.baseUrl}`)
    } else if (known) {
      log('info', `dsh-atpet: At-Pet stopped answering at ${settings.baseUrl}; pet updates are paused`)
    } else {
      log('info', `dsh-atpet: At-Pet is not answering at ${settings.baseUrl} yet; waiting for it to start`)
    }
  }

  /** Cached reachability probe; a stopped pet costs one connect attempt per TTL. */
  async function isReachable() {
    if (!loopback) return false
    const now = Date.now()
    if (now - reachableAt < settings.healthTtlMs) return reachable === true
    let ok = false
    try {
      // `/health` is public, so the probe must not carry a credential.
      const response = await client.call('GET', '/health', undefined, {
        auth: false,
        timeoutMs: Math.min(settings.requestTimeoutMs, 1000),
        signal: lifetime.signal,
      })
      authenticationRequired = response.json?.authenticationRequired === true
      ok = response.status === 200 && response.json?.ok === true
      if (ok && authenticationRequired && credentials.token() === '') {
        warnOnce('credentials-missing', 'dsh-atpet: At-Pet requires authentication but no deepseekharness token was found; start the updated At-Pet once (it creates the credential store) or set AT_PET_API_TOKEN_DEEPSEEKHARNESS. Approval and question prompts fall back to the Harness UI.')
        ok = false
      }
    } catch {
      ok = false
    }
    reachableAt = Date.now()
    setReachable(ok)
    return ok
  }

  function describeSession(session) {
    const header = session?.header ?? {}
    const id = typeof header.id === 'string' ? header.id : ''
    // Only `origin` marks a subagent. A side conversation (dsh 0.3) or an old fork
    // names a parent as well, but the user talks to it like to any other session.
    const isSubagent = header.origin === 'subagent'
    const parent = isSubagent && typeof header.parentSession === 'string' ? header.parentSession : ''
    let model = ''
    try {
      const context = typeof session?.requestContext === 'function' ? session.requestContext() : undefined
      if (typeof context?.model === 'string') model = context.model
    } catch {
      model = ''
    }
    return { id, parent, model, isSubagent }
  }

  // --- Ordered event stream ------------------------------------------------

  const TERMINAL_EVENTS = new Set(['done', 'cancelled', 'error'])
  const MAX_RUN_STATES = 512
  const runStates = new Map()
  ctx.effect(() => () => runStates.clear(), 'dsh-atpet: drop run state')

  /**
   * Allocate the ordering metadata At-Pet 1.3.4+ requires.
   *
   * Ordering is scoped to session + run and must be consistent: once a session
   * sends a `runId`/sequence pair it cannot fall back to unordered events, so
   * every event of a run carries both, and a closed run never reopens. Returns
   * `undefined` for an event the server would discard anyway, and `null` for a
   * session that never had a run to order against.
   */
  function nextOrdering(sessionId, turn, { sessionEnd = false, terminal = false } = {}) {
    let state = runStates.get(sessionId)
    if (sessionEnd) {
      if (state === undefined) return null
      const sequence = state.sequence
      state.sequence += 1
      return { runId: state.runId, sequence, eventId: `${sessionId}:${state.runId}:${sequence}`, turnStart: false }
    }
    // Stay on the session's current run while the turn is unchanged: a duplicate
    // terminal derives a new run id, and a later event for the same turn must not
    // fall back to the retired `dsh-<turn>` id and reopen it.
    const runId = state !== undefined && state.turn === turn ? state.runId : `dsh-${turn}`
    if (state === undefined || state.runId !== runId) {
      if (runStates.size >= MAX_RUN_STATES) {
        const oldest = runStates.keys().next()
        if (!oldest.done) runStates.delete(oldest.value)
      }
      state = { runId, turn, sequence: 0, closed: false, started: false }
      runStates.set(sessionId, state)
    }
    // A completed turn rejects late work events; only the next explicit turn
    // start may resume the session, and that arrives with a different run id.
    // A second terminal event for the same run is not late work: start a derived
    // run so the pet still learns how the turn ended instead of staying stuck.
    if (state.closed) {
      if (!terminal) return undefined
      const repeats = (state.repeats ?? 0) + 1
      state = { runId: `${state.runId}~${repeats}`, turn, sequence: 0, closed: false, started: false, repeats }
      runStates.set(sessionId, state)
    }
    const sequence = state.sequence
    state.sequence += 1
    const turnStart = !state.started
    state.started = true
    if (terminal) state.closed = true
    // `state.runId` may differ from the freshly computed id when a duplicate
    // terminal opened a derived run; the event must carry the run it belongs to.
    const currentRunId = state.runId
    return { runId: currentRunId, sequence, eventId: `${sessionId}:${currentRunId}:${sequence}`, turnStart }
  }

  /**
   * Fire one At-Pet event for `session`. Failures are swallowed on purpose: the
   * pet is a peripheral, so an unreachable pet must never surface as a Harness
   * error or delay a tool call.
   */
  function report(session, event, message, details = {}) {
    if (!settings.reportEvents || !loopback) return
    const info = describeSession(session)
    if (info.id === '') return
    if (info.isSubagent && !settings.reportSubagents) return
    const terminal = TERMINAL_EVENTS.has(event)
    const sessionEnd = details.sessionEnd === true
    const known = runStates.get(info.id)
    const turn = Number.isSafeInteger(details.turn)
      ? details.turn
      : (known !== undefined ? known.turn : 0)
    const order = nextOrdering(info.id, turn, { sessionEnd, terminal })
    if (order === undefined) return
    const body = {
      sessionId: info.id,
      agentApp: settings.agentApp,
      event,
      model: info.model,
      isSubagent: info.isSubagent,
    }
    if (info.parent !== '') body.parentSessionId = info.parent
    const text = clip(message, settings.maxMessageChars)
    if (text !== '') body.message = text
    const toolCallId = typeof details.toolCallId === 'string' ? details.toolCallId : ''
    if (toolCallId !== '') body.toolCallId = toolCallId
    if (order !== null) {
      body.runId = order.runId
      body.sequence = order.sequence
      body.eventId = order.eventId
      body.occurredAt = new Date().toISOString()
      if (order.turnStart) body.turnStart = true
    }
    enqueueEvent(info.id, body)
  }

  /**
   * Send one `/event` after every earlier event of the same session settled.
   *
   * At-Pet renders whatever arrives last, so two concurrent POSTs could swap
   * `tool_end` and `done` and leave the pet celebrating a tool it is still
   * digging, or resurrect a session a terminal event already closed. One queue
   * per session (not one global queue) keeps ordering without serializing
   * independent sessions behind each other.
   */
  const sendQueues = new Map()
  ctx.effect(() => () => sendQueues.clear(), 'dsh-atpet: drop queued event sends')

  // A rejected credential pauses reporting instead of retrying every event;
  // the pause lifts as soon as the resolved token changes.
  let blockedToken = null

  function enqueueEvent(sessionId, body) {
    const previous = sendQueues.get(sessionId) ?? Promise.resolve()
    const next = previous.then(async () => {
      if (lifetime.signal.aborted) return
      if (blockedToken !== null && credentials.token() === blockedToken) return
      try {
        const response = await client.call('POST', '/event', body, { signal: lifetime.signal })
        if (response.status === 401 || response.status === 403) {
          // The stored token may have been rotated; re-read it next time.
          blockedToken = credentials.token()
          credentials.invalidate()
          warnOnce('event-auth', `dsh-atpet: At-Pet rejected the bridge credential (${response.status}); pet updates are paused until the credential is fixed`)
        } else if (response.status === 429) {
          warnOnce('event-quota', 'dsh-atpet: At-Pet is limiting the bridge (429); some pet updates were dropped')
        }
      } catch {
        // Peripheral traffic: never surface a network error.
      }
    }, () => undefined)
    sendQueues.set(sessionId, next)
    void next.then(() => {
      if (sendQueues.get(sessionId) === next) sendQueues.delete(sessionId)
    })
  }

  // --- Open tool calls ------------------------------------------------------

  /**
   * Calls that have started and not settled, by session and call id: an approval names its
   * call only by the id. The committed arguments are exactly what the Harness runs.
   */
  const openCalls = new Map()
  ctx.effect(() => () => openCalls.clear(), 'dsh-atpet: drop open calls')

  function trackCalls(session, event) {
    const id = session?.header?.id
    const data = event?.data
    const calls = openCalls.get(id) ?? new Map()
    // Two open calls with the same id cannot be told apart, so neither is shown.
    const open = (callId) => openCalls.set(id, calls.set(callId, calls.has(callId) ? undefined : data))
    switch (event?.type) {
      case 'tool/call':
        open(data?.callId)
        break
      case 'tool/result':
        calls.delete(data?.message?.toolCallId)
        break
      // The calls that a program (`run_code`) makes.
      case 'tool/ptc-dispatch-start':
        open(data?.subCallId)
        break
      case 'tool/ptc-dispatch':
        calls.delete(data?.subCallId)
        break
      case 'turn/end':
        openCalls.delete(id)
        break
      default:
        break
    }
  }

  // --- Activity mirroring ---------------------------------------------------

  ctx.on('session/event', (session, event) => {
    if (lifetime.signal.aborted) return
    trackCalls(session, event)
    const turn = Number.isSafeInteger(event?.data?.turn) ? event.data.turn : undefined
    switch (event?.type) {
      case 'turn/start':
        report(session, 'thinking', '', { turn })
        break
      case 'user/message': {
        const source = event.data?.source
        const header = session?.header
        // Since dsh 0.3 a subagent gets its task as a message from its parent, after a
        // block that names the sender.
        const isTask = source?.kind === 'agent-message' && header?.origin === 'subagent'
          && source.senderSessionId === header.parentSession
        if (typeof source?.kind === 'string' && source.kind !== 'user' && !isTask) break
        const content = event.data?.content
        const text = textOfContent(isTask && Array.isArray(content) ? content.slice(1) : content)
        report(session, 'user_prompt_submit', settings.includePromptText ? text : '', { turn })
        break
      }
      case 'tool/call':
        report(session, 'tool_start', event.data?.name, { turn, toolCallId: event.data?.callId })
        break
      case 'tool/result':
        // A failed tool call is not a failed turn: keep the pet in its work pose
        // instead of firing At-Pet's terminal `error` animation.
        report(session, 'tool_end', '', { turn, toolCallId: event.data?.message?.toolCallId })
        break
      case 'turn/end': {
        const reason = event.data?.reason
        const kind = typeof reason?.kind === 'string' ? reason.kind : ''
        if (!Object.prototype.hasOwnProperty.call(TURN_END_EVENTS, kind)) break
        const token = TURN_END_EVENTS[kind]
        if (token === null) break
        report(session, token, token === 'error' ? errorMessage(reason?.error) : '', { turn })
        break
      }
      default:
        break
    }
  })

  ctx.on('session/disposed', (session) => {
    if (lifetime.signal.aborted) return
    report(session, 'session_end', '', { sessionEnd: true })
    const id = describeSession(session).id
    if (id !== '') runStates.delete(id)
    openCalls.delete(id)
  })

  // --- Approval and question relay -----------------------------------------

  /** Poll At-Pet until the pending request reaches a final state. */
  async function waitForOutcome(kind, requestId, timeoutMs, signal) {
    const deadline = Date.now() + timeoutMs
    const path = `/${kind}/${encodeURIComponent(requestId)}`
    const combined = combineSignals([signal, lifetime.signal])
    while (Date.now() < deadline) {
      if (combined?.aborted) return { outcome: 'aborted' }
      const wait = Math.min(settings.pollIntervalMs, Math.max(0, deadline - Date.now()))
      if (!(await sleep(wait, combined))) return { outcome: 'aborted' }
      let response
      try {
        response = await client.call('GET', path, undefined, {
          timeoutMs: settings.requestTimeoutMs,
          signal: combined,
        })
      } catch (error) {
        if (combined?.aborted) return { outcome: 'aborted' }
        if (UNREACHABLE_REASONS.has(error?.code)) return { outcome: 'unreachable' }
        continue
      }
      if (response.status === 404) return { outcome: 'gone' }
      if (response.status === 401 || response.status === 403) {
        credentials.invalidate()
        return { outcome: 'unauthorized' }
      }
      if (response.status === 429) return { outcome: 'throttled' }
      const status = response.json?.status
      if (typeof status === 'string' && status !== 'pending') {
        const answer = typeof response.json?.answer === 'string' ? response.json.answer : ''
        return { outcome: 'settled', status, answer }
      }
    }
    return { outcome: 'timeout' }
  }

  function forget(kind, requestId) {
    client.call('DELETE', `/${kind}/${encodeURIComponent(requestId)}`, undefined, {
      timeoutMs: settings.requestTimeoutMs,
    }).catch(() => {})
  }

  /**
   * Offer one prompt to the pet and wait for it. Returns `undefined` whenever
   * the pet cannot take the request, which tells the caller to delegate.
   */
  async function askPet(kind, body, timeoutMs, signal) {
    if (!(await isReachable())) return undefined
    let created
    try {
      created = await client.call('POST', `/${kind}`, body, {
        timeoutMs: settings.requestTimeoutMs,
        signal: combineSignals([signal, lifetime.signal]),
      })
    } catch {
      return undefined
    }
    if (created.status === 401 || created.status === 403) {
      credentials.invalidate()
      return undefined
    }
    if (created.status === 429) return undefined
    const requestId = typeof created.json?.requestId === 'string' ? created.json.requestId : ''
    if (created.status !== 202 || requestId === '') return undefined
    const done = await waitForOutcome(kind, requestId, timeoutMs, signal)
    if (done.outcome !== 'settled') forget(kind, requestId)
    return done
  }

  /** The folder in which a call runs, or `''` if the Harness does not tell. */
  function folderOf(session, workdir) {
    try {
      const directories = ctx.get('workingDirectory')
      // Since dsh 0.3 a session can work on another computer.
      const host = directories.host?.(session)
      return host === undefined ? resolve(directories.get(session), workdir) : `${workdir || host.cwd} (${host.id})`
    } catch {
      return workdir
    }
  }

  /** What the pet shows for an approval, or `undefined` if it cannot show the call in full. */
  function describeApproval(request, sessionId, toolName) {
    const reason = pickLocalized(request.displayReason) || asString(request.reason, '')
    // Another plugin may ask without a call; its reason is then all there is.
    if (request.callId === undefined) return promptDetails([], reason)
    const call = openCalls.get(sessionId)?.get(request.callId)
    if (call?.name !== toolName) return undefined
    const args = argumentsOf(call)
    const isShell = toolName === 'bash' || toolName === 'pwsh'
    const folder = folderOf(request.agent.session, isShell ? asString(args?.workdir, '') : '')
    return promptDetails([
      describeCall(toolName, args),
      folder === '' ? '' : pickLocalized({ en: `Working folder: ${folder}`, zh: `工作目录：${folder}` }),
    ], reason)
  }

  ctx.on('approval/request', async (request, next) => {
    if (!settings.bridgeApprovals) return next()
    const sessionId = typeof request?.agent?.id === 'string' ? request.agent.id : ''
    if (sessionId === '') return next()
    const toolName = asString(request.toolName, 'tool')
    const description = describeApproval(request, sessionId, toolName)
    if (description === undefined) {
      // The Harness shows the whole call. Until the user decides there, the pet says so.
      report(request.agent.session, 'permission_requested', pickLocalized({
        en: 'This request cannot be shown here in full. Please decide in DeepSeek Harness.',
        zh: '此请求无法在这里完整显示，请在 DeepSeek Harness 中确认。',
      }))
      const outcome = await next()
      if (outcome === 'allowed-once') report(request.agent.session, 'permission_approved', '')
      return outcome
    }
    const done = await askPet('permission', {
      sessionId,
      agentApp: settings.agentApp,
      toolName,
      title: `${settings.agentApp} · ${toolName}`,
      description,
    }, settings.approvalTimeoutMs, request.signal)
    if (done === undefined) return next()
    if (done.outcome === 'settled') {
      if (done.status === 'allowed_once') return 'allowed-once'
      if (done.status === 'denied') return 'rejected'
    }
    if (done.outcome === 'aborted' && request.signal?.aborted) return 'cancelled'
    // Timeout, dismissal, or an unreachable pet: hand the decision back to the
    // Harness answerers so the user still sees an approval prompt.
    return next()
  })

  ctx.on('user-questions/request', async (request, next) => {
    if (!settings.bridgeQuestions) return next()
    const items = Array.isArray(request?.questions) ? request.questions : []
    if (items.length !== 1) return next()
    const item = items[0]
    if (typeof item?.question !== 'string' || item.question.trim() === '') return next()
    // Left in the Harness: a plan review or permission, which drives its own buttons
    // (`intent`), a notice with a longer text such as the one about computer use in
    // dsh 0.3 (`detail`), and a question with several answers, as the pet offers one.
    if (item.intent !== undefined || item.detail !== undefined || item.multiSelect === true) return next()
    const labels = (Array.isArray(item.options) ? item.options : [])
      .map((option) => (typeof option?.label === 'string' ? option.label.trim() : ''))
      .filter((label) => label !== '')
      .slice(0, 20)
    const agent = request.agent ?? ctx.get('agents')?.currentInitiator?.()
    const sessionId = typeof agent?.id === 'string' ? agent.id : ''
    const body = { agentApp: settings.agentApp, question: clip(item.question, 2000), sessionId }
    const header = asString(item.header, '')
    if (header !== '') body.header = header
    if (labels.length > 0) body.choices = labels
    const done = await askPet('question', body, settings.questionTimeoutMs, request.signal)
    if (done === undefined) return next()
    if (done.outcome === 'settled' && done.answer.trim() !== '') {
      const answer = done.answer.trim()
      const selected = labels.includes(answer) ? [answer] : []
      return { answers: [selected.length > 0 ? { id: item.id, selected } : { id: item.id, selected: [], custom: answer }] }
    }
    // The Harness withdrew the question: the turn was stopped, or the waiting time of
    // a timed question is over. An empty answer would count as "skipped by the user",
    // and a timed question could then no longer be answered in the Harness.
    if (done.outcome === 'aborted') request.signal?.throwIfAborted()
    return next()
  })
}
