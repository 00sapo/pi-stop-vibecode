import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface ChangeInfo {
  tool: string;
  path: string;
  lines: number;
  code?: string;
}

export interface Quiz {
  display: string;
  grading: string;
}

export interface QuizModel {
  complete(systemPrompt: string, userText: string, maxTokens: number): Promise<string>;
}

const QUESTION_SYSTEM =
  "You are a university programming examiner. You receive the changes just made and the current code of the touched files. Generate exactly N open-answer questions SPECIFIC to the given code. Rules: every question must be about a concrete, named element of the code (function, class, method, type, field, constant, branch, condition, return value, edge case) and cite the exact identifiers present in the code; questions must be verifiable by reading the code and non-trivial; do not ask generic questions such as 'explain the architecture of the change' or 'explain the unclear mechanism'; alternate questions about signatures/types and questions about behavior. Write questions and explanations in plain non-technical language, understandable by anyone. Respond ONLY with valid JSON, no markdown, in this format: " +
  '{"questions":[{"question":"...", "answer":"...","explanation":"..."}]}';

const EVAL_SYSTEM =
  "You grade a user's free-form answer to questions about a code change. You have the questions, the correct answer and the explanation. Consider the answer correct if it shows the required knowledge, even if it is not identical to the question. Write the feedback in plain simple non-technical English. Avoid revealing the final answer in the feedback but insert a hint. Respond only with JSON: " +
  '{"correct": true|false, "feedback": "brief explanation in English"}';

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... truncated]`;
}

export function buildCodeContext(
  cwd: string,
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
        const abs = resolve(cwd, change.path);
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
  answer: string;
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
    if (typeof q.answer !== "string" || !q.answer.trim()) continue;
    questions.push({
      question: q.question.trim(),
      answer: q.answer.trim(),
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
  const extras = [
    `In \`${file}\`, which functions or classes were added or modified? Report their names and signatures.`,
    `In \`${file}\`, describe a branch or edge case of the modified code and name the identifier involved.`,
    `Which data types appear in the signatures of the modified code in \`${file}\`? Cite the exact names.`,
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
  model: QuizModel,
  cwd: string,
  n: number,
  changes: ChangeInfo[],
  lastAssistantText: string,
): Promise<Quiz[]> {
  const codeContext = buildCodeContext(cwd, changes, lastAssistantText);
  const changeList = changes
    .map((c) => `- ${c.tool}: ${c.path} (${c.lines} lines)`)
    .join("\n");
  const userText =
    `Generate exactly ${n} multiple-choice questions specific to the following code.\n\n` +
    `Changes:\n${changeList}\n\n` +
    `Code:\n${codeContext}`;

  const raw = await model.complete(QUESTION_SYSTEM, userText, 8192);
  const parsed = parseQuestions(raw, n);
  if (parsed) return toQuizzes(parsed);
  const fallback = fallbackQuestions(n, changes, codeContext);
  if (!raw || raw.trimStart().startsWith("{")) {
    return fallback.map((q) => ({ display: q, grading: q }));
  }
  return [{ display: raw, grading: raw }];
}

const EXPLAIN_SYSTEM =
  "You explain to a student the piece of code a quiz question is about. Focus on the relevant code and how it works. Write in plain simple non-technical English. Respond with a short explanation, no markdown.";

export async function explainQuestion(
  model: QuizModel,
  quiz: Quiz,
  cwd: string,
  changes: ChangeInfo[],
  lastAssistantText: string,
): Promise<string> {
  const codeContext = buildCodeContext(cwd, changes, lastAssistantText);
  return model.complete(
    EXPLAIN_SYSTEM,
    `Question:\n${quiz.display}\n\nCode:\n${codeContext}`,
    4096,
  );
}

export async function evaluateAnswer(
  model: QuizModel,
  quiz: Quiz,
  answer: string,
): Promise<{ correct: boolean; feedback: string }> {
  const text = await model.complete(
    EVAL_SYSTEM,
    `Questions and answer:\n${quiz.grading}\n\nUser's free-form answer:\n${answer}`,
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

export function fallbackQuiz(cwd: string, n: number, changes: ChangeInfo[], lastAssistantText: string): Quiz[] {
  const codeContext = buildCodeContext(cwd, changes, lastAssistantText);
  return fallbackQuestions(n, changes, codeContext).map((q) => ({ display: q, grading: q }));
}
