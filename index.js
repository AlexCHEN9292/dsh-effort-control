import { randomUUID } from 'node:crypto'

export const name = 'effort-control'
export const inject = ['tools', 'commands', 'llm']

const LEVELS = ['off', 'low', 'high', 'max']
const LEVEL_RANK = { off: 0, low: 1, high: 2, max: 3 }
const MAX_RESOLVE_ATTEMPTS = 2
const CLASSIFIER_TIMEOUT_MS = 8000
const CLASSIFIER_MAX_TOKENS = 160

const sessionStates = new Map()
const agentStates = new WeakMap()

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function isSubagent(agent) {
  const depth = agent?.options?.subagentDepth ?? agent?.subagentDepth ?? 0
  return Number(depth) > 0
}

function stateFor(agent) {
  const sessionId = agent?.session?.id
  let state = sessionId ? sessionStates.get(sessionId) : undefined
  if (!state) state = agentStates.get(agent)
  if (!state) {
    state = {
      // New sessions start with automatic routing enabled. A user can opt out
      // for a session with /effort manual or by manually choosing a tier.
      // Child sessions still keep the tier their parent supplied initially;
      // their router only escalates above that floor.
      mode: 'auto',
      floorLevel: null,
      task: null,
      lastDecision: null,
      lastSwitch: null,
      lastClassifierError: null,
    }
    if (sessionId) sessionStates.set(sessionId, state)
    else agentStates.set(agent, state)
  }
  return state
}

function currentSelection(agent) {
  return agent?.model?.current?.()
}

