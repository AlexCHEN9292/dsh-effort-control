# Effort control

Adds two ways to change the reasoning effort of the current DSH session:

- **Tool `set_reasoning_effort(level)`** — lets the model choose an effort after judging task difficulty.
- **Command `/effort [off|low|high|max]`** — shows the current effort, or sets it as a manual override.

Both preserve the session's current provider and model and only replace its `reasoningEffort`.

## Install

Install this repository from GitHub with the DSH plugin manager:

`https://github.com/AlexCHEN9292/dsh-effort-control`

## Limits

- A change made during a tool step applies to the **next model step**; the step that made the change keeps its existing effort.
- It affects only the current session. Subagents use their own model selection and receive `reasoning_effort` explicitly from their caller.
- Levels are validated against the current model's advertised reasoning metadata. Unsupported levels are rejected with the supported list.
