export const name = 'effort-control'
export const inject = ['tools', 'commands', 'llm']

const LEVELS = ['off', 'low', 'high', 'max']
const MAX_RESOLVE_ATTEMPTS = 2

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

async function changeEffort(ctx, agent, level, signal) {
  if (!LEVELS.includes(level)) {
    return { ok: false, error: `level must be one of: ${LEVELS.join(', ')}` }
  }
  let current = agent?.model?.current?.()
  if (!current) {
    return { ok: false, error: 'No active model selection for this session.' }
  }
  for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) return { ok: false, error: 'Cancelled.' }
    let info
    try {
      info = await ctx.llm.resolveModelInfo(current.provider, current.model, signal)
    } catch (error) {
      if (signal?.aborted) return { ok: false, error: 'Cancelled.' }
      return {
        ok: false,
        error: `Could not resolve model ${current.provider}/${current.model}: ${errorText(error)}`,
      }
    }
    if (signal?.aborted) return { ok: false, error: 'Cancelled.' }
    const latest = agent?.model?.current?.()
    if (!latest) {
      return { ok: false, error: 'No active model selection for this session.' }
    }
    if (latest.provider !== current.provider || latest.model !== current.model) {
      current = latest
      continue
    }
    const supported = (info?.reasoning?.efforts ?? []).map(effort => effort.id)
    if (!supported.includes(level)) {
      return {
        ok: false,
        error: `Model ${latest.provider}/${latest.model} does not support "${level}". Supported: ${supported.length > 0 ? supported.join(', ') : '(none advertised)'}.`,
      }
    }
    const changed = latest.reasoningEffort !== level
    if (changed) {
      try {
        agent.model.select({ ...latest, reasoningEffort: level })
      } catch (error) {
        return { ok: false, error: `Could not set reasoning effort: ${errorText(error)}` }
      }
    }
    return { ok: true, current: latest, changed }
  }
  return {
    ok: false,
    error: 'Model selection changed while resolving reasoning effort; try again.',
  }
}

function createTool(ctx) {
  return {
  name: 'set_reasoning_effort',
  description: 'Choose this session\'s reasoning effort after judging task difficulty. Takes effect at the next model step; the current step keeps its existing effort. off = mechanical work; low = simple lookup or small edits; high = normal coding and analysis; max = complex design, hard debugging, or high-risk judgement. Use again if difficulty changes. Affects only this session; specify reasoning_effort explicitly for subagents.',
  parameters: {
    type: 'object',
    properties: {
      level: {
        type: 'string',
        enum: LEVELS,
        description: 'Reasoning effort for subsequent model steps.',
      },
    },
    required: ['level'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        level: { type: 'string' },
        changed: { type: 'boolean' },
        note: { type: 'string' },
      },
      required: ['level', 'changed', 'note'],
    },
    render(_args, value) {
      return [{ type: 'text', text: value.note }]
    },
  },
  async execute(args, exec) {
    const level = args?.level
    if (typeof level !== 'string' || !LEVELS.includes(level)) {
      throw new Error(`level must be one of: ${LEVELS.join(', ')}`)
    }
    const agent = exec.agent
    if (!agent) throw new Error('set_reasoning_effort requires an active session.')
    const result = await changeEffort(ctx, agent, level, exec.signal)
    if (!result.ok) throw new Error(result.error)
    const note = result.changed
      ? `Reasoning effort set to ${level} for the next model step (previous: ${result.current.reasoningEffort ?? 'model default'}; ${result.current.provider}/${result.current.model}).`
      : `Reasoning effort is already ${level} (${result.current.provider}/${result.current.model}).`
    return { level, changed: result.changed, note }
  },
  }
}

function createCommand(ctx) {
  return {
  name: 'effort',
  description: 'Show or set this session\'s reasoning effort (off, low, high, max)',
  input: { hint: '[off|low|high|max]' },
  async handler(invocation) {
    const agent = invocation.agent
    const current = agent?.model?.current?.()
    if (!current) {
      return { kind: 'error', text: 'No active model selection for this session.' }
    }
    const level = invocation.rawInput.trim()
    if (level.length === 0) {
      return {
        kind: 'success',
        text: `Reasoning effort: ${current.reasoningEffort ?? 'model default'} (${current.provider}/${current.model}). Use /effort off|low|high|max to change it.`,
      }
    }
    const result = await changeEffort(ctx, agent, level, invocation.signal)
    if (!result.ok) {
      return {
        kind: 'error',
        text: result.error === 'Cancelled.' ? 'Effort change cancelled.' : result.error,
      }
    }
    return {
      kind: 'success',
      text: result.changed
        ? `Reasoning effort set to ${level} for the next model step.`
        : `Reasoning effort is already ${level}.`,
    }
  },
  }
}

export function apply(ctx) {
  const tool = createTool(ctx)
  const command = createCommand(ctx)
  ctx.effect(() => ctx.tools.register(tool), 'effort-control tool')
  ctx.effect(() => ctx.commands.register(command), 'effort-control command')
}
