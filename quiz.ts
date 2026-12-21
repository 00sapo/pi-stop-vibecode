import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadSettings, type Settings } from "./config.ts";

export interface ChangeInfo {
  tool: string;
  path: string;
  lines: number;
  code?: string;
}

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

async function callModel(
  ctx: ExtensionContext,
  model: Model,
  systemPrompt: string,
  userText: string,
  maxTokens: number,
): Promise<string> {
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
}

const QUESTION_SYSTEM =
  "You are a university programming examiner. You receive the changes just made and the current code of the touched files. Generate exactly N multiple-choice questions (4 options A-D, only one correct) SPECIFIC to the given code. Rules: every question must be about a concrete, named element of the code (function, class, method, type, field, constant, branch, condition, return value, edge case) and cite the exact identifiers present in the code; questions must be verifiable by reading the code and non-trivial; do not ask generic questions such as 'explain the architecture of the change' or 'explain the unclear mechanism'; alternate questions about signatures/types and questions about behavior. Write questions, options and explanations in English. Respond ONLY with valid JSON, no markdown, in this format: " +
  '{"questions":[{"question":"...","options":["A) ...","B) ...","C) ...","D) ..."],"answer":"A","explanation":"..."}]}';

const EVAL_SYSTEM =
  "You grade a user's free-form answer to questions about a code change. You have the questions, the options, the correct answer and the explanation. Consider the answer correct if it shows the required knowledge, even if it does not name the letter. Write the feedback in English. Respond only with JSON: " +
  '{"correct": true|false, "feedback": "brief explanation in English"}';

export interface Quiz {
  display: string;
  grading: string;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... truncated]`;
}

function buildCodeContext(
  ctx: ExtensionContext,
  changes: ChangeInfo[],
  lastAssistantText: string,
): string {
  const parts: string[] = [];
  const fullFiles = new Set<string>();
  let total = 0;

  for (const change of changes) {
    const header = `### ${change.tool}: ${change.path} (${change.lines} lines)`;
    const block: string[] = [header];
    if (change.code) block.push(`Change:\n${clip(change.code, 4000)}`);
    if (!fullFiles.has(change.path)) {
      fullFiles.add(change.path);
      try {
        const abs = resolve(ctx.cwd, change.path);
        const content = readFileSync(abs, "utf8");
        block.push(`Current file content:\n${clip(content, 8000)}`);
      } catch {
        // unreadable file: keep the change
      }
    }
    const text = block.join("\n");
    if (total + text.length > 24000) {
      parts.push("### (other changes omitted for space)");
      break;
    }
    parts.push(text);
    total += text.length;
  }

  if (lastAssistantText.trim()) {
    parts.push(`### Last assistant response\n${clip(lastAssistantText.trim(), 4000)}`);
  }
  return parts.join("\n\n");
}

interface ParsedQuestion {
  question: string;
  options: string[];
  answer?: string;
  explanation?: string;
}

function parseQuestions(text: string, n: number): ParsedQuestion[] | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const raw = (parsed as { questions?: unknown }).questions;
  if (!Array.isArray(raw)) return null;
  const questions: ParsedQuestion[] = [];
  for (const item of raw) {
    const q = (item ?? {}) as Record<string, unknown>;
    if (typeof q.question !== "string" || !q.question.trim()) continue;
    const opts = Array.isArray(q.options)
      ? q.options.filter((o): o is string => typeof o === "string" && o.trim() !== "")
      : [];
    if (opts.length < 2) continue;
    questions.push({
      question: q.question.trim(),
      options: opts,
      answer: typeof q.answer === "string" ? q.answer.trim() : undefined,
      explanation: typeof q.explanation === "string" ? q.explanation.trim() : undefined,
    });
  }
  if (questions.length === 0) return null;
  return questions.slice(0, n);
}