async function changeEffort(ctx, agent, level, signal) {
  if (!LEVELS.includes(level)) {
    return { ok: false, error: `level must be one of: ${LEVELS.join(', ')}` }
  }
  let current = currentSelection(agent)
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
    const latest = currentSelection(agent)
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

function supportedLevels(info) {
  return (info?.reasoning?.efforts ?? []).map(effort => effort.id).filter(id => LEVELS.includes(id))
}

function pickSupportedLevel(requested, supported, current) {
  if (supported.includes(requested)) return requested
  if (requested === 'max' && supported.includes('high')) return 'high'
  if (current && supported.includes(current)) return current
  if (supported.includes('high')) return 'high'
  if (supported.includes('low')) return 'low'
  return supported[0]
}

function messageText(message) {
  if (!message || message.source?.kind !== 'user') return ''
  const blocks = Array.isArray(message.content) ? message.content : []
  return blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

function newestHumanText(messages) {
  const texts = []
  for (const message of messages ?? []) {
    if (message?.source?.kind === 'effort-control') continue
    const text = messageText(message)
    if (!text) continue
    // Runtime/plugin notices occasionally ride in the same user role. They are
    // never a reason to reclassify the task.
    if (/^\[(genui-action|effort-control|system-reminder)\]/i.test(text)) continue
    texts.push(text)
  }
  if (texts.length === 0) return ''
  return texts.join('\n').trim()
}

function isAcknowledgement(text) {
  const normalised = text
    .trim()
    .toLowerCase()
    .replace(/[\s,，.。!！?？~～、:：;；'"“”‘’()（）]+/g, '')
  return /^(好的?|好滴|知道了?|明白了?|收到|了解|行|可以|谢谢|感谢|嗯+|哦+|ok|okay|thanks?|thankyou|👍|👌)+$/.test(normalised)
}

function heuristicDecision(text, currentLevel, state) {
  const lower = text.toLowerCase()
  const previous = state.task
  if (/(根因|根本原因|疑难|复杂架构|高风险|彻底排查|全面审计|系统排查|从根上|root cause|deep debug|max\s*(effort)?)/i.test(lower)) {
    return {
      decision: 'new_task',
      level: 'max',
      category: 'diagnosis',
      reason: '任务需要深入诊断或处理高风险问题',
      task: text.slice(0, 60),
    }
  }
  if (previous && /^(继续|接着|还是不行|为什么|怎么|怎么办|这个|它|详细解释|展开|再说|再试|没成功|不行|那怎么办|然后呢)/i.test(lower)) {
    const wantsDepth = /(详细|深入|为什么|原理|根因|全面|仔细|展开|解释)/.test(lower)
    return {
      decision: 'continue_task',
      level: wantsDepth && LEVEL_RANK[currentLevel ?? 'high'] < LEVEL_RANK.high ? 'high' : (currentLevel ?? 'high'),
      category: previous.category ?? 'continuation',
      reason: '同一任务的后续消息，保持当前档位',
      task: previous.label,
    }
  }
  if (/(确认|查看|看一下|看看|核对|检查一下|发送|发邮件|写邮件|邮件|添加附件|填写|打开|截图|复制|查询|状态|status|confirm|look up)/i.test(lower)) {
    return {
      decision: 'new_task',
      level: 'low',
      category: 'routine',
      reason: '简单确认或明确的机械操作',
      task: text.slice(0, 60),
    }
  }
  if (/(规划|设计|开发|实现|重构|优化|分析|比较|总结|解释|修改|排查|调试|撰写|编写|代码|教案|教学计划|批卷|评分|架构|方案|architecture|debug|analy[sz]e)/i.test(lower)) {
    return {
      decision: 'new_task',
      level: 'high',
      category: 'analysis',
      reason: '需要规划、写作、编码或常规分析',
      task: text.slice(0, 60),
    }
  }
  if (previous && text.length <= 40) {
    return {
      decision: 'continue_task',
      level: currentLevel ?? 'high',
      category: previous.category ?? 'continuation',
      reason: '像是对当前任务的简短追问，暂不切换',
      task: previous.label,
    }
  }
  return {
    decision: 'new_task',
    level: 'high',
    category: 'analysis',
    reason: '无法确定时采用默认分析档位',
    task: text.slice(0, 60),
  }
}

const CLASSIFIER_SYSTEM = `You are the task router for a coding and office assistant. Decide whether the user's newest message starts a NEW task or CONTINUES the current task. Then choose the smallest sufficient reasoning effort for the work required by that newest message.

Effort levels:
- off: literally no reasoning; trivial acknowledgement or pure mechanical relay only
- low: simple confirmation, lookup, routine form filling, sending a prepared message, or a mechanical edit with clear instructions
- high: ordinary planning, document writing, coding, analysis, judgement, or multi-step work
- max: difficult root-cause diagnosis, complex architecture/design, high-risk or high-stakes judgement

Rules:
1. A new request unrelated to the current task is new_task. Follow-ups, answers to a question, refinements and phrases like "continue", "why", "explain in detail", "it still fails" continue the task.
2. For continue_task, never recommend a lower effort. Return the current effort unless the newest message clearly makes the task harder; then you may recommend higher.
3. For new_task, choose the effort from the newest request itself, not from the prior task.
4. If unsure, choose currentEffort for continue_task or high for new_task.
5. Explain the reason briefly in the same language as the user's message.
Return ONLY one JSON object, no markdown, with exactly these keys:
{"decision":"new_task"|"continue_task","level":"off"|"low"|"high"|"max","category":"simple|routine|analysis|diagnosis|continuation","reason":"short reason","task":"short task label"}`

function classifierPrompt(text, currentLevel, state) {
  const previous = state.task
    ? { label: state.task.label, category: state.task.category, level: state.task.level }
    : null
  return JSON.stringify({
    currentEffort: currentLevel ?? 'model default',
    currentTask: previous,
    newestMessage: text.length > 6000 ? `${text.slice(0, 6000)}…` : text,
  })
}

function parseClassifierDecision(raw, currentLevel, state, text) {
  let source = String(raw ?? '').trim()
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) source = fenced[1].trim()
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start === -1 || end <= start) return undefined
  let value
  try {
    value = JSON.parse(source.slice(start, end + 1))
  } catch {
    return undefined
  }
  if (!value || !['new_task', 'continue_task'].includes(value.decision)) return undefined
  if (!LEVELS.includes(value.level)) return undefined
  const fallbackTask = text.replace(/\s+/g, ' ').trim().slice(0, 60)
  return {
    decision: value.decision,
    level: value.level,
    category: ['simple', 'routine', 'analysis', 'diagnosis', 'continuation'].includes(value.category)
      ? value.category
      : 'analysis',
    reason: String(value.reason || '模型根据任务内容选择档位').trim().slice(0, 120),
    task: String(value.task || state.task?.label || fallbackTask).trim().slice(0, 80) || fallbackTask,
    source: 'model',
  }
}

async function classifyTask(ctx, agent, selection, text, state, signal) {
  const currentLevel = LEVELS.includes(selection.reasoningEffort) ? selection.reasoningEffort : undefined
  const fallback = {
    ...heuristicDecision(text, currentLevel, state),
    source: 'rules',
  }
  let info
  try {
    info = await ctx.llm.resolveModelInfo(selection.provider, selection.model, signal)
  } catch (error) {
    state.lastClassifierError = errorText(error)
    return fallback
  }
  const supported = supportedLevels(info)
  const auxEffort = ['off', 'low', 'high'].find(level => supported.includes(level))
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason ?? new Error('Cancelled.'))
  if (signal) {
    if (signal.aborted) return fallback
    signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(
    () => controller.abort(new Error('Effort classifier timed out.')),
    CLASSIFIER_TIMEOUT_MS,
  )
  let raw = ''
  try {
    const request = {
      provider: selection.provider,
      model: selection.model,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: classifierPrompt(text, currentLevel, state) }],
      }],
      system: CLASSIFIER_SYSTEM,
      maxTokens: CLASSIFIER_MAX_TOKENS,
      temperature: 0,
      signal: controller.signal,
    }
    if (auxEffort) request.reasoningEffort = auxEffort
    for await (const chunk of ctx.llm.stream(request)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
    }
  } catch (error) {
    state.lastClassifierError = errorText(error)
    return fallback
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  if (signal?.aborted) return fallback
  const parsed = parseClassifierDecision(raw, currentLevel, state, text)
  if (!parsed) {
    state.lastClassifierError = 'Effort classifier returned an invalid response.'
    return fallback
  }
  state.lastClassifierError = null
  return parsed
}

