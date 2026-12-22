import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { loadSettings } from "../src/core/config.ts";
import { evaluateAnswer, generateQuestions } from "../src/core/quiz.ts";
import { piQuizModel } from "../src/adapters/pi/quiz.ts";

const fail = (msg: string): never => {
  throw new Error(msg);
};

const runtime = await ModelRuntime.create({
  refreshOnCreate: true,
  allowModelNetwork: false,
});
const registry = {
  find: (provider: string, id: string) => runtime.getModel(provider, id),
  complete: (model: any, context: any, options: any) => runtime.complete(model, context, options),
};

const provider = process.env.PI_PROVIDER ?? "";
const modelId = process.env.PI_MODEL ?? "";
const sessionModel = provider && modelId ? registry.find(provider, modelId) : undefined;
if (provider && modelId && !sessionModel) {
  fail(`modello della sessione non trovato nel registry: ${provider}/${modelId}`);
}

const settings = loadSettings();
const dir = mkdtempSync(join(tmpdir(), "budget-live-"));
const code =
  "export function applyDiscount(price: number, percent: number): number {\n" +
  "  if (percent <= 0 || percent > 100) return price;\n" +
  "  return price * (1 - percent / 100);\n" +
  "}\n";
writeFileSync(join(dir, "discount.ts"), code, "utf8");

const ctx = {
  cwd: dir,
  model: sessionModel,
  modelRegistry: registry,
  sessionManager: { getBranch: () => [], getSessionId: () => process.env.PI_SESSION_ID ?? "live-check" },
  signal: AbortSignal.timeout(180_000),
} as any;

const changes = [{ tool: "write", path: "discount.ts", lines: 4, code }];
const n = 2;

const quizzes = await generateQuestions(piQuizModel(ctx, settings.questionModel), dir, n, changes, "");
if (quizzes.length !== n) fail(`attese ${n} domande, ricevute ${quizzes.length}`);

for (const quiz of quizzes) {
  let parsed: any;
  try {
    parsed = JSON.parse(quiz.grading);
  } catch {
    fail(`domanda non generata dal modello (fallback o testo): ${quiz.display.slice(0, 80)}`);
  }
  if (typeof parsed.question !== "string" || parsed.question.trim() === "") fail("domanda vuota");
  if (typeof parsed.answer !== "string" || parsed.answer.trim() === "") fail("risposta corretta mancante");
}

const first = JSON.parse(quizzes[0].grading);
const correctAnswer = `The correct answer is: ${first.answer}. ${first.explanation ?? ""}`;
const verdictOk = await evaluateAnswer(piQuizModel(ctx, settings.evaluatorModel), quizzes[0], correctAnswer);
if (!verdictOk.correct) fail(`la risposta corretta è stata bocciata: ${verdictOk.feedback}`);

const verdictBad = await evaluateAnswer(
  piQuizModel(ctx, settings.evaluatorModel),
  quizzes[0],
  "Non lo so, nessuna idea: scelgo una risposta inventata e non pertinente.",
);
if (verdictBad.correct) fail("la risposta sbagliata è stata accettata");

console.log("live check passed: generazione e valutazione domande OK con credenziali di sessione");
