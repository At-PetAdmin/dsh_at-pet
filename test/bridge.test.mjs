/**
 * Behavioural tests for the At-Pet bridge plugin.
 *
 * A stub At-Pet server implements the subset of the local HTTP API the plugin
 * uses, so the plugin is exercised through real sockets instead of mocks:
 * `GET /health`, `POST /event`, `POST|GET|DELETE /permission[/:id]`, and
 * `POST|GET|DELETE /question[/:id]`.
 *
 * The stub can also require a bearer token and reject `/event` or
 * `/permission` on demand, so the At-Pet 1.3.4-beta1 wire contract
 * (`.scratch/atpet-v134-contract.md`) is exercised through real sockets too.
 *
 * Run with: node --test "test/*.test.mjs"
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'

import { DEFAULTS, apply } from '../index.js'

/**
 * Temporary credential stores; removed when the suite finishes. `os.tmpdir()`
 * is preferred, but sandboxed hosts can deny writes there, so the test folder
 * is the fallback.
 */
function makeTempRoot() {
  for (const base of [tmpdir(), import.meta.dirname]) {
    try {
      return mkdtempSync(join(base, 'dsh-atpet-test-'))
    } catch {
      // Try the next writable base.
    }
  }
  throw new Error('no writable directory for the credential store fixtures')
}

const tempRoot = makeTempRoot()

// ---------------------------------------------------------------------------
// Stub At-Pet
// ---------------------------------------------------------------------------