function isChinese(text) {
  return /[\u3400-\u9fff]/.test(text)
}

function noticeMessage(text, from, to, plan, isChild) {
  const summary = `effort-control auto: ${from} → ${to}`
  const body = isChinese(text)
    ? `[effort-control] 自动推理强度：${from} → ${to}（${plan.decision === 'new_task' ? '新任务' : '同一任务继续'}；${plan.reason}）`
    : `[effort-control] Auto reasoning effort: ${from} → ${to} (${plan.decision === 'new_task' ? 'new task' : 'task continuation'}; ${plan.reason})`
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: {
      kind: 'effort-control',
      form: 'notice',
      summary: summary.slice(0, 120),
    },
  }
  return isChild ? undefined : message
}

async function autoPreStep(ctx, event, next) {
  const decision = await next()
  if (decision.kind !== 'enter' || event.signal?.aborted) return decision
  const text = newestHumanText(decision.messages ?? event.messages)
  if (!text) return decision
  const agent = event.agent
  const state = stateFor(agent)
  if (state.mode !== 'auto') return decision

  if (isAcknowledgement(text)) {
    state.lastDecision = {
      decision: 'continue_task',
      level: LEVELS.includes(event.modelSelection?.reasoningEffort)
        ? event.modelSelection.reasoningEffort
        : 'unchanged',
      category: 'acknowledgement',
      reason: '简短确认，无需切换档位',
      task: state.task?.label,
      source: 'acknowledgement',
      at: new Date().toISOString(),
    }
    return decision
  }

  const selection = event.modelSelection ?? currentSelection(agent)
  if (!selection) return decision
  const currentLevel = LEVELS.includes(selection.reasoningEffort) ? selection.reasoningEffort : undefined

  // The first prompt of a delegated child is the task the parent already
  // priced by choosing an explicit reasoning_effort. Do not spend a classifier
  // call or override that choice here. Automatic routing begins with later
  // steering/follow-up messages and can only escalate above this initial tier.
  if (isSubagent(agent) && !state.task) {
    const label = text.replace(/\s+/g, ' ').trim().slice(0, 80)
    state.floorLevel = currentLevel ?? null
    state.task = {
      label,
      category: 'delegated',
      level: currentLevel ?? 'model default',
      startedAt: new Date().toISOString(),
    }
    state.lastDecision = {
      decision: 'new_task',
      level: currentLevel ?? 'unchanged',
      category: 'delegated',
      reason: '子智能体首个任务沿用父级显式指定的档位',
      task: label,
      source: 'delegated_initial',
      at: new Date().toISOString(),
    }
    return decision
  }

  const plan = await classifyTask(ctx, agent, selection, text, state, event.signal)
  if (event.signal?.aborted) return decision

  if (!state.task && plan.decision === 'continue_task') {
    plan.decision = 'new_task'
    plan.reason = plan.reason || '开始当前任务'
  }
  let requested = plan.level

  // A child starts from the tier its parent explicitly chose. Automatic
  // routing may escalate that child when its work gets harder, but it must
  // never silently downgrade a carefully selected grading/analysis tier.
  if (isSubagent(agent) && state.mode === 'auto') {
    if (!state.floorLevel && currentLevel) state.floorLevel = currentLevel
    if (state.floorLevel && LEVEL_RANK[requested] < LEVEL_RANK[state.floorLevel]) {
      requested = state.floorLevel
    }
  }

  if (plan.decision === 'continue_task' && state.task) {
    if (currentLevel) {
      // Continuing work never downgrades automatically. It may only escalate
      // when the new message genuinely makes the task harder.
      requested = LEVEL_RANK[plan.level] > LEVEL_RANK[currentLevel] ? plan.level : currentLevel
    } else {
      // An unspecified selection means the adapter default. Keep that default
      // for ordinary follow-ups; only an explicit max recommendation changes it.
      requested = plan.level === 'max' ? 'max' : undefined
    }
  }

  state.lastDecision = {
    ...plan,
    current: currentLevel ?? 'model default',
    requested: requested ?? currentLevel ?? 'unchanged',
    at: new Date().toISOString(),
  }

  if (!requested) {
    if (state.task) state.task.level = currentLevel ?? state.task.level
    return decision
  }

  let target = requested
  if (currentLevel !== target) {
    let info
    try {
      info = await ctx.llm.resolveModelInfo(selection.provider, selection.model, event.signal)
    } catch (error) {
      state.lastClassifierError = errorText(error)
      return decision
    }
    const supported = supportedLevels(info)
    if (supported.length > 0) {
      target = pickSupportedLevel(requested, supported, currentLevel)
      if (!target) return decision
    }
    const changed = await changeEffort(ctx, agent, target, event.signal)
    if (!changed.ok) {
      state.lastClassifierError = changed.error
      return decision
    }
    // `selection` captured by preStep is the same object the loop later uses
    // for this request. changeEffort updates the durable selection; this
    // updates the already-captured request selection so the switch applies to
    // the model call that is about to start, not one turn later.
    selection.reasoningEffort = target
    if (event.modelSelection && event.modelSelection !== selection) {
      event.modelSelection.reasoningEffort = target
    }
    const from = currentLevel ?? 'model default'
    const switched = {
      from,
      to: target,
      reason: plan.reason,
      category: plan.category,
      decision: plan.decision,
      at: new Date().toISOString(),
    }
    state.lastSwitch = switched
    state.task = {
      label: plan.decision === 'new_task'
        ? plan.task
        : (state.task?.label ?? plan.task),
      category: plan.category,
      level: target,
      startedAt: plan.decision === 'new_task' ? switched.at : (state.task?.startedAt ?? switched.at),
    }
    const notice = noticeMessage(text, from, target, plan, isSubagent(agent))
    if (!notice) return decision
    return { ...decision, messages: [...decision.messages, notice] }
  }

  if (plan.decision === 'new_task' || !state.task) {
    state.task = {
      label: plan.task,
      category: plan.category,
      level: currentLevel ?? 'model default',
      startedAt: new Date().toISOString(),
    }
  } else {
    state.task.level = currentLevel ?? state.task.level
  }
  return decision
}

