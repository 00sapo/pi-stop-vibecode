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
    if (!ctx.model) throw new Error("nessun modello corrente disponibile");
    return ctx.model;
  }
  const idx = spec.indexOf("/");
  const provider = idx > 0 ? spec.slice(0, idx) : "";
  const id = idx > 0 ? spec.slice(idx + 1) : spec;
  const model = ctx.modelRegistry.find(provider, id);
  if (!model) throw new Error(`modello non trovato: ${spec}`);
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
    throw new Error(`risposta vuota dal modello${parts.length ? ` (${parts.join(", ")})` : ""}`);
  }
  return text;
}

const QUESTION_SYSTEM =
  "Sei un esaminatore universitario di programmazione. Ricevi le modifiche appena fatte e il codice " +
  "attuale dei file toccati. Genera esattamente N domande a risposta multipla (4 opzioni A-D, una sola " +
  "corretta) SPECIFICHE per il codice fornito. Regole: ogni domanda deve riguardare un elemento concreto " +
  "e nominato del codice (funzione, classe, metodo, tipo, campo, costante, ramo, condizione, valore di " +
  "ritorno, caso limite) e citare gli identificatori esatti presenti nel codice; le domande devono essere " +
  "verificabili leggendo il codice e non banali; vieta domande generiche tipo 'spiega l'architettura della " +
  "modifica' o 'spiega il meccanismo poco chiaro'; alterna domande su firma/tipi e domande su comportamento. " +
  "Rispondi SOLO con JSON valido, senza markdown, in questo formato: " +
  '{"questions":[{"question":"...","options":["A) ...","B) ...","C) ...","D) ..."],' +
  '"answer":"A","explanation":"..."}]}';

const EVAL_SYSTEM =
  "Valuti la risposta libera di un utente a domande su una modifica di codice. Hai le domande, le opzioni, " +
  "la risposta corretta e la spiegazione. Considera corretta la risposta se dimostra la conoscenza richiesta, " +
  "anche se non indica la lettera. Rispondi solo con JSON: " +
  '{"correct": true|false, "feedback": "breve spiegazione in italiano"}';

export interface Quiz {
  display: string;
  grading: string;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... troncato]`;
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
    const header = `### ${change.tool}: ${change.path} (${change.lines} righe)`;
    const block: string[] = [header];
    if (change.code) block.push(`Modifica:\n${clip(change.code, 4000)}`);
    if (!fullFiles.has(change.path)) {
      fullFiles.add(change.path);
      try {
        const abs = resolve(ctx.cwd, change.path);
        const content = readFileSync(abs, "utf8");
        block.push(`Contenuto attuale del file:\n${clip(content, 8000)}`);
      } catch {
        // file non leggibile: resta la modifica
      }
    }
    const text = block.join("\n");
    if (total + text.length > 24000) {
      parts.push("### (altre modifiche omesse per spazio)");
      break;
    }
    parts.push(text);
    total += text.length;
  }

  if (lastAssistantText.trim()) {
    parts.push(`### Ultima risposta dell'assistente\n${clip(lastAssistantText.trim(), 4000)}`);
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
  const file = files[0] ?? "il file modificato";
  const pool: string[] = [];
  for (const name of symbolList) {
    pool.push(
      `Quali sono la firma (parametri e tipo di ritorno) e il comportamento di \`${name}\` in \`${file}\`?`,
    );
    if (pool.length >= n) break;
  }
  const extras = [
    `In \`${file}\`, quali funzioni o classi sono state aggiunte o modificate? Riporta i loro nomi e le firme.`,
    `In \`${file}\`, descrivi un ramo o caso limite del codice modificato e indica l'identificatore coinvolto.`,
    `Quali tipi di dato compaiono nelle signature del codice modificato in \`${file}\`? Cita i nomi esatti.`,
  ];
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
    .map((c) => `- ${c.tool}: ${c.path} (${c.lines} righe)`)
    .join("\n");
  const userText =
    `Genera esattamente ${n} domande a risposta multipla specifiche sul codice seguente.\n\n` +
    `Modifiche:\n${changeList}\n\n` +
    `Codice:\n${codeContext}`;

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
    `Domande e chiave di correzione:\n${quiz.grading}\n\nRisposta libera dell'utente:\n${answer}`,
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
      // fallback sotto
    }
  }
  const correct = /\b(correct|corretto|ok)\b/i.test(text) && !/\b(incorrect|scorretto)\b/i.test(text);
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
        ctx.ui.notify(`Budget: generazione domande fallita (${String(err)}).`, "error");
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
            last ? "Risposta corretta. Turno sbloccato." : `Risposta corretta (${index + 1}/${questions.length}).`,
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
          warning = `Risposta non corretta${why}. Riprova.`;
          ctx.ui.notify(warning, "warning");
          value = "";
        }
      } catch (err) {
        if (ctx.signal?.aborted) {
          done({ type: "done" });
          return;
        }
        warning = `Valutazione fallita (${String(err)}). Riprova.`;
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
          ? `Budget check (domanda ${index + 1} di ${questions.length}) — rispondi in modo completo:\n\n${quiz.display}`
          : "Budget check — generazione domande...";
        for (const raw of title.split("\n")) {
          for (const wrapped of wrapLine(raw, safeWidth)) lines.push(wrapped);
        }
        lines.push("");
        if (phase === "evaluating") lines.push(theme.fg("dim", "Valutazione in corso..."));
        else if (phase === "loading") lines.push(theme.fg("dim", "Attendi, preparo le domande..."));
        else {
          const shown = value === "" ? theme.fg("dim", "...") : value;
          for (const wrapped of wrapLine(`> ${shown}█`, safeWidth)) lines.push(wrapped);
        }
        if (warning) for (const wrapped of wrapLine(warning, safeWidth)) lines.push(wrapped);
        lines.push("");
        const hint = ctrlCArmed
          ? "Premi Ctrl+C di nuovo per uscire da pi."
          : "Invio invia · Esc annulla · Ctrl+C due volte esce";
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
          warning = "Devi rispondere correttamente per terminare il turno.";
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