function createPetStub() {
  const state = {
    requests: [],
    events: [],
    permissions: new Map(),
    questions: new Map(),
    permissionDecision: 'allowed_once',
    questionAnswer: '',
    failHealth: false,
    holdsPermission: false,
    // At-Pet 1.3.4-beta1 switches; the defaults keep the legacy permissive stub.
    requireAuth: false,
    validTokens: new Set(),
    // Forced response status for a route, e.g. 401 for `/event`.
    eventStatus: null,
    permissionStatus: null,
    unauthorized: 0,
  }
  let nextId = 0

  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const body = text === '' ? undefined : JSON.parse(text)
      const url = new URL(request.url, 'http://127.0.0.1')
      state.requests.push({
        method: request.method,
        path: url.pathname,
        headers: { ...request.headers },
        body,
      })

      const send = (status, json) => {
        const payload = Buffer.from(JSON.stringify(json), 'utf8')
        response.writeHead(status, { 'content-type': 'application/json', 'content-length': payload.length })
        response.end(payload)
      }

      if (request.method === 'GET' && url.pathname === '/health') {
        // /health stays public in every At-Pet release.
        if (state.failHealth) send(500, { ok: false })
        else if (state.requireAuth) send(200, { ok: true, authenticationRequired: true })
        else send(200, { ok: true })
        return
      }

      // 1.3.4+ answers every other endpoint without a valid token with 401.
      const authorization = request.headers.authorization
      const bearer = typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : ''
      if (state.requireAuth && !state.validTokens.has(bearer)) {
        state.unauthorized += 1
        send(401, { error: 'unauthorized' })
        return
      }

      if (request.method === 'POST' && url.pathname === '/event') {
        if (state.eventStatus !== null) {
          send(state.eventStatus, { error: 'event rejected' })
          return
        }
        state.events.push(body)
        send(202, { accepted: true })
        return
      }
      if (request.method === 'POST' && url.pathname === '/permission') {
        if (state.permissionStatus !== null) {
          send(state.permissionStatus, { error: 'permission rejected' })
          return
        }
        const requestId = `perm-${++nextId}`
        state.permissions.set(requestId, { status: 'pending', body })
        send(202, { accepted: true, requestId, status: 'pending' })
        return
      }
      if (request.method === 'POST' && url.pathname === '/question') {
        const requestId = `q-${++nextId}`
        state.questions.set(requestId, { status: 'pending', body })
        send(202, { accepted: true, requestId, status: 'pending' })
        return
      }
      const permission = url.pathname.match(/^\/permission\/(.+)$/)
      if (permission) {
        const requestId = decodeURIComponent(permission[1])
        const entry = state.permissions.get(requestId)
        if (!entry) {
          send(404, { error: 'permission request not found' })
          return
        }
        if (request.method === 'GET') {
          const status = state.holdsPermission ? 'pending' : state.permissionDecision
          if (status !== 'pending') state.permissions.delete(requestId)
          send(200, { requestId, status })
          return
        }
        if (request.method === 'DELETE') {
          state.permissions.delete(requestId)
          send(202, { cancelled: true })
          return
        }
      }
      const question = url.pathname.match(/^\/question\/(.+)$/)
      if (question) {
        const requestId = decodeURIComponent(question[1])
        const entry = state.questions.get(requestId)
        if (!entry) {
          send(404, { error: 'question request not found' })
          return
        }
        if (request.method === 'GET') {
          const answered = state.questionAnswer !== ''
          if (answered) state.questions.delete(requestId)
          send(200, answered
            ? { requestId, status: 'answered', answer: state.questionAnswer }
            : { requestId, status: 'pending' })
          return
        }
        if (request.method === 'DELETE') {
          state.questions.delete(requestId)
          send(202, { cancelled: true })
          return
        }
      }
      send(404, { error: 'not found' })
    })
  })

  return {
    state,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${server.address().port}`
    },
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
    get events() {
      return state.events
    },
    async waitFor(predicate, description = 'condition') {
      const deadline = Date.now() + 4000
      while (Date.now() < deadline) {
        if (predicate()) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error(`timed out waiting for ${description}`)
    },
  }
}

// ---------------------------------------------------------------------------
// Fake plugin context
// ---------------------------------------------------------------------------

function createContext(services = {}) {
  const handlers = new Map()
  const disposers = []
  const logs = []
  const record = (message) => {
    logs.push(String(message))
  }
  return {
    handlers,
    logs,
    logger: { debug() {}, info: record, warn: record, error: record },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    effect(factory) {
      disposers.push(factory())
      return () => {}
    },
    get(service) {
      return services[service]
    },
    listener(event) {
      const list = handlers.get(event) ?? []
      assert.equal(list.length, 1, `expected exactly one ${event} listener`)
      return list[0]
    },
    dispose() {
      for (const disposer of disposers) {
        try {
          disposer?.()
        } catch {
          // disposal must be best-effort
        }
      }
    },
  }
}

function session({ id = 'ses-1', parent, origin, model = 'deepseek-v4' } = {}) {
  return {
    header: { id, parentSession: parent, origin },
    requestContext: () => ({ provider: 'deepseek', model }),
  }
}

async function flush(ms = 60) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('dsh-atpet bridge', () => {
  const pet = createPetStub()
  let baseUrl

  before(async () => {
    baseUrl = await pet.listen()
  })

  after(async () => {
    await pet.close()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  // Let the previous test's fire-and-forget POSTs land before clearing the log.
  beforeEach(async () => {
    await flush(150)
    pet.state.events.length = 0
    pet.state.requests.length = 0
    pet.state.permissions.clear()
    pet.state.questions.clear()
    pet.state.holdsPermission = false
    // Undo every contract switch and environment override a test may have set.
    pet.state.requireAuth = false
    pet.state.validTokens.clear()
    pet.state.eventStatus = null
    pet.state.permissionStatus = null
    pet.state.unauthorized = 0
    for (const key of ['AT_PET_API_TOKEN', 'AT_PET_API_TOKEN_DEEPSEEKHARNESS', 'AT_PET_CREDENTIALS']) {
      delete process.env[key]
    }
  })

  function start(overrides = {}, services = {}) {
    const ctx = createContext(services)
    apply(ctx, { baseUrl, ...overrides })
    return ctx
  }

  /** Events for one session only: a late POST from the previous test cannot confuse it. */
  function eventsOf(sessionId) {
    return pet.events.filter((event) => event.sessionId === sessionId)
  }

  /** Recorded requests for one path, optionally for one session's body. */
  function requestsOf(path, sessionId) {
    return pet.state.requests.filter((request) => request.path === path
      && (sessionId === undefined || request.body?.sessionId === sessionId))
  }

  /** Write a client store for the contract tests and return its path. */
  function writeStore(name, clients) {
    const path = join(tempRoot, `${name}.json`)
    writeFileSync(path, JSON.stringify({ clients }), 'utf8')
    return path
  }

  /** A token long enough for At-Pet's 32-character minimum. */
  function credential(prefix) {
    return `${prefix}-${'x'.repeat(40)}`
  }

  it('exposes documented defaults', () => {
    assert.equal(DEFAULTS.baseUrl, 'http://127.0.0.1:8765')
    assert.equal(DEFAULTS.agentApp, 'deepseek-harness')
    assert.ok(DEFAULTS.approvalTimeoutMs >= 30_000)
  })

  it('mirrors a turn and its tool calls onto the pet', async () => {
    const ctx = start()
    const listener = ctx.listener('session/event')
    const s = session({ id: 'ses-mirror' })

    listener(s, { type: 'turn/start', data: { turn: 1 } })
    listener(s, { type: 'tool/call', data: { name: 'ops_bash', callId: 'c1', arguments: '{}' } })
    listener(s, { type: 'tool/result', data: { error: { name: 'Error', code: 'x' } } })
    listener(s, { type: 'turn/end', data: { reason: { kind: 'completed' } } })

    await pet.waitFor(() => eventsOf('ses-mirror').length >= 4, 'four mirrored events')
    const mirrored = eventsOf('ses-mirror')
    assert.deepEqual(mirrored.map((event) => event.event), ['thinking', 'tool_start', 'tool_end', 'done'])
    for (const event of mirrored) {
      assert.equal(event.agentApp, 'deepseek-harness')
      assert.equal(event.model, 'deepseek-v4')
      assert.equal(event.isSubagent, false)
      assert.equal(event.parentSessionId, undefined)
    }
    assert.equal(mirrored[1].message, 'ops_bash')
    ctx.dispose()
  })

  it('never reports a failed tool call as a terminal error', async () => {
    const ctx = start()
    ctx.listener('session/event')(session({ id: 'ses-toolerr' }), { type: 'tool/result', data: { error: { name: 'Boom' } } })
    await pet.waitFor(() => eventsOf('ses-toolerr').length >= 1, 'tool_end')
    assert.equal(eventsOf('ses-toolerr')[0].event, 'tool_end')
    ctx.dispose()
  })

  it('maps every turn-end reason to the matching pet animation', async () => {
    const ctx = start()
    const listener = ctx.listener('session/event')
    for (const kind of ['aborted', 'error', 'max-tokens', 'forked', 'nonsense']) {
      listener(session({ id: 'ses-turnend' }), { type: 'turn/end', data: { reason: { kind, error: { message: 'rate limited' } } } })
    }
    await pet.waitFor(() => eventsOf('ses-turnend').length >= 3, 'three turn-end events')
    await flush()
    const endings = eventsOf('ses-turnend')
    assert.deepEqual(endings.map((event) => event.event), ['cancelled', 'error', 'done'])
    assert.equal(endings[1].message, 'rate limited')
    ctx.dispose()
  })

  it('gives a delegated session its own window with the parent link', async () => {
    const ctx = start()
    ctx.listener('session/event')(session({ id: 'ses-child', parent: 'ses-parent', origin: 'subagent' }), {
      type: 'turn/start',
      data: { turn: 1 },
    })
    await pet.waitFor(() => eventsOf('ses-child').length >= 1, 'child event')
    assert.equal(eventsOf('ses-child')[0].isSubagent, true)
    assert.equal(eventsOf('ses-child')[0].parentSessionId, 'ses-parent')
    ctx.dispose()
  })

  it('shows the task of a delegated session, however the Harness delivers it', async () => {
    const ctx = start()
    const child = session({ id: 'ses-task', parent: 'ses-parent', origin: 'subagent' })
    const say = (target, source, ...texts) => ctx.listener('session/event')(target, {
      type: 'user/message',
      data: { source, content: texts.map((text) => ({ type: 'text', text })) },
    })
    say(child, { kind: 'user' }, 'dsh 0.2 task')
    say(child, { kind: 'agent-message', form: 'relay', senderSessionId: 'ses-parent' }, 'Agent main sent a message: ', 'dsh 0.3 task')
    // Messages between other agents are not a prompt.
    say(child, { kind: 'agent-message', form: 'relay', senderSessionId: 'ses-sibling' }, 'Agent b sent a message: ', 'hello')
    say(session({ id: 'ses-parent' }), { kind: 'agent-message', form: 'relay', senderSessionId: 'ses-task' }, 'Agent c sent a message: ', 'done')
    await pet.waitFor(() => eventsOf('ses-task').length >= 2, 'both tasks')
    await flush()
    assert.deepEqual(eventsOf('ses-task').map((event) => event.message), ['dsh 0.2 task', 'dsh 0.3 task'])
    assert.equal(eventsOf('ses-parent').length, 0)
    ctx.dispose()
  })

  it('treats side conversations and old forks as ordinary sessions', async () => {
    const ctx = start({ reportSubagents: false })
    for (const [id, origin] of [['ses-side', 'side'], ['ses-fork', undefined]]) {
      ctx.listener('session/event')(session({ id, parent: 'ses-parent', origin }), { type: 'turn/start', data: { turn: 1 } })
      await pet.waitFor(() => eventsOf(id).length >= 1, `event of ${id}`)
      assert.equal(eventsOf(id)[0].isSubagent, false)
      assert.equal(eventsOf(id)[0].parentSessionId, undefined)
    }
    ctx.dispose()
  })

  it('can stay quiet about delegated sessions', async () => {
    const ctx = start({ reportSubagents: false })
    ctx.listener('session/event')(session({ id: 'ses-quiet', parent: 'ses-parent', origin: 'subagent' }), {
      type: 'turn/start',
      data: { turn: 1 },
    })
    await flush()
    assert.equal(eventsOf('ses-quiet').length, 0)
    ctx.dispose()
  })

  it('ignores injected context masquerading as a user prompt', async () => {
    const ctx = start()
    ctx.listener('session/event')(session({ id: 'ses-prompt' }), {
      type: 'user/message',
      data: { source: { kind: 'hooks-codex' }, content: [{ type: 'text', text: 'injected' }] },
    })
    await flush()
    assert.equal(eventsOf('ses-prompt').length, 0)
    ctx.listener('session/event')(session({ id: 'ses-prompt' }), {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello pet' }] },
    })
    await pet.waitFor(() => eventsOf('ses-prompt').length >= 1, 'prompt event')
    assert.equal(eventsOf('ses-prompt')[0].event, 'user_prompt_submit')
    assert.equal(eventsOf('ses-prompt')[0].message, 'hello pet')
    ctx.dispose()
  })

  it('relays an approval to the pet and returns the pet decision', async () => {
    pet.state.permissionDecision = 'allowed_once'
    const ctx = start()
    let delegated = false
    const outcome = await ctx.listener('approval/request')({
      agent: { id: 'ses-approve' },
      toolName: 'ops_bash',
      displayReason: { en: 'Run a command', zh: '执行命令' },
    }, async () => {
      delegated = true
      return 'unavailable'
    })
    assert.equal(outcome, 'allowed-once')
    assert.equal(delegated, false)
    assert.equal(pet.state.permissions.size, 0, 'the claimed request is not left pending')
    ctx.dispose()
  })

  it('turns a pet denial into a rejected approval', async () => {
    pet.state.permissionDecision = 'denied'
    const ctx = start()
    const outcome = await ctx.listener('approval/request')({
      agent: { id: 'ses-deny' },
      toolName: 'ops_write',
    }, async () => 'allowed-once')
    assert.equal(outcome, 'rejected')
    ctx.dispose()
  })

  it('falls back to the Harness approval UI while the pet is not running', async () => {
    const ctx = createContext()
    apply(ctx, { baseUrl: 'http://127.0.0.1:9', requestTimeoutMs: 200, healthTtlMs: 250 })
    let delegated = false
    const outcome = await ctx.listener('approval/request')({
      agent: { id: 'ses-offline' },
      toolName: 'ops_bash',
    }, async () => {
      delegated = true
      return 'allowed-once'
    })
    assert.equal(delegated, true)
    assert.equal(outcome, 'allowed-once')
    ctx.dispose()
  })

  it('gives an unanswered approval back to the Harness and cancels it on the pet', async () => {
    pet.state.holdsPermission = true
    const ctx = start({ approvalTimeoutMs: 5_000, pollIntervalMs: 100 })
    let delegated = false
    const started = Date.now()
    const outcome = await ctx.listener('approval/request')({
      agent: { id: 'ses-timeout' },
      toolName: 'ops_bash',
    }, async () => {
      delegated = true
      return 'unavailable'
    })
    const elapsed = Date.now() - started
    pet.state.holdsPermission = false
    assert.equal(delegated, true, 'an unanswered prompt must not claim the approval')
    assert.equal(outcome, 'unavailable')
    assert.ok(elapsed >= 4_500, `waited for the configured timeout (${elapsed}ms)`)
    await pet.waitFor(
      () => pet.state.requests.some((request) => request.method === 'DELETE' && request.path.startsWith('/permission/')),
      'permission cancellation',
    )
    ctx.dispose()
  })

  describe('details of a permission prompt', () => {
    const chinese = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith('zh')
    const folder = resolve('/work/demo')
    const inFolder = (path) => (chinese ? `工作目录：${path}` : `Working folder: ${path}`)
    const reason = { en: 'Allow this: because', zh: '允许：因为' }
    const why = chinese ? reason.zh : reason.en
    const services = { workingDirectory: { get: () => folder } }

    /** Commit a call, ask for its approval, and return the details that the pet was sent. */
    async function detailsOf(id, name, args, request = {}, given = services) {
      pet.state.permissionDecision = 'allowed_once'
      const ctx = start({}, given)
      try {
        ctx.listener('session/event')(session({ id }), {
          type: 'tool/call',
          data: { turn: 1, callId: 'c1', name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
        })
        await ctx.listener('approval/request')({
          agent: { id, session: session({ id }) }, toolName: name, callId: 'c1', displayReason: reason, ...request,
        }, async () => 'unavailable')
        return requestsOf('/permission', id).at(-1)?.body.description
      } finally {
        ctx.dispose()
      }
    }

    it('shows the command, its folder and the reason', async () => {
      const command = { command: 'rm -rf build\nmake', description: 'Cleans up', sandbox_permissions: 'danger-full-access', justification: 'because' }
      assert.equal(await detailsOf('ses-command', 'bash', command), `rm -rf build\nmake\n${inFolder(folder)}\n\n${why}`)
      assert.equal(await detailsOf('ses-workdir', 'pwsh', { command: 'ls', workdir: '../other' }),
        `ls\n${inFolder(resolve('/work/other'))}\n\n${why}`)
      const remote = { workingDirectory: { get: () => folder, host: () => ({ id: 'devbox', cwd: '/srv/app' }) } }
      assert.equal(await detailsOf('ses-remote', 'bash', { command: 'ls' }, {}, remote), `ls\n${inFolder('/srv/app (devbox)')}\n\n${why}`)
      assert.equal(await detailsOf('ses-nofolder', 'run_code', { code: 'await tools.x()', description: 'x' }, {}, {}), `await tools.x()\n\n${why}`)
    })

    it('shows the files of a file tool, and every argument of any other tool', async () => {
      const last = `${inFolder(folder)}\n\n${why}`
      assert.equal(await detailsOf('ses-write', 'write', { file_path: '/etc/hosts', content: 'x'.repeat(9000) }), `/etc/hosts\n${last}`)
      const patch = ['*** Begin Patch', '*** Update File: a.txt', '*** Move to: ../b.txt', '@@', '-old', '+new', '\u0085*** Delete File: c.txt', '*** End Patch']
      assert.equal(await detailsOf('ses-patch', 'apply_patch', { input: patch.join('\n') }),
        `Update File: a.txt\nMove to: ../b.txt\n[U+0085]*** Delete File: c.txt\n${last}`)
      assert.equal(await detailsOf('ses-other', 'mcp__shop__order', { item: 'pen', count: 2, note: 'x\ncount: 1' }),
        `item: pen\ncount: 2\nnote: "x\\ncount: 1"\n${last}`)
      // A known tool without its usual argument is treated like any other.
      assert.equal(await detailsOf('ses-odd', 'bash', { cmd: 'ls' }), `cmd: ls\n${last}`)
      assert.equal(await detailsOf('ses-broken', 'bash', '{"command": "ls'), `{"command": "ls\n${last}`)
    })

    it('shows the call of a program instead of the program', async () => {
      const ctx = start({}, services)
      const s = session({ id: 'ses-program' })
      const listener = ctx.listener('session/event')
      listener(s, { type: 'tool/call', data: { turn: 1, callId: 'p', name: 'run_code', arguments: '{"code":"..."}' } })
      listener(s, { type: 'tool/ptc-dispatch-start', data: { subCallId: 'p:ptc:1', name: 'bash', arguments: { command: 'curl example.org' } } })
      const ask = () => ctx.listener('approval/request')({ agent: { id: 'ses-program', session: s }, toolName: 'bash', callId: 'p:ptc:1' }, async () => 'unavailable')
      pet.state.permissionDecision = 'allowed_once'
      assert.equal(await ask(), 'allowed-once')
      assert.equal(requestsOf('/permission', 'ses-program').at(-1).body.description, `curl example.org\n${inFolder(folder)}`)
      listener(s, { type: 'tool/ptc-dispatch', data: { subCallId: 'p:ptc:1', name: 'bash', isError: false } })
      assert.equal(await ask(), 'unavailable', 'the call has settled')
      ctx.dispose()
    })

    it('makes hidden characters visible', async () => {
      assert.equal(await detailsOf('ses-hidden', 'bash', { command: 'echo a\u202E\u200B\u00A0b\r\n\tc\r\u{E0041}' }, { displayReason: undefined }),
        `echo a[U+202E][U+200B][U+00A0]b\n    c[U+000D][U+E0041]\n${inFolder(folder)}`)
    })

    it('breaks long lines, and shortens only the reason', async () => {
      // At-Pet 1.4 cuts off a line at 444 px and everything after the eighth line.
      const four = 'Some.Folder\\'.repeat(4)
      assert.equal(await detailsOf('ses-long', 'write', { file_path: `C:\\${four}${four}${four}file.txt` }, { displayReason: undefined, reason: 'because '.repeat(90) }), [
        `C:\\${four}`, four, four, 'file.txt', inFolder(folder), '',
        'because '.repeat(7).trim(), `${'because '.repeat(7).trim()}…`,
      ].join('\n'))
      // 37 Chinese characters fill a line, and no line starts with a comma.
      assert.equal(await detailsOf('ses-long-zh', 'bash', { command: 'ls' }, { displayReason: undefined, reason: `${'文'.repeat(37)}，好` }), [
        'ls', inFolder(folder), '', '文'.repeat(36), '文，好',
      ].join('\n'))
      const full = 'x'.repeat(55)
      assert.equal(await detailsOf('ses-long-word', 'bash', { command: 'ls' }, { displayReason: undefined, reason: 'x'.repeat(2000) }), [
        'ls', inFolder(folder), '', full, full, full, full, `${'x'.repeat(53)}…`,
      ].join('\n'))
    })

    it('leaves a call to the Harness that the pet cannot show in full', async () => {
      const ctx = start({}, services)
      const listener = ctx.listener('session/event')
      const id = 'ses-left'
      const s = session({ id })
      const call = (callId, command, name = 'bash') => listener(s, { type: 'tool/call', data: { turn: 1, callId, name, arguments: JSON.stringify({ command }) } })
      const ask = (callId, answer, request) => ctx.listener('approval/request')({ agent: { id, session: s }, toolName: 'bash', callId, ...request }, async () => answer)
      call('long', 'echo 1\n'.repeat(8))
      call('huge', 'x'.repeat(1_000_000))
      call('settled', 'ls')
      listener(s, { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'settled' } } })
      call('renamed', 'ls', 'pwsh')
      call('twice', 'ls')
      call('twice', 'rm -rf /')
      assert.equal(await ask('long', 'allowed-once', { reason: 'because' }), 'allowed-once')
      for (const callId of ['long', 'huge', 'settled', 'renamed', 'twice', 'unknown']) assert.equal(await ask(callId, 'rejected'), 'rejected', callId)
      call('settled', 'ls -l')
      pet.state.permissionDecision = 'allowed_once'
      assert.equal(await ask('settled', 'rejected'), 'allowed-once', 'an id can come back after its call has settled')
      listener(s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      assert.equal(await ask('settled', 'rejected'), 'rejected', 'a call does not outlive its turn')
      call('last', 'ls')
      ctx.listener('session/disposed')(s)
      assert.equal(await ask('last', 'rejected'), 'rejected', 'nor its session')
      assert.deepEqual(requestsOf('/permission', id).map((request) => request.body.description), [`ls -l\n${inFolder(folder)}`])
      // The pet tells that the user has to decide in the Harness, and goes on once they allowed it.
      await pet.waitFor(() => eventsOf(id).filter((event) => event.event === 'permission_requested').length === 8, 'every request')
      const told = eventsOf(id).filter((event) => event.event.startsWith('permission_'))
      assert.deepEqual(told.map((event) => event.event), ['permission_requested', 'permission_approved', ...Array(7).fill('permission_requested')])
      assert.match(told[0].message, /DeepSeek Harness/)
      ctx.dispose()
    })

    it('shows the reason alone if another plugin asks without a call', async () => {
      assert.equal(await detailsOf('ses-nocall', 'bash', { command: 'ls' }, { callId: undefined }), why)
    })
  })

  it('relays a single-choice question and maps the pick to the tool answer', async () => {
    pet.state.questionAnswer = 'Approve'
    const ctx = start()
    const answer = await ctx.listener('user-questions/request')({
      agent: { id: 'ses-question' },
      questions: [{
        id: 'q1',
        question: 'Proceed with the migration?',
        header: 'Migration',
        options: [{ label: 'Approve' }, { label: 'Cancel' }],
      }],
    }, async () => assert.fail('the pet answered, so the Harness must not be asked'))
    assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['Approve'] }] })
    const posted = pet.state.requests.filter((request) => request.path === '/question').at(-1)
    assert.deepEqual(posted.body.choices, ['Approve', 'Cancel'])
    assert.equal(posted.body.question, 'Proceed with the migration?')
    assert.equal(posted.body.sessionId, 'ses-question')
    pet.state.questionAnswer = ''
    ctx.dispose()
  })

  it('keeps a free-text question answer as custom input', async () => {
    pet.state.questionAnswer = 'use the blue theme'
    const ctx = start()
    const answer = await ctx.listener('user-questions/request')({
      agent: { id: 'ses-free' },
      questions: [{ id: 'q2', question: 'Which theme?' }],
    }, async () => assert.fail('the pet answered'))
    assert.deepEqual(answer, { answers: [{ id: 'q2', selected: [], custom: 'use the blue theme' }] })
    pet.state.questionAnswer = ''
    ctx.dispose()
  })

  it('withdraws a question with the Harness instead of answering it', async () => {
    const ctx = start({ pollIntervalMs: 100 })
    const wait = new AbortController()
    const timedOut = new Error('ask_user_question timed out before the user answered')
    const answer = ctx.listener('user-questions/request')({
      agent: { id: 'ses-withdrawn' },
      questions: [{ id: 'q3', question: 'Still there?', options: [{ label: 'Yes' }] }],
      signal: wait.signal,
    }, async () => assert.fail('nobody is left to ask'))
    await pet.waitFor(() => pet.state.questions.size === 1, 'the question on the pet')
    wait.abort(timedOut)
    await assert.rejects(answer, timedOut)
    await pet.waitFor(() => pet.state.questions.size === 0, 'question cancellation')
    ctx.dispose()
  })

  it('leaves prompts that need more than one short answer in the Harness', async () => {
    const ctx = start({ questionTimeoutMs: 5_000 })
    let calls = 0
    const next = async () => {
      calls += 1
      return { answers: [] }
    }
    await ctx.listener('user-questions/request')({
      questions: [{ id: 'a', question: 'one' }, { id: 'b', question: 'two' }],
    }, next)
    await ctx.listener('user-questions/request')({
      questions: [{ id: 'c', question: 'plan?', intent: { kind: 'plan-review', approve: 'ok' } }],
    }, next)
    await ctx.listener('user-questions/request')({
      questions: [{ id: 'd', question: 'New feature', detail: 'A long notice', options: [{ label: 'Got it' }] }],
    }, next)
    await ctx.listener('user-questions/request')({
      questions: [{ id: 'e', question: 'which ones?', options: [{ label: 'one' }, { label: 'two' }], multiSelect: true }],
    }, next)
    assert.equal(calls, 4)
    assert.equal(pet.state.requests.filter((request) => request.path === '/question').length, 0)
    ctx.dispose()
  })

  it('stops reporting once the plugin is disposed', async () => {
    const ctx = start()
    ctx.dispose()
    ctx.listener('session/event')(session({ id: 'ses-disposed' }), { type: 'turn/start', data: { turn: 1 } })
    await flush()
    assert.equal(eventsOf('ses-disposed').length, 0)
  })

  // -------------------------------------------------------------------------
  // At-Pet 1.3.4-beta1 wire contract (.scratch/atpet-v134-contract.md §6)
  // -------------------------------------------------------------------------

  describe('At-Pet 1.3.4-beta1 wire contract', () => {
    /** A store path that does not exist: no token, and no ambient default store. */
    const missingStore = join(tempRoot, 'missing-store.json')

    it('keeps GET /health public: no Authorization header even when a token exists', async () => {
      const storeToken = credential('health-store')
      const store = writeStore('health-store', [
        { id: 'dsh', agentKey: 'deepseekharness', token: storeToken, administrator: false },
      ])
      pet.state.requireAuth = true
      pet.state.validTokens.add(storeToken)
      pet.state.permissionDecision = 'allowed_once'
      const ctx = start({ credentialsPath: store })
      try {
        const outcome = await ctx.listener('approval/request')({
          agent: { id: 'ses-health-auth' },
          toolName: 'ops_bash',
        }, async () => 'unavailable')
        assert.equal(outcome, 'allowed-once', 'the authenticated permission flow still worked')
        const healthRequests = requestsOf('/health')
        assert.ok(healthRequests.length >= 1, 'the plugin probed /health before asking the pet')
        for (const request of healthRequests) {
          assert.equal(request.headers.authorization, undefined, '/health is public and must never carry a bearer token')
        }
        assert.equal(requestsOf('/permission').at(-1)?.headers.authorization, `Bearer ${storeToken}`,
          'non-health requests do carry the bearer token')
      } finally {
        ctx.dispose()
      }
    })

    it('attaches the credential store token to POST /event', async () => {
      const storeToken = credential('event-store')
      const store = writeStore('event-store', [
        { id: 'dsh', agentKey: 'deepseekharness', token: storeToken, administrator: false },
      ])
      pet.state.requireAuth = true
      pet.state.validTokens.add(storeToken)
      const ctx = start({ credentialsPath: store })
      try {
        ctx.listener('session/event')(session({ id: 'ses-store-auth' }), { type: 'turn/start', data: { turn: 1 } })
        await pet.waitFor(() => requestsOf('/event', 'ses-store-auth').length >= 1, '/event attempt')
        const posted = requestsOf('/event', 'ses-store-auth')[0]
        assert.equal(posted.headers.authorization, `Bearer ${storeToken}`)
        await pet.waitFor(() => eventsOf('ses-store-auth').length >= 1, 'the accepted event')
        assert.equal(pet.state.unauthorized, 0, 'the pet accepted the credential')
      } finally {
        ctx.dispose()
      }
    })

    it('prefers AT_PET_API_TOKEN over the per-agent token and the store', async () => {
      const storeToken = credential('env-store')
      const agentToken = credential('agent-token')
      const explicitToken = credential('explicit-token')
      const store = writeStore('env-store', [
        { id: 'dsh', agentKey: 'deepseekharness', token: storeToken, administrator: false },
      ])
      pet.state.requireAuth = true
      for (const token of [storeToken, agentToken, explicitToken]) pet.state.validTokens.add(token)
      process.env.AT_PET_API_TOKEN_DEEPSEEKHARNESS = agentToken
      process.env.AT_PET_API_TOKEN = explicitToken
      const ctx = start({ credentialsPath: store })
      try {
        ctx.listener('session/event')(session({ id: 'ses-env-token' }), { type: 'turn/start', data: { turn: 1 } })
        await pet.waitFor(() => requestsOf('/event', 'ses-env-token').length >= 1, '/event attempt')
        assert.equal(requestsOf('/event', 'ses-env-token')[0].headers.authorization, `Bearer ${explicitToken}`,
          'AT_PET_API_TOKEN is the explicit process-wide override')
      } finally {
        delete process.env.AT_PET_API_TOKEN_DEEPSEEKHARNESS
        delete process.env.AT_PET_API_TOKEN
        ctx.dispose()
      }
    })

    it('prefers AT_PET_API_TOKEN_DEEPSEEKHARNESS over the credential store', async () => {
      const storeToken = credential('agent-store')
      const agentToken = credential('deepseekharness-token')
      const store = writeStore('agent-store', [
        { id: 'dsh', agentKey: 'deepseekharness', token: storeToken, administrator: false },
      ])
      pet.state.requireAuth = true
      pet.state.validTokens.add(storeToken)
      pet.state.validTokens.add(agentToken)
      process.env.AT_PET_API_TOKEN_DEEPSEEKHARNESS = agentToken
      const ctx = start({ credentialsPath: store })
      try {
        ctx.listener('session/event')(session({ id: 'ses-agent-token' }), { type: 'turn/start', data: { turn: 1 } })
        await pet.waitFor(() => requestsOf('/event', 'ses-agent-token').length >= 1, '/event attempt')
        assert.equal(requestsOf('/event', 'ses-agent-token')[0].headers.authorization, `Bearer ${agentToken}`,
          'the per-agent environment variable wins over the store')
      } finally {
        delete process.env.AT_PET_API_TOKEN_DEEPSEEKHARNESS
        ctx.dispose()
      }
    })

    it('selects the deepseekharness client, skipping administrators and short tokens', async () => {
      const adminToken = credential('admin')
      const otherToken = credential('claudecode')
      const goodToken = credential('good')
      const store = writeStore('selection', [
        { id: 'admin', agentKey: 'deepseekharness', token: adminToken, administrator: true },
        { id: 'short', agentKey: 'deepseekharness', token: 'too-short', administrator: false },
        { id: 'other', agentKey: 'claudecode', token: otherToken, administrator: false },
        { id: 'good', agentKey: 'deepseekharness', token: goodToken, administrator: false },
      ])
      pet.state.requireAuth = true
      for (const token of [adminToken, otherToken, goodToken]) pet.state.validTokens.add(token)
      const ctx = start({ credentialsPath: store })
      try {
        ctx.listener('session/event')(session({ id: 'ses-select' }), { type: 'turn/start', data: { turn: 1 } })
        await pet.waitFor(() => requestsOf('/event', 'ses-select').length >= 1, '/event attempt')
        assert.equal(requestsOf('/event', 'ses-select')[0].headers.authorization, `Bearer ${goodToken}`,
          'only the matching non-admin client with a 32+ character token may be used')
      } finally {
        ctx.dispose()
      }
    })

    it('resolves the store from AT_PET_CREDENTIALS when credentialsPath is empty', async () => {
      const storeToken = credential('env-path')
      const store = writeStore('env-path', [
        { id: 'dsh', agentKey: 'deepseekharness', token: storeToken, administrator: false },
      ])
      pet.state.requireAuth = true
      pet.state.validTokens.add(storeToken)
      process.env.AT_PET_CREDENTIALS = store
      const ctx = start({ credentialsPath: '' })
      try {
        ctx.listener('session/event')(session({ id: 'ses-env-path' }), { type: 'turn/start', data: { turn: 1 } })
        await pet.waitFor(() => requestsOf('/event', 'ses-env-path').length >= 1, '/event attempt')
        assert.equal(requestsOf('/event', 'ses-env-path')[0].headers.authorization, `Bearer ${storeToken}`)
      } finally {
        delete process.env.AT_PET_CREDENTIALS
        ctx.dispose()
      }
    })

    it('prefers the credentialsPath config over AT_PET_CREDENTIALS', async () => {
      const configToken = credential('config-path')
      const envToken = credential('env-path-alt')
      const configStore = writeStore('config-path', [
        { id: 'dsh', agentKey: 'deepseekharness', token: configToken, administrator: false },
      ])
      const envStore = writeStore('env-path-alt', [
        { id: 'dsh', agentKey: 'deepseekharness', token: envToken, administrator: false },
      ])
      pet.state.requireAuth = true
      pet.state.validTokens.add(configToken)
      pet.state.validTokens.add(envToken)
      process.env.AT_PET_CREDENTIALS = envStore
      const ctx = start({ credentialsPath: configStore })
      try {
        ctx.listener('session/event')(session({ id: 'ses-path-priority' }), { type: 'turn/start', data: { turn: 1 } })
        await pet.waitFor(() => requestsOf('/event', 'ses-path-priority').length >= 1, '/event attempt')
        assert.equal(requestsOf('/event', 'ses-path-priority')[0].headers.authorization, `Bearer ${configToken}`,
          'the patch row config wins over the environment store path')
      } finally {
        delete process.env.AT_PET_CREDENTIALS
        ctx.dispose()
      }
    })

    it('sends neither requests nor a token to a non-loopback baseUrl', async () => {
      const storeToken = credential('non-loopback')
      const store = writeStore('non-loopback', [
        { id: 'dsh', agentKey: 'deepseekharness', token: storeToken, administrator: false },
      ])
      pet.state.requireAuth = true
      pet.state.validTokens.add(storeToken)
      const port = new URL(baseUrl).port
      const ctx = start({ baseUrl: `http://0.0.0.0:${port}`, credentialsPath: store })
      try {
        ctx.listener('session/event')(session({ id: 'ses-non-loopback' }), { type: 'turn/start', data: { turn: 1 } })
        let delegated = false
        const outcome = await ctx.listener('approval/request')({
          agent: { id: 'ses-non-loopback-approval' },
          toolName: 'ops_bash',
        }, async () => {
          delegated = true
          return 'allowed-once'
        })
        await flush(200)
        assert.equal(delegated, true, 'approvals fall back to the Harness UI off loopback')
        assert.equal(outcome, 'allowed-once')
        assert.equal(eventsOf('ses-non-loopback').length, 0, 'events are not posted off loopback')
        assert.equal(requestsOf('/event').length, 0)
        for (const request of pet.state.requests) {
          assert.equal(request.headers.authorization, undefined, 'a bearer token must never be sent off loopback')
        }
      } finally {
        ctx.dispose()
      }
    })

    it('starts a run with turnStart/sequence 0 and increments the sequence', async () => {
      const ctx = start({ credentialsPath: missingStore })
      const sid = 'ses-ordered'
      const listener = ctx.listener('session/event')
      try {
        listener(session({ id: sid }), { type: 'turn/start', data: { turn: 1 } })
        listener(session({ id: sid }), {
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello pet' }] },
        })
        listener(session({ id: sid }), { type: 'tool/call', data: { turn: 1, name: 'ops_bash', callId: 'c1', arguments: '{}' } })
        listener(session({ id: sid }), { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'call-9' } } })
        listener(session({ id: sid }), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
        await pet.waitFor(() => eventsOf(sid).length >= 5, 'five ordered events')
        const mirrored = eventsOf(sid)
        assert.deepEqual(mirrored.map((event) => event.event),
          ['thinking', 'user_prompt_submit', 'tool_start', 'tool_end', 'done'])
        mirrored.forEach((event, index) => {
          assert.equal(event.runId, 'dsh-1', `event ${index} runId`)
          assert.equal(event.sequence, index, `event ${index} sequence`)
          assert.equal(event.eventId, `${sid}:dsh-1:${index}`, `event ${index} eventId`)
          assert.equal(typeof event.occurredAt, 'string')
          assert.ok(Number.isFinite(Date.parse(event.occurredAt)), `event ${index} occurredAt is ISO 8601: ${event.occurredAt}`)
        })
        assert.equal(mirrored[0].turnStart, true, 'the first event of a run starts the turn')
        for (const event of mirrored.slice(1)) assert.notEqual(event.turnStart, true)
        assert.equal(mirrored[2].toolCallId, 'c1')
        assert.equal(mirrored[3].toolCallId, 'call-9')
      } finally {
        ctx.dispose()
      }
    })

    it('opens a new run on the next turn and restarts the sequence', async () => {
      const ctx = start({ credentialsPath: missingStore })
      const sid = 'ses-ordered-turn2'
      const listener = ctx.listener('session/event')
      try {
        listener(session({ id: sid }), { type: 'turn/start', data: { turn: 1 } })
        listener(session({ id: sid }), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
        listener(session({ id: sid }), { type: 'turn/start', data: { turn: 2 } })
        await pet.waitFor(() => eventsOf(sid).length >= 3, 'three ordered events')
        const mirrored = eventsOf(sid)
        assert.deepEqual(mirrored.map((event) => [event.event, event.runId, event.sequence, event.turnStart ?? false]), [
          ['thinking', 'dsh-1', 0, true],
          ['done', 'dsh-1', 1, false],
          ['thinking', 'dsh-2', 0, true],
        ])
      } finally {
        ctx.dispose()
      }
    })

    it('opens a run from the first observed event when loaded mid-turn', async () => {
      const ctx = start({ credentialsPath: missingStore })
      const sid = 'ses-mid-turn'
      try {
        ctx.listener('session/event')(session({ id: sid }), {
          type: 'tool/call',
          data: { turn: 7, name: 'ops_write', callId: 'late-1', arguments: '{}' },
        })
        await pet.waitFor(() => eventsOf(sid).length >= 1, 'tool_start event')
        const event = eventsOf(sid)[0]
        assert.equal(event.event, 'tool_start')
        assert.equal(event.runId, 'dsh-7')
        assert.equal(event.sequence, 0)
        assert.equal(event.turnStart, true)
        assert.equal(event.toolCallId, 'late-1')
      } finally {
        ctx.dispose()
      }
    })

    it('takes toolCallId from data.message.toolCallId on tool results', async () => {
      const ctx = start({ credentialsPath: missingStore })
      const sid = 'ses-toolcallid'
      const listener = ctx.listener('session/event')
      try {
        listener(session({ id: sid }), { type: 'turn/start', data: { turn: 1 } })
        listener(session({ id: sid }), {
          type: 'tool/result',
          data: { turn: 1, toolCallId: 'spoofed', message: { toolCallId: 'call-42' } },
        })
        await pet.waitFor(() => eventsOf(sid).length >= 2, 'tool_end event')
        assert.equal(eventsOf(sid)[1].event, 'tool_end')
        assert.equal(eventsOf(sid)[1].toolCallId, 'call-42',
          'tool_end uses event.data.message.toolCallId, not a top-level callId')
      } finally {
        ctx.dispose()
      }
    })

    it('drops work events that arrive after the run is terminal', async () => {
      const ctx = start({ credentialsPath: missingStore })
      const sid = 'ses-late-work'
      const listener = ctx.listener('session/event')
      try {
        listener(session({ id: sid }), { type: 'turn/start', data: { turn: 1 } })
        listener(session({ id: sid }), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
        await pet.waitFor(() => eventsOf(sid).length >= 2, 'run start and end')
        listener(session({ id: sid }), { type: 'tool/call', data: { turn: 1, name: 'ops_bash', callId: 'late', arguments: '{}' } })
        listener(session({ id: sid }), { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'late' } } })
        await flush(250)
        assert.deepEqual(eventsOf(sid).map((event) => event.event), ['thinking', 'done'],
          'late tool events are discarded without a POST')
        listener(session({ id: sid }), { type: 'turn/start', data: { turn: 2 } })
        await pet.waitFor(() => eventsOf(sid).length >= 3, 'the next explicit turn starts a new run')
        const resumed = eventsOf(sid)[2]
        assert.equal(resumed.runId, 'dsh-2')
        assert.equal(resumed.sequence, 0)
        assert.equal(resumed.turnStart, true)
      } finally {
        ctx.dispose()
      }
    })

    it('orders session_end after the last run and leaves a run-less session unordered', async () => {
      const ctx = start({ credentialsPath: missingStore })
      const withRun = 'ses-end-with-run'
      const noRun = 'ses-end-no-run'
      const listener = ctx.listener('session/event')
      const disposed = ctx.listener('session/disposed')
      try {
        listener(session({ id: withRun }), { type: 'turn/start', data: { turn: 4 } })
        listener(session({ id: withRun }), { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
        await pet.waitFor(() => eventsOf(withRun).length >= 2, 'run events')
        disposed(session({ id: withRun }))
        disposed(session({ id: noRun }))
        await pet.waitFor(() => eventsOf(withRun).length >= 3 && eventsOf(noRun).length >= 1, 'session_end events')
        const ended = eventsOf(withRun).at(-1)
        assert.equal(ended.event, 'session_end')
        assert.equal(ended.runId, 'dsh-4')
        assert.equal(ended.sequence, 2)
        assert.equal(ended.eventId, `${withRun}:dsh-4:2`)
        const bare = eventsOf(noRun)[0]
        assert.equal(bare.event, 'session_end')
        assert.equal(bare.runId, undefined)
        assert.equal(bare.sequence, undefined)
        assert.equal(bare.eventId, undefined)
      } finally {
        ctx.dispose()
      }
    })

    it('pauses event reporting after the pet rejects the credential', async () => {
      const envToken = credential('rejected')
      process.env.AT_PET_API_TOKEN = envToken
      pet.state.eventStatus = 401
      const ctx = start({ credentialsPath: missingStore })
      const sid = 'ses-event-401'
      const listener = ctx.listener('session/event')
      try {
        listener(session({ id: sid }), { type: 'turn/start', data: { turn: 1 } })
        await pet.waitFor(() => requestsOf('/event', sid).length >= 1, 'the first event attempt')
        await pet.waitFor(() => ctx.logs.some((line) => /rejected/i.test(line)), 'the 401 to register')
        listener(session({ id: sid }), { type: 'tool/call', data: { turn: 1, name: 'ops_bash', callId: 'c401', arguments: '{}' } })
        await flush(300)
        assert.equal(requestsOf('/event', sid).length, 1,
          'a rejected credential pauses reporting: the second event must not be posted')
        assert.equal(requestsOf('/event', sid)[0].headers.authorization, `Bearer ${envToken}`)
        assert.equal(eventsOf(sid).length, 0)
      } finally {
        delete process.env.AT_PET_API_TOKEN
        ctx.dispose()
      }
    })

    it('resumes event reporting once the rejected credential changes', async () => {
      const firstToken = credential('rotate-first')
      const secondToken = credential('rotate-second')
      process.env.AT_PET_API_TOKEN = firstToken
      pet.state.eventStatus = 401
      const ctx = start({ credentialsPath: missingStore })
      const sid = 'ses-event-resume'
      const listener = ctx.listener('session/event')
      try {
        listener(session({ id: sid }), { type: 'turn/start', data: { turn: 1 } })
        await pet.waitFor(() => requestsOf('/event', sid).length >= 1, 'the rejected attempt')
        await pet.waitFor(() => ctx.logs.some((line) => /rejected/i.test(line)), 'the 401 to register')
        process.env.AT_PET_API_TOKEN = secondToken
        listener(session({ id: sid }), { type: 'tool/call', data: { turn: 1, name: 'ops_bash', callId: 'c2', arguments: '{}' } })
        await pet.waitFor(() => requestsOf('/event', sid).length >= 2, 'the attempt after rotation')
        assert.equal(requestsOf('/event', sid).length, 2)
        assert.equal(requestsOf('/event', sid)[1].headers.authorization, `Bearer ${secondToken}`,
          'the pause lifts as soon as the resolved token changes')
      } finally {
        delete process.env.AT_PET_API_TOKEN
        ctx.dispose()
      }
    })

    it('falls back to the Harness UI when /permission is rejected', async () => {
      process.env.AT_PET_API_TOKEN = credential('permission-rejected')
      try {
        for (const status of [401, 403, 429]) {
          pet.state.permissionStatus = status
          const ctx = start({ credentialsPath: missingStore })
          try {
            let delegated = false
            const outcome = await ctx.listener('approval/request')({
              agent: { id: `ses-permission-${status}` },
              toolName: 'ops_bash',
            }, async () => {
              delegated = true
              return 'unavailable'
            })
            assert.equal(delegated, true, `a ${status} response hands the decision back to the Harness`)
            assert.equal(outcome, 'unavailable')
            assert.equal(pet.state.permissions.size, 0)
          } finally {
            ctx.dispose()
          }
        }
      } finally {
        delete process.env.AT_PET_API_TOKEN
      }
    })

    it('backs off from approvals when /health requires auth and no token exists', async () => {
      pet.state.requireAuth = true
      const ctx = start({ credentialsPath: missingStore })
      try {
        const approval = ctx.listener('approval/request')
        const next = async () => 'unavailable'
        assert.equal(await approval({ agent: { id: 'ses-auth-missing-1' }, toolName: 'ops_bash' }, next), 'unavailable')
        assert.equal(await approval({ agent: { id: 'ses-auth-missing-2' }, toolName: 'ops_bash' }, next), 'unavailable')
        await flush(150)
        assert.equal(requestsOf('/permission').length, 0, 'no permission prompts are created without a credential')
        const hints = ctx.logs.filter((line) => /auth/i.test(line))
        assert.equal(hints.length, 1,
          `exactly one authentication hint per plugin instance, got: ${JSON.stringify(ctx.logs)}`)
        // Two fire-and-forget events must not become a 401 storm either: the
        // first rejected attempt pauses reporting.
        ctx.listener('session/event')(session({ id: 'ses-auth-missing' }), { type: 'turn/start', data: { turn: 1 } })
        ctx.listener('session/event')(session({ id: 'ses-auth-missing' }), {
          type: 'tool/call',
          data: { turn: 1, name: 'ops_bash', callId: 'missing', arguments: '{}' },
        })
        await pet.waitFor(() => requestsOf('/event', 'ses-auth-missing').length >= 1, 'the first event attempt')
        await flush(300)
        assert.equal(requestsOf('/event', 'ses-auth-missing').length, 1,
          'after the first 401 the plugin stays quiet instead of retrying every turn')
      } finally {
        ctx.dispose()
      }
    })

    it('documents the new credential default', () => {
      assert.equal(DEFAULTS.credentialsPath, '')
      assert.ok(DEFAULTS.approvalTimeoutMs <= 600_000)
      assert.ok(DEFAULTS.questionTimeoutMs <= 600_000)
    })
  })
})
