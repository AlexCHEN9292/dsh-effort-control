import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const ALL_LEVELS = ['off', 'low', 'high', 'max']
let sessionCounter = 0
const signal = () => new AbortController().signal

function modelInfo(levels = ALL_LEVELS) {
  return { reasoning: { efforts: levels.map(id => ({ id })) } }
}

function decision(overrides = {}) {
  return {
    decision: 'new_task',
    level: 'high',
    category: 'analysis',
    reason: '需要分析或规划',
    task: 'test task',
    ...overrides,
  }
}

function harness({
  selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' },
  levels = ALL_LEVELS,
  classifier = () => decision(),
  subagent = false,
} = {}) {
  sessionCounter += 1
  let current = { ...selection }
  let tool
  let command
  let preStep
  const selected = []
  const requests = []
  const ctx = {
    effect(fn) {
      fn()
    },
    tools: {
      register(definition) {
        tool = definition
        return () => {}
      },
    },
    commands: {
      register(definition) {
        command = definition
        return () => {}
      },
    },
    on(event, handler) {
      if (event === 'agent/pre-step') preStep = handler
      return () => {}
    },
    llm: {
      async resolveModelInfo() {
        return modelInfo(levels)
      },
      async *stream(request) {
        requests.push(request)
        const output = classifier(request, requests.length)
        const text = typeof output === 'string' ? output : JSON.stringify(output)
        yield { type: 'text-delta', text: text.slice(0, 5) }
        yield { type: 'text-delta', text: text.slice(5) }
      },
    },
  }
  const agent = {
    session: { id: `auto-test-${sessionCounter}` },
    options: { subagentDepth: subagent ? 1 : 0 },
    model: {
      current: () => current,
      select(next) {
        selected.push(next)
        current = next
      },
    },
  }
  apply(ctx)

  async function send(text, { source = 'user' } = {}) {
    const messages = [{
      id: `message-${sessionCounter}`,
      role: 'user',
      source: { kind: source },
      content: [{ type: 'text', text }],
    }]
    const base = { kind: 'enter', messages }
    const result = await preStep({
      agent,
      messages,
      modelSelection: current,
      signal: signal(),
    }, async () => base)
    return { base, result }
  }

  return {
    tool,
    command,
    agent,
    selected,
    requests,
    send,
    get selection() {
      return current
    },
  }
}

test('new main sessions default to automatic routing and can opt out manually', async () => {
  const h = harness({
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    classifier: () => decision({ level: 'low', category: 'routine', reason: '确认邮件状态' }),
  })
  const result = await h.send('帮我确认一下邮件发送状态')
  assert.equal(h.requests.length, 1)
  assert.equal(h.selection.reasoningEffort, 'low')
  assert.equal(result.result.messages.length, result.base.messages.length + 1)
  const inspection = await h.command.handler({ agent: h.agent, rawInput: '', signal: signal() })
  assert.match(inspection.text, /Mode: auto/)

  const disabled = await h.command.handler({ agent: h.agent, rawInput: 'manual', signal: signal() })
  assert.equal(disabled.kind, 'success')
  assert.match(disabled.text, /Automatic effort routing disabled/)
  const before = h.requests.length
  await h.send('确认一下另一封邮件的发送状态')
  assert.equal(h.requests.length, before)
  assert.equal(h.selection.reasoningEffort, 'low')
})

test('a new simple task switches effort before the request and adds one notice', async () => {
  const h = harness({
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    classifier: () => decision({ level: 'low', category: 'routine', reason: '确认邮件状态' }),
  })
  await h.command.handler({ agent: h.agent, rawInput: 'auto', signal: signal() })
  const { base, result } = await h.send('确认一下邮件发送状态')
  assert.equal(h.selection.reasoningEffort, 'low')
  assert.equal(result.messages.length, base.messages.length + 1)
  const notice = result.messages.at(-1)
  assert.equal(notice.source.kind, 'effort-control')
  assert.equal(notice.source.form, 'notice')
  assert.match(notice.source.summary, /high → low/)
  assert.match(notice.content[0].text, /新任务/)
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].reasoningEffort, 'off')
  assert.equal(h.requests[0].maxTokens, 160)
})

test('continuation never downgrades and emits no switch notice', async () => {
  const h = harness({
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    classifier: (_request, call) => (call === 1
      ? decision({ level: 'high', category: 'analysis' })
      : decision({ decision: 'continue_task', level: 'low', category: 'continuation' })),
  })
  await h.command.handler({ agent: h.agent, rawInput: 'auto', signal: signal() })
  await h.send('帮我规划接下来两周的教学安排')
  const { base, result } = await h.send('继续')
  assert.equal(h.selection.reasoningEffort, 'high')
  assert.equal(result.messages.length, base.messages.length)
  assert.equal(h.requests.length, 2)
})