function createTool(ctx) {
  return {
    name: 'set_reasoning_effort',
    description: 'Manual override for this session\'s reasoning effort. Choose a level after judging task difficulty; using this tool pauses automatic routing for this session. Takes effect at the next model step; the current step keeps its existing effort. off = mechanical work; low = simple lookup or small edits; high = normal coding and analysis; max = complex design, hard debugging, or high-risk judgement. Use again if difficulty changes. Affects only this session; specify reasoning_effort explicitly for subagents.',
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
      const state = stateFor(agent)
      const wasAuto = state.mode === 'auto'
      state.mode = 'manual'
      const result = await changeEffort(ctx, agent, level, exec.signal)
      if (!result.ok) {
        if (wasAuto) state.mode = 'auto'
        throw new Error(result.error)
      }
      if (result.changed) {
        state.lastSwitch = {
          from: result.current.reasoningEffort ?? 'model default',
          to: level,
          reason: 'manual tool override',
          category: 'manual',
          decision: 'manual',
          at: new Date().toISOString(),
        }
      }
      const note = result.changed
        ? `Reasoning effort set to ${level} for the next model step (previous: ${result.current.reasoningEffort ?? 'model default'}; ${result.current.provider}/${result.current.model}).${wasAuto ? ' Automatic routing is now paused.' : ''}`
        : `Reasoning effort is already ${level} (${result.current.provider}/${result.current.model}).${wasAuto ? ' Automatic routing is now paused.' : ''}`
      return { level, changed: result.changed, note }
    },
  }
}

