import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const ALL_LEVELS = ['off', 'low', 'high', 'max']

function modelInfo(levels = ALL_LEVELS) {
  return { reasoning: { efforts: levels.map(id => ({ id })) } }
}

function harness({
  selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' },
  resolve = () => modelInfo(),
  selectError,
} = {}) {
  let current = selection
  const selected = []
  const resolved = []
  let tool
  let command
  const hooks = new Map()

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
      hooks.set(event, handler)
      return () => hooks.delete(event)
    },
    llm: {
      async resolveModelInfo(provider, model, signal) {
        resolved.push({ provider, model })
        return resolve(provider, model, {
          signal,
          setSelection(next) {
            current = next
          },
        })
      },
    },
  }

  const agent = {
    session: { id: `test-${Math.random()}` },
    model: {
      current: () => current,
      select(next) {
        if (selectError) throw selectError
        selected.push(next)
        current = next
      },
    },
  }

  apply(ctx)
  return {
    tool,
    command,
    agent,
    selected,
    resolved,
    hooks,
    get selection() {
      return current
    },
  }
}

const signal = () => new AbortController().signal

test('tool applies the requested effort to the latest selection', async () => {
  const h = harness()
  const result = await h.tool.execute({ level: 'high' }, { agent: h.agent, signal: signal() })
  assert.equal(result.changed, true)
  assert.match(result.note, /previous: low/)
  assert.deepEqual(h.selected, [
    { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
  ])
})

test('command sets the same next-step effort as the tool', async () => {
  const h = harness()
  const result = await h.command.handler({
    agent: h.agent,
    rawInput: 'high',
    signal: signal(),
  })
  assert.deepEqual(result, {
    kind: 'success',
    text: 'Reasoning effort set to high for the next model step. Mode: manual.',
  })
  assert.equal(h.selection.reasoningEffort, 'high')
})

test('command with no input reports the current effort without resolving metadata', async () => {
  const h = harness()
  const result = await h.command.handler({
    agent: h.agent,
    rawInput: '',
    signal: signal(),
  })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Reasoning effort: low/)
  assert.equal(h.resolved.length, 0)
})

test('tool and command reject an unknown level', async () => {
  const h = harness()
  await assert.rejects(
    h.tool.execute({ level: 'medium' }, { agent: h.agent, signal: signal() }),
    /level must be one of: off, low, high, max/,
  )
  const result = await h.command.handler({
    agent: h.agent,
    rawInput: 'medium',
    signal: signal(),
  })
  assert.deepEqual(result, {
    kind: 'error',
    text: 'effort must be one of: off, low, high, max, auto, manual',
  })
})

test('a level the current model does not advertise is rejected', async () => {
  const h = harness({ resolve: () => modelInfo(['low', 'high']) })
  await assert.rejects(
    h.tool.execute({ level: 'max' }, { agent: h.agent, signal: signal() }),
    /does not support "max".*Supported: low, high/,
  )
  const result = await h.command.handler({
    agent: h.agent,
    rawInput: 'max',
    signal: signal(),
  })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Supported: low, high/)
})

test('does not change effort when aborted during model lookup', async () => {
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const controller = new AbortController()
  const h = harness({
    resolve: async () => {
      await gate
      return modelInfo()
    },
  })
  const pending = h.tool.execute(
    { level: 'high' },
    { agent: h.agent, signal: controller.signal },
  )
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  release()
  await assert.rejects(pending, /Cancelled\./)
  assert.equal(h.selected.length, 0)
  assert.equal(h.agent.model.current().reasoningEffort, 'low')
})

test('revalidates when the provider/model changes while resolving', async () => {
  let first = true
  const h = harness({
    resolve(_provider, _model, { setSelection }) {
      if (first) {
        first = false
        setSelection({
          provider: 'other-provider',
          model: 'other-model',
          reasoningEffort: 'low',
        })
      }
      return modelInfo()
    },
  })
  const result = await h.tool.execute({ level: 'high' }, { agent: h.agent, signal: signal() })
  assert.equal(result.changed, true)
  assert.deepEqual(
    h.resolved.map(entry => `${entry.provider}/${entry.model}`),
    ['deepseek-account/deepseek-flash', 'other-provider/other-model'],
  )
  assert.deepEqual(h.selected.at(-1), {
    provider: 'other-provider',
    model: 'other-model',
    reasoningEffort: 'high',
  })
})

test('returns a conflict error if the selection keeps changing', async () => {
  let count = 0
  const h = harness({
    resolve(_provider, _model, { setSelection }) {
      count += 1
      setSelection({
        provider: 'provider',
        model: `model-${count}`,
        reasoningEffort: 'low',
      })
      return modelInfo()
    },
  })
  await assert.rejects(
    h.tool.execute({ level: 'high' }, { agent: h.agent, signal: signal() }),
    /Model selection changed while resolving reasoning effort; try again\./,
  )
  assert.equal(h.selected.length, 0)
  assert.equal(h.resolved.length, 2)
  assert.equal(h.selection.model, 'model-2')
})

test('leaves a concurrent model switch intact when the new model lacks the level', async () => {
  let switched = false
  const h = harness({
    resolve(_provider, _model, { setSelection }) {
      if (!switched) {
        switched = true
        setSelection({
          provider: 'other',
          model: 'other-model',
          reasoningEffort: 'low',
        })
        return modelInfo()
      }
      return modelInfo(['low', 'high'])
    },
  })
  await assert.rejects(
    h.tool.execute({ level: 'max' }, { agent: h.agent, signal: signal() }),
    /does not support "max".*Supported: low, high/,
  )
  assert.equal(h.selected.length, 0)
  assert.equal(h.selection.provider, 'other')
  assert.equal(h.selection.reasoningEffort, 'low')
})

test('surfaces select failures as tool and command errors', async () => {
  const h = harness({ selectError: new Error('select boom') })
  await assert.rejects(
    h.tool.execute({ level: 'high' }, { agent: h.agent, signal: signal() }),
    /Could not set reasoning effort: select boom/,
  )
  const result = await h.command.handler({
    agent: h.agent,
    rawInput: 'high',
    signal: signal(),
  })
  assert.deepEqual(result, {
    kind: 'error',
    text: 'Could not set reasoning effort: select boom',
  })
})
