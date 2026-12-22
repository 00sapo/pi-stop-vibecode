import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { loadSettings } from "../../core/config.ts";
import {
  evaluateAnswer,
  fallbackQuiz,
  generateQuestions,
  type ChangeInfo,
  type Quiz,
  type QuizModel,
} from "../../core/quiz.ts";

type Model = NonNullable<ExtensionContext["model"]>;

interface ModelResponse {
  content?: Array<{ type?: string; text?: string }>;
  stopReason?: string;
  errorMessage?: string;
}

function resolveModel(ctx: ExtensionContext, spec: string | undefined): Model {
  if (!spec) {
    if (!ctx.model) throw new Error("no current model available");
    return ctx.model;
  }
  const idx = spec.indexOf("/");
  const provider = idx > 0 ? spec.slice(0, idx) : "";
  const id = idx > 0 ? spec.slice(idx + 1) : spec;
  const model = ctx.modelRegistry.find(provider, id);
  if (!model) throw new Error(`model not found: ${spec}`);
  return model;
}

export function piQuizModel(ctx: ExtensionContext, spec: string | undefined): QuizModel {
  return {
    async complete(systemPrompt, userText, maxTokens) {
      const model = resolveModel(ctx, spec);
      const response = (await ctx.modelRegistry.complete(
        model,
        {
          systemPrompt,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: userText }],
              timestamp: Date.now(),
            },
          ],
        },
        {
          signal: ctx.signal,
          maxTokens,
          cacheRetention: "none",
          sessionId: ctx.sessionManager.getSessionId(),
        },
      )) as ModelResponse;
      const text = (response.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("\n")
        .trim();
      if (!text) {
        const parts: string[] = [];
        if (response.stopReason) parts.push(`stopReason=${response.stopReason}`);
        if (response.errorMessage) parts.push(response.errorMessage);
        throw new Error(`empty response from model${parts.length ? ` (${parts.join(", ")})` : ""}`);
      }
      return text;
    },
  };
}

type QuizDone = { type: "done" } | { type: "exit" };

export async function runQuiz(
  ctx: ExtensionContext,
  limit: number,
  changes: ChangeInfo[],
  lastAssistantText: string,
): Promise<void> {
  const n = Math.max(1, Math.trunc(limit / 20));
  const settings = loadSettings();
  const result = await ctx.ui.custom<QuizDone>(
    (tui, theme, keybindings, done) => {
      let questions: Quiz[] = [];
      let index = 0;
      let warning = "";
      let phase: "loading" | "asking" | "evaluating" = "loading";
      let lastCtrlC = 0;
      let ctrlCArmed = false;
      const refresh = () => tui.requestRender();

      const editorTheme: EditorTheme = {
        borderColor: (s) => theme.fg("accent", s),
        selectList: {
          selectedPrefix: (t) => theme.fg("accent", t),
          selectedText: (t) => theme.fg("accent", t),
          description: (t) => theme.fg("muted", t),
          scrollInfo: (t) => theme.fg("dim", t),
          noMatch: (t) => theme.fg("warning", t),
        },
      };
      const editor = new Editor(tui, editorTheme);
      editor.onChange = refresh;

      const submit = async (answer: string) => {
        const quiz = questions[index];
        phase = "evaluating";
        warning = "";
        refresh();
        try {
          const verdict = await evaluateAnswer(piQuizModel(ctx, settings.evaluatorModel), quiz, answer);
          if (ctx.signal?.aborted) {
            done({ type: "done" });
            return;
          }
          if (verdict.correct) {
            const last = index === questions.length - 1;
            ctx.ui.notify(
              last ? "Correct answer. Turn unblocked." : `Correct answer (${index + 1}/${questions.length}).`,
              "info",
            );
            if (last) {
              done({ type: "done" });
              return;
            }
            index += 1;
            editor.setText("");
          } else {
            const why = verdict.feedback ? `: ${verdict.feedback}` : "";
            warning = `Wrong answer${why}. Try again.`;
            ctx.ui.notify(warning, "warning");
            editor.setText("");
          }
        } catch (err) {
          if (ctx.signal?.aborted) {
            done({ type: "done" });
            return;
          }
          warning = `Evaluation failed (${String(err)}). Try again.`;
          ctx.ui.notify(warning, "error");
          editor.setText("");
        }
        phase = "asking";
        refresh();
      };
      editor.onSubmit = (value) => {
        if (phase !== "asking") return;
        const answer = value.trim();
        if (!answer) return;
        void submit(answer);
      };

      const start = async () => {
        try {
          questions = await generateQuestions(
            piQuizModel(ctx, settings.questionModel),
            ctx.cwd,
            n,
            changes,
            lastAssistantText,
          );
        } catch (err) {
          ctx.ui.notify(`Budget: question generation failed (${String(err)}).`, "error");
          questions = fallbackQuiz(ctx.cwd, n, changes, lastAssistantText);
        }
        if (ctx.signal?.aborted) {
          done({ type: "done" });
          return;
        }
        phase = "asking";
        refresh();
      };
      void start();

      return {
        render(width: number): string[] {
          const lines: string[] = [];
          const quiz = questions[index];
          const title = quiz
            ? `Budget check (question ${index + 1} of ${questions.length}) — answer in full:\n\n${quiz.display}`
            : "Budget check — generating questions...";
          lines.push(...wrapTextWithAnsi(title, Math.max(20, width)));
          lines.push("");
          if (phase === "evaluating") lines.push(theme.fg("dim", "Evaluating..."));
          else if (phase === "loading") lines.push(theme.fg("dim", "Please wait, preparing questions..."));
          else lines.push(...editor.render(width));
          if (warning) lines.push(...wrapTextWithAnsi(warning, Math.max(20, width)));
          lines.push("");
          const hint = ctrlCArmed
            ? "Press Ctrl+C again to exit pi."
            : "Enter submits · Esc cancels · double Ctrl+C exits";
          lines.push(theme.fg("dim", hint));
          return lines;
        },
        handleInput(data: string): void {
          if (matchesKey(data, Key.ctrl("c")) || keybindings.matches(data, "app.clear")) {
            const now = Date.now();
            if (now - lastCtrlC < 1000) {
              done({ type: "exit" });
              return;
            }
            lastCtrlC = now;
            ctrlCArmed = true;
            editor.setText("");
            refresh();
            return;
          }
          if (phase !== "asking") return;
          if (matchesKey(data, Key.escape) || keybindings.matches(data, "tui.select.cancel")) {
            warning = "You must answer correctly to end the turn.";
            ctx.ui.notify(warning, "warning");
            refresh();
            return;
          }
          ctrlCArmed = false;
          editor.handleInput(data);
        },
        invalidate() {
          editor.invalidate();
        },
      };
    },
    { overlay: false, blocked: { kind: "question", message: "Waiting for your answer" } },
  );
  if (result?.type === "exit") ctx.shutdown();
}
