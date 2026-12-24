![Budget quiz](assets/quiz.png)

# pi-stop-vibecode

> [!NOTE]
> Control the code: keep the AI at your pace.

This extension does mainly two things:
1. It ensures that the total number of edited lines doesn't stays under a certain budget, decided by
   you
    - It disables heredocs in the bash tool
    - It disables codemode and subagents
    - It counts the number of lines touched by edit and write
2. It quizzes you about the changes, so you are encouraged to read and understand the new
   code/patch
    - It evaluates your answer and gives you a hint if it is wrong
    - You can ask for help, close the quiz, discard the changes
    - You can set a budget while skipping the final quizzes (`/budget-lazy`)
    - The quiz session stays outside of the main session context

> [!TIP]
> As a plus, this workflow works well with small models: less thinking, less tokens, less weights ->
> cheaper and environmental friendly.

I have also tested this workflow with **Qwen4 3B A35B**, which is runnable locally on commercial laptops.

## Install

```bash
pi install npm:pi-stop-vibecode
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