test('a continuation may escalate when the task becomes harder', async () => {
  const h = harness({
    classifier: (_request, call) => (call === 1
      ? decision({ level: 'low', category: 'routine', reason: '简单检查' })
      : decision({ decision: 'continue_task', level: 'high', category: 'diagnosis', reason: '需要进一步排查' })),
  })
  await h.command.handler({ agent: h.agent, rawInput: 'auto', signal: signal() })
  const first = await h.send('检查一下设置')
  assert.equal(h.selection.reasoningEffort, 'low')
  assert.equal(first.result.messages.length, first.base.messages.length)
  const second = await h.send('还是不行，请深入排查根因')
  assert.equal(h.selection.reasoningEffort, 'high')
  assert.match(second.result.messages.at(-1).source.summary, /low → high/)
  assert.match(second.result.messages.at(-1).content[0].text, /同一任务继续/)
})

test('manual tool override pauses automatic routing for that session', async () => {
  const h = harness()
  await h.command.handler({ agent: h.agent, rawInput: 'auto', signal: signal() })
  const manual = await h.tool.execute({ level: 'high' }, { agent: h.agent, signal: signal() })
  assert.match(manual.note, /Automatic routing is now paused/)
  const before = h.requests.length
  await h.send('确认一下邮件发送状态')
  assert.equal(h.requests.length, before)
  assert.equal(h.selection.reasoningEffort, 'high')
  const switchedOff = await h.command.handler({ agent: h.agent, rawInput: 'manual', signal: signal() })
  assert.match(switchedOff.text, /Automatic effort routing disabled/)
})

test('acknowledgements and plugin notices are not classified', async () => {
  const h = harness()
  await h.command.handler({ agent: h.agent, rawInput: 'auto', signal: signal() })
  const ack = await h.send('好的，谢谢！')
  assert.equal(h.requests.length, 0)
  assert.equal(ack.result.messages.length, 1)
  await h.send('[effort-control] Auto reasoning effort: high → low (new task; test)', { source: 'user' })
  assert.equal(h.requests.length, 0)
  await h.send('internal notice', { source: 'effort-control' })
  assert.equal(h.requests.length, 0)
})

test('invalid classifier output falls back to conservative local rules', async () => {
  const h = harness({
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    classifier: () => 'not json',
  })
  await h.command.handler({ agent: h.agent, rawInput: 'auto', signal: signal() })
  await h.send('确认一下邮件发送状态')
  assert.equal(h.requests.length, 1)
  assert.equal(h.selection.reasoningEffort, 'low')
  const inspection = await h.command.handler({ agent: h.agent, rawInput: '', signal: signal() })
  assert.match(inspection.text, /classifier=rules/)
})

test('an unsupported max request degrades to the highest supported effort', async () => {
  const h = harness({
    levels: ['off', 'low', 'high'],
    classifier: () => decision({ level: 'max', category: 'diagnosis', reason: '复杂根因诊断' }),
  })
  await h.command.handler({ agent: h.agent, rawInput: 'auto', signal: signal() })
  const { result } = await h.send('请深入诊断这个复杂问题的根因')
  assert.equal(h.selection.reasoningEffort, 'high')
  assert.match(result.messages.at(-1).source.summary, /low → high/)
})

test('subagents inherit the parent-supplied initial tier without a classifier call', async () => {
  const h = harness({
    subagent: true,
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    classifier: () => decision({ level: 'max', category: 'diagnosis', reason: '后续需要升级' }),
  })
  const { base, result } = await h.send('请批改这篇 9702 P2 答卷，按评分标准逐题给分')
  assert.equal(h.requests.length, 0)
  assert.equal(h.selection.reasoningEffort, 'high')
  assert.equal(result.messages.length, base.messages.length)
})

test('subagents can auto-escalate a later follow-up but never downgrade their initial tier', async () => {
  const h = harness({
    subagent: true,
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    classifier: (_request, call) => (call === 1
      ? decision({ decision: 'continue_task', level: 'low', category: 'continuation' })
      : decision({ decision: 'continue_task', level: 'max', category: 'diagnosis', reason: '出现复杂分歧需要深入诊断' })),
  })
  await h.send('请批改这篇 9702 P2 答卷')
  assert.equal(h.requests.length, 0)
  const calm = await h.send('请继续核对第 4 题')
  assert.equal(h.selection.reasoningEffort, 'high')
  assert.equal(calm.result.messages.length, calm.base.messages.length)
  assert.equal(h.requests.length, 1)
  const escalated = await h.send('评分不一致，请深入检查评分标准并找出根因')
  assert.equal(h.selection.reasoningEffort, 'max')
  assert.equal(escalated.result.messages.length, escalated.base.messages.length)
  assert.equal(h.requests.length, 2)
  const inspection = await h.command.handler({ agent: h.agent, rawInput: '', signal: signal() })
  assert.match(inspection.text, /Reasoning effort: max/)
  assert.match(inspection.text, /continue_task → max/)
})

test('/effort command reports the current mode and active effort', async () => {
  const h = harness()
  const result = await h.command.handler({ agent: h.agent, rawInput: '', signal: signal() })
  assert.match(result.text, /Reasoning effort: low/)
  assert.match(result.text, /Mode: auto/)
  assert.match(result.text, /off\|low\|high\|max\|auto\|manual/)
})