function fallbackQuestions(n: number, changes: ChangeInfo[], codeContext: string): string[] {
  const names = new Set<string>();
  const re = /(?:function|class|interface|type|enum|const|let)\s+([A-Za-z_$][\w$]*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(codeContext)) !== null && names.size < 12) names.add(match[1]);
  const symbolList = [...names];
  const files = [...new Set(changes.map((c) => c.path))];
  const file = files[0] ?? "the modified file";
  const pool: string[] = [];
  for (const name of symbolList) {
    pool.push(
      `What are the signature (parameters and return type) and behavior of \`${name}\` in \`${file}\`?`,
    );
    if (pool.length >= n) break;
  }
  const extras = [`In \`${file}\`, which functions or classes were added or modified? Report their names and signatures.`, `In \`${file}\`, describe a branch or edge case of the modified code and name the identifier involved.`, `Which data types appear in the signatures of the modified code in \`${file}\`? Cite the exact names.`];
  for (const extra of extras) {
    if (pool.length >= n) break;
    pool.push(extra);
  }
  return pool.slice(0, Math.max(1, n));
}

function toQuizzes(questions: ParsedQuestion[]): Quiz[] {
  return questions.map((q) => ({
    display: q.question,
    grading: JSON.stringify(q, null, 2),
  }));
}

export async function generateQuestions(
  ctx: ExtensionContext,
  settings: Settings,
  n: number,
  changes: ChangeInfo[],
  lastAssistantText: string,
): Promise<Quiz[]> {
  const codeContext = buildCodeContext(ctx, changes, lastAssistantText);
  const model = resolveModel(ctx, settings.questionModel);
  const changeList = changes
    .map((c) => `- ${c.tool}: ${c.path} (${c.lines} lines)`)
    .join("\n");
  const userText =
    `Generate exactly ${n} multiple-choice questions specific to the following code.\n\n` + `Changes:\n${changeList}\n\n` + `Code:\n${codeContext}`;

  const raw = await callModel(ctx, model, QUESTION_SYSTEM, userText, 8192);
  const parsed = parseQuestions(raw, n);
  if (parsed) return toQuizzes(parsed);
  const fallback = fallbackQuestions(n, changes, codeContext);
  if (!raw || raw.trimStart().startsWith("{")) {
    return fallback.map((q) => ({ display: q, grading: q }));
  }
  return [{ display: raw, grading: raw }];
}

export async function evaluateAnswer(
  ctx: ExtensionContext,
  settings: Settings,
  quiz: Quiz,
  answer: string,
): Promise<{ correct: boolean; feedback: string }> {
  const model = resolveModel(ctx, settings.evaluatorModel);
  const text = await callModel(
    ctx,
    model,
    EVAL_SYSTEM,
    `Questions and answer key:\n${quiz.grading}\n\nUser's free-form answer:\n${answer}`,
    4096,
  );
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]) as { correct?: unknown; feedback?: unknown };
      return {
        correct: parsed.correct === true,
        feedback: typeof parsed.feedback === "string" ? parsed.feedback : "",
      };
    } catch {
      // fallback below
    }
  }
  const correct = /\b(correct|ok)\b/i.test(text) && !/\b(incorrect|wrong)\b/i.test(text);
  return { correct, feedback: text };
}

type QuizDone = { type: "done" } | { type: "exit" };

function wrapLine(line: string, width: number): string[] {
  if (line.length <= width) return [line];
  const out: string[] = [];
  let rest = line;
  while (rest.length > width) {
    let cut = rest.lastIndexOf(" ", width);
    if (cut <= 0) cut = width;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, "");
  }
  if (rest) out.push(rest);
  return out;
}

