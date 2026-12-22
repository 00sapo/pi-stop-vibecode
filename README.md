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

The core lives in `src/core` (harness-agnostic); `src/adapters/pi` binds it to Pi. Add `src/adapters/<harness>` for other harnesses.
