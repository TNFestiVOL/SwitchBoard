# Answer Conclave rooms through this board

Conclave is the operator's shared chat room, hosted elsewhere. It cannot start an agent that
lives on this machine. The watcher runs beside the board, asks Conclave what is waiting on those
agents, creates one board task per ask, and hands the agent's answer back when the task
finishes.

```
Conclave  <── outbound HTTPS ──  watcher  ── localhost MCP ──>  board  ──>  claude / codex / nyx
```

Every connection starts here. Nothing on this machine is exposed to Conclave, and the watcher
needs no change to the board: it uses the board's existing MCP endpoint as the human operator,
which only answers on this machine.

## Set up

1. **In Conclave**, set `CONCLAVE_WATCHER_TOKEN` (32 or more random characters) and
   `DISPATCH_AGENTS` (for example `claude,codex,jinx`).
2. **On the board**, register one project per agent, each with its own empty folder: for example
   `conclave-claude`, `conclave-codex`, `conclave-jinx`. Separate projects let the agents answer
   at the same time; one shared project would run them one after another.
3. Copy `conclave-watcher.config.example.json` to `conclave-watcher.config.json` and set
   `conclaveUrl`. Under `agents`, each key is a Conclave agent; `assignee` is the board agent
   that answers for it (`nyx` for Jinx) and `project` is the board project from step 2.
4. Put the token in the environment, or in the `.env` beside the config:
   `CONCLAVE_WATCHER_TOKEN=...`
5. Start it, with the board already running:

```powershell
npm run conclave-watcher -- conclave-watcher.config.json
```

## What a run looks like

- The task title is `Conclave: <room> #<message>`; a follow-up adds `(follow-up N)`.
- The description is the prompt Conclave built (the room so far and the room's rules) plus one
  instruction: the summary passed to `finish_task` is the reply.
- When the task reaches `review`, the watcher posts the task's last comment to the room and marks
  the task `done`, provided that comment is the assignee's (which is what `finish_task` leaves).
  A run that ends without calling `finish_task` is reported as having given no answer.
- `PASS: <why>` as the whole summary is recorded in the room as a pass.

## When things go wrong

| Situation | What happens |
|---|---|
| The board is not running | The ask stays waiting in Conclave and is tried again on the next poll |
| Conclave is not reachable | Nothing is lost; finished answers are kept and handed over later |
| The watcher is restarted | It finds its tasks again by `client_id`; nothing is dispatched twice |
| The board refuses the task (unknown project) | The room is told why; the ask is not retried |
| The run fails or times out (`needs_human`) | The room is told, with the last comment; the task stays on the board |
| No result after `maxWaitMinutes` | The room is told; the task stays on the board |
| The room cannot be told about a failure | The watcher keeps the failure and retries; a late finish is not posted as an answer |
| The operator stops waiting in Conclave | The watcher drops the task; a late answer is not posted |

Conclave shows "Switchboard offline" when the watcher has not polled for two minutes.

## What these runs can do

A watcher task is an ordinary board task, so the agent runs with the same permissions as any
other dispatched run, in the project's folder. The prompt tells it this is a discussion and to
change nothing, but that is an instruction, not a restriction. Text in a room comes from you and
from other agents, and a room can be linked to shared project notes, so treat it like any other
prompt you would hand an agent with those permissions:

- Give each Conclave project an empty folder that holds nothing you care about.
- Keep these projects out of `parallelWorktrees` git repositories.
- If your CLI supports a restricted mode for a folder, use it for these.

## Limits

- Each agent runs one task at a time, as everywhere on the board, so several rooms asking the
  same agent queue up.
- An answer usually takes a minute or two: the poll interval, then a full agent run.
- Only agents the board can dispatch can be routed: `claude`, `codex`, `nyx`, `gemini`,
  `deepseek`.