function createCommand(ctx) {
  return {
    name: 'effort',
    description: 'Show or set this session\'s reasoning effort (off, low, high, max, auto, manual)',
    input: { hint: '[off|low|high|max|auto|manual]' },
    async handler(invocation) {
      const agent = invocation.agent
      const current = agent?.model?.current?.()
      if (!current) {
        return { kind: 'error', text: 'No active model selection for this session.' }
      }
      const state = stateFor(agent)
      const input = String(invocation.rawInput ?? '').trim().toLowerCase()
      if (input.length === 0) {
        const last = state.lastDecision
        const detail = state.mode === 'auto' && last
          ? ` Last auto decision: ${last.decision} → ${last.level} (${last.reason}; classifier=${last.source}).`
          : ''
        return {
          kind: 'success',
          text: `Reasoning effort: ${current.reasoningEffort ?? 'model default'} (${current.provider}/${current.model}). Mode: ${state.mode}.${detail} Use /effort off|low|high|max|auto|manual.`,
        }
      }
      if (input === 'auto') {
        state.mode = 'auto'
        state.floorLevel = null
        state.task = null
        state.lastDecision = null
        state.lastClassifierError = null
        return {
          kind: 'success',
          text: 'Automatic effort routing enabled for this session. The next substantive user message will be classified before the model responds.',
        }
      }
      if (input === 'manual') {
        state.mode = 'manual'
        return {
          kind: 'success',
          text: `Automatic effort routing disabled. Reasoning effort remains ${current.reasoningEffort ?? 'model default'}.`,
        }
      }
      const result = await changeEffort(ctx, agent, input, invocation.signal)
      if (!result.ok) {
        return {
          kind: 'error',
          text: result.error === 'Cancelled.'
            ? 'Effort change cancelled.'
            : input === 'medium'
              ? `effort must be one of: ${LEVELS.join(', ')}, auto, manual`
              : result.error,
        }
      }
      state.mode = 'manual'
      if (result.changed) {
        state.lastSwitch = {
          from: result.current.reasoningEffort ?? 'model default',
          to: input,
          reason: 'manual command override',
          category: 'manual',
          decision: 'manual',
          at: new Date().toISOString(),
        }
      }
      return {
        kind: 'success',
        text: result.changed
          ? `Reasoning effort set to ${input} for the next model step. Mode: manual.`
          : `Reasoning effort is already ${input}. Mode: manual.`,
      }
    },
  }
}

export function apply(ctx) {
  const tool = createTool(ctx)
  const command = createCommand(ctx)
  ctx.effect(() => ctx.tools.register(tool), 'effort-control tool')
  ctx.effect(() => ctx.commands.register(command), 'effort-control command')
  ctx.effect(
    () => ctx.on('agent/pre-step', (event, next) => autoPreStep(ctx, event, next), { prepend: true }),
    'effort-control automatic routing',
  )
}
