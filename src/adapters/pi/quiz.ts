import { join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, Key, matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { loadSettings } from "../../core/config.ts";
import {
  evaluateAnswer,
  explainQuestion,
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

export function loadPiQuizSettings() {
  return loadSettings(join(getAgentDir(), "settings.json"));
}

export async function runQuiz(
  ctx: ExtensionContext,
  limit: number,
  changes: ChangeInfo[],
  lastAssistantText: string,
  onDiscard: () => void = () => {},
): Promise<void> {
  const n = Math.max(1, Math.trunc(limit / 20));
  const settings = loadPiQuizSettings();
  const result = await ctx.ui.custom<QuizDone>(
    (tui, theme, keybindings, done) => {
      let questions: Quiz[] = [];
      let index = 0;
      let warning = "";
      let explanation = "";
      let explaining = false;
      let explainSeq = 0;
      let phase: "loading" | "asking" | "evaluating" = "loading";
      let lastCtrlC = 0;
      let ctrlCArmed = false;
      let lastCtrlD = 0;
      let ctrlDArmed = false;
      let closed = false;
      const refresh = () => tui.requestRender();
      const finish = (result: QuizDone) => {
        if (closed) return;
        closed = true;
        ctx.signal?.removeEventListener("abort", abort);
        done(result);
      };
      const abort = () => finish({ type: "done" });

      const editorTheme: EditorTheme = {
        borderColor: (s) => theme.fg("muted", s),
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
          if (closed) return;
          if (verdict.correct) {
            const last = index === questions.length - 1;
            ctx.ui.notify(
              last ? "Correct answer. Turn unblocked." : `Correct answer (${index + 1}/${questions.length}).`,
              "info",
            );
            if (last) {
              finish({ type: "done" });
              return;
            }
            index += 1;
            explanation = "";
            explaining = false;
            explainSeq += 1;
            editor.setText("");
          } else {
            const why = verdict.feedback ? `: ${verdict.feedback}` : "";
            warning = `Wrong answer${why}. Try again.`;
            ctx.ui.notify(warning, "warning");
            editor.setText("");
          }
        } catch (err) {
          if (closed) return;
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

      const explain = async () => {
        const quiz = questions[index];
        if (!quiz || explaining) return;
        const seq = ++explainSeq;
        explaining = true;
        explanation = "";
        refresh();
        try {
          const text = await explainQuestion(
            piQuizModel(ctx, settings.questionModel),
            quiz,
            ctx.cwd,
            changes,
            lastAssistantText,
          );
          if (closed || seq !== explainSeq) return;
          explanation = text;
        } catch (err) {
          if (closed || seq !== explainSeq) return;
          explanation = `Explanation failed (${String(err)}).`;
        }
        explaining = false;
        refresh();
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
          if (closed) return;
          ctx.ui.notify(`Budget: question generation failed (${String(err)}).`, "error");
          questions = fallbackQuiz(ctx.cwd, n, changes, lastAssistantText);
        }
        if (closed) return;
        phase = "asking";
        refresh();
      };
      if (ctx.signal?.aborted) abort();
      else {
        ctx.signal?.addEventListener("abort", abort, { once: true });
        void start();
      }

      return {
        get focused() { return editor.focused; },
        set focused(value: boolean) { editor.focused = value; },
        render(width: number): string[] {
          const border = theme.fg("accent", "─".repeat(width));
          const lines = [border];
          const add = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
          const quiz = questions[index];
          add(theme.fg("accent", theme.bold("Budget quiz")));
          if (quiz) {
            add(theme.fg("muted", `Question ${index + 1} of ${questions.length}`));
            if (questions.length > 1) {
              const tabs = questions.map((_, i) => {
                const label = i < index ? ` ✓ Q${i + 1} ` : ` □ Q${i + 1} `;
                return i === index ? theme.bg("selectedBg", theme.fg("text", label))
                  : theme.fg(i < index ? "success" : "muted", label);
              }).join(" ");
              if (visibleWidth(tabs) <= width) lines.push(tabs);
            }
            lines.push("");
            add(theme.fg("text", quiz.display));
          }
          lines.push("");
          if (phase === "loading") add(theme.fg("dim", "Generating questions…"));
          else if (phase === "evaluating") add(theme.fg("dim", "Evaluating your answer…"));
          else {
            add(theme.fg("accent", "Your answer"));
            lines.push(...editor.render(width));
          }
          if (warning) add(theme.fg("warning", warning));
          if (phase === "asking" && explaining) add(theme.fg("dim", "Asking model for an explanation…"));
          else if (phase === "asking" && explanation) {
            add(theme.fg("accent", "Explanation"));
            add(theme.fg("text", explanation));
          }
          lines.push(border);
          if (ctrlCArmed) add(theme.fg("dim", "Press Ctrl+C again to exit Pi."));
          else if (ctrlDArmed) add(theme.fg("dim", "Press Ctrl+D again to discard changes."));
          else if (phase === "asking") add(theme.fg("dim", "Enter submits · Ctrl+S explains · Esc closes · Ctrl+D twice discards · Ctrl+C twice exits"));
          return lines;
        },
        handleInput(data: string): void {
          if (closed) return;
          if (matchesKey(data, Key.ctrl("c")) || keybindings.matches(data, "app.clear")) {
            const now = Date.now();
            if (ctrlCArmed && now - lastCtrlC < 1000) {
              finish({ type: "exit" });
              return;
            }
            lastCtrlC = now;
            ctrlCArmed = true;
            ctrlDArmed = false;
            editor.setText("");
            refresh();
            return;
          }
          if (matchesKey(data, Key.ctrl("d"))) {
            const now = Date.now();
            if (ctrlDArmed && now - lastCtrlD < 1000) {
              onDiscard();
              ctx.ui.notify("Changes discarded. Quiz exited.", "info");
              finish({ type: "done" });
              return;
            }
            lastCtrlD = now;
            ctrlDArmed = true;
            ctrlCArmed = false;
            editor.setText("");
            refresh();
            return;
          }
          if (phase !== "asking") return;
          if (matchesKey(data, Key.escape) || keybindings.matches(data, "tui.select.cancel")) {
            finish({ type: "done" });
            return;
          }
          if (matchesKey(data, Key.ctrl("s"))) {
            void explain();
            return;
          }
          ctrlCArmed = false;
          ctrlDArmed = false;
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
