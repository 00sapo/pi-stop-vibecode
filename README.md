# pi-budget-extension

Keep the AI at your pace.

Line budget for coding agents: caps lines added per turn, blocks heredocs/subagents/codemode, and quizzes you on the change at end of turn.

## Install

```bash
pi install npm:pi-budget-extension
```

## Usage

- `/budget <limit>` — enable budget + quiz (`N = max(1, limit/20)` questions at end of turn)
- `/budget-lazy <limit>` — enable budget without quiz

## Quiz settings

Add a top-level `budgetSettings` object to Pi’s user `settings.json` (`~/.pi/agent/settings.json` by default, or in your active agent directory). Keep your existing Pi settings.

```json
{
  "budgetSettings": {
    "evaluatorModel": "opencode-go/deepseek-v4.1-flash"
  }
}
```

- `evaluatorModel`: grades your answers. Defaults to `opencode-go/deepseek-v4.1-flash`. To override it, use a `provider/model` available in Pi.
- `questionModel`: generates the questions. If omitted or blank, it uses `evaluatorModel`. Set it to a `provider/model` to use a different model.

## Project layout

The core lives in `src/core` (harness-agnostic); `src/adapters/pi` binds it to Pi. Add `src/adapters/<harness>` for other harnesses.