export async function runQuiz(
  ctx: ExtensionContext,
  limit: number,
  changes: ChangeInfo[],
  lastAssistantText: string,
): Promise<void> {
  const n = Math.max(1, Math.trunc(limit / 20));
  const settings = loadSettings();
  const result = await ctx.ui.custom<QuizDone>((tui, theme, keybindings, done) => {
    let questions: Quiz[] = [];
    let index = 0;
    let value = "";
    let warning = "";
    let phase: "loading" | "asking" | "evaluating" = "loading";
    let cachedWidth: number | undefined;
    let cachedLines: string[] | undefined;
    let lastCtrlC = 0;
    let ctrlCArmed = false;
    const invalidate = () => {
      cachedWidth = undefined;
      cachedLines = undefined;
    };
    const refresh = () => {
      invalidate();
      tui.requestRender();
    };
    const start = async () => {
      try {
        questions = await generateQuestions(ctx, settings, n, changes, lastAssistantText);
      } catch (err) {
        ctx.ui.notify(`Budget: question generation failed (${String(err)}).`, "error");
        const codeContext = buildCodeContext(ctx, changes, lastAssistantText);
        const fallback = fallbackQuestions(n, changes, codeContext);
        questions = fallback.map((q) => ({ display: q, grading: q }));
      }
      if (ctx.signal?.aborted) {
        done({ type: "done" });
        return;
      }
      phase = "asking";
      refresh();
    };
    const submit = async (answer: string) => {
      const quiz = questions[index];
      phase = "evaluating";
      warning = "";
      refresh();
      try {
        const verdict = await evaluateAnswer(ctx, settings, quiz, answer);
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
          value = "";
        } else {
          const why = verdict.feedback ? `: ${verdict.feedback}` : "";
          warning = `Wrong answer${why}. Try again.`;
          ctx.ui.notify(warning, "warning");
          value = "";
        }
      } catch (err) {
        if (ctx.signal?.aborted) {
          done({ type: "done" });
          return;
        }
        warning = `Evaluation failed (${String(err)}). Try again.`;
        ctx.ui.notify(warning, "error");
        value = "";
      }
      phase = "asking";
      refresh();
    };
    void start();
    return {
      render(width: number): string[] {
        if (cachedLines && cachedWidth === width) return cachedLines;
        const safeWidth = Math.max(20, width);
        const lines: string[] = [];
        const quiz = questions[index];
        const title = quiz
          ? `Budget check (question ${index + 1} of ${questions.length}) — answer in full:\n\n${quiz.display}`
          : "Budget check — generating questions...";
        for (const raw of title.split("\n")) {
          for (const wrapped of wrapLine(raw, safeWidth)) lines.push(wrapped);
        }
        lines.push("");
        if (phase === "evaluating") lines.push(theme.fg("dim", "Evaluating..."));
        else if (phase === "loading") lines.push(theme.fg("dim", "Please wait, preparing questions..."));
        else {
          const shown = value === "" ? theme.fg("dim", "...") : value;
          for (const wrapped of wrapLine(`> ${shown}█`, safeWidth)) lines.push(wrapped);
        }
        if (warning) for (const wrapped of wrapLine(warning, safeWidth)) lines.push(wrapped);
        lines.push("");
        const hint = ctrlCArmed
          ? "Press Ctrl+C again to exit pi."
          : "Enter submits · Esc cancels · double Ctrl+C exits";
        lines.push(theme.fg("dim", hint));
        cachedWidth = width;
        cachedLines = lines;
        return lines;
      },
      handleInput(data: string): void {
        if (data === "\x03" || keybindings.matches(data, "app.clear")) {
          const now = Date.now();
          if (now - lastCtrlC < 1000) {
            done({ type: "exit" });
            return;
          }
          lastCtrlC = now;
          ctrlCArmed = true;
          value = "";
          refresh();
          return;
        }
        if (phase !== "asking") return;
        if (keybindings.matches(data, "tui.input.submit") || data === "\r" || data === "\n") {
          void submit(value.trim());
          return;
        }
        if (data === "\x1b" || keybindings.matches(data, "tui.select.cancel")) {
          warning = "You must answer correctly to end the turn.";
          ctx.ui.notify(warning, "warning");
          refresh();
          return;
        }
        if (data === "\x7f" || data === "\b") value = value.slice(0, -1);
        else if (data === "\x15") value = "";
        else if (data.startsWith("\x1b")) return;
        else {
          const clean = data.replace(/[\x00-\x1f\x7f]/g, " ");
          if (clean) value += clean;
        }
        ctrlCArmed = false;
        refresh();
      },
      invalidate,
    };
  });
  if (result?.type === "exit") ctx.shutdown();
}
