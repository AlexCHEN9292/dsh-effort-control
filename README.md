# Effort control

Adds explicit and automatic reasoning-effort routing to DSH while preserving the session's provider and model.

## What it provides

- **Tool `set_reasoning_effort(level)`** — manual override. Accepts `off`, `low`, `high` or `max`; pauses automatic routing for that session.
- **Command `/effort [off|low|high|max|auto|manual]`** — inspect the current tier, set a manual tier, enable automatic routing, or turn automatic routing off.
- **Automatic routing** — classifies a new substantive task into one of the four levels. Continuations may escalate when work gets harder but never downgrade automatically.

## Modes

### Automatic (default)

Every new main or child session starts in automatic mode; no `/effort auto` is needed after creating a session. The first substantive main-session message is classified before the model request starts. Use `/effort manual` (or set a tier explicitly) to opt out for that session.

### Manual

The session stays at its selected tier until the model uses the tool or the user runs `/effort <level>`. Tool overrides and automatic routing are mutually exclusive: a manual tool override pauses automatic routing.

### Automatic routing

Run `/effort auto`. Before each substantive new user message the plugin classifies the task and, if needed, switches the current selection before that model request starts.

- A **new task** may move to any tier, including down.
- A **continuation** never moves down. It stays put or escalates when the newest message clearly makes the job harder.
- Acknowledgements such as “ok” or “谢谢” and plugin notices are skipped without a classifier call.
- A switch adds one compact notice in the main session. Child sessions switch silently.
- `/effort manual` leaves the current tier unchanged and disables automatic routing. `/effort <level>` both sets the tier and selects manual mode.

### Subagents

Subagents default to automatic routing, but **the parent-supplied initial tier is authoritative**:

- The first prompt arrives with an explicit `reasoning_effort` from the parent. It is kept as-is, with no classifier call.
- Later steering/follow-up messages may escalate above that initial floor, but never downgrade below it.
- Set `reasoning_effort` explicitly on every `subagent` call. Do not rely on inheritance.

This is useful for grading and other workflows where the parent deliberately chooses `high` for a judgement task and must not have automatic routing silently replace it.

## Classifier and cost controls

- Uses the session's current provider/model, a small JSON contract, `maxTokens: 160`, and the lowest thinking setting (`reasoning_effort: off` where advertised, otherwise disabled).
- The request contains only the newest substantive user message and a short summary of the active task (label, category, current tier). It does not send prior conversation history, tools, or workspace files.
- Network timeout is 8 seconds. Abort cancels it. Invalid output or a failed call falls back to conservative local rules; the original user message always continues.
- If the model does not advertise a level, automatic routing maps `max` to a supported lower tier, otherwise keeps the current supported tier, or falls back to `high`/`low`. A model without advertised reasoning metadata is left unchanged automatically; manual selection still returns the model's validation error.
- In manual mode or for an acknowledgement, no classifier request is made.

## Install

Install from GitHub with the DSH plugin manager:

`https://github.com/AlexCHEN9292/dsh-effort-control`

## Limits

- A change made during a step applies to that request's selection when automatic routing runs in `agent/pre-step`; manual tool changes apply from the next model step. The current model response cannot rewrite its own already-started request.
- Automatic routing changes only the current session's selection. Each subagent has its own selection; the parent must pass initial effort explicitly.
- Supported levels are fixed at `off`, `low`, `high`, and `max` (the DeepSeek scale). Unsupported levels are rejected or mapped to the nearest supported level depending on whether they came from a manual or automatic request.
- If the provider/model changes while a manual change is resolving, it revalidates against the latest selection instead of overwriting it.
- Automatic routing is heuristic, not a guarantee of optimal cost. Use `/effort manual` for deterministic batch jobs or sessions that should not be reclassified.
