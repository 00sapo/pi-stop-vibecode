import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import budgetExtension from "../src/adapters/pi/index.ts";
import { loadPiQuizSettings } from "../src/adapters/pi/quiz.ts";

const handlers = new Map<string, Function[]>();
const commands = new Map<string, Function>();
const events: Array<{ name: string; data: unknown }> = [];
const messages: Array<{ message: any; options: any }> = [];
const pi = {
  events: { emit(name: string, data: unknown) { events.push({ name, data }); } },
  sendMessage(message: any, options: any) { messages.push({ message, options }); },
  registerCommand(name: string, opts: { handler: Function }) {
    commands.set(name, opts.handler);
  },
  on(event: string, fn: Function) {
    const list = handlers.get(event) ?? [];
    list.push(fn);
    handlers.set(event, list);
  },
} as never;

budgetExtension(pi as never);

const fail = (msg: string) => { throw new Error(msg); };
const notes: string[] = [];
const statuses: string[] = [];
const ui = {
  notify(msg: string, kind?: string) { notes.push(`${kind}:${msg}`); },
  setStatus(id: string, val?: string) { statuses.push(`${id}=${val}`); },
};
const dir = mkdtempSync(join(tmpdir(), "budget-check-"));

async function fire(event: string, args: any, ctx: any = {}) {
  let res: any;
  for (const h of handlers.get(event) ?? []) res = await h(args, { cwd: dir, ui, ...ctx });
  return res;
}

// before /budget: no skill, no enforcement
let ev: any = { systemPromptOptions: { sections: {} as Record<string, string> } };
await fire("before_agent_start", ev);
if (messages.length !== 0) fail("skill sent before /budget");
const disc = await fire("resources_discover", { cwd: dir, reason: "startup" });
if (!disc?.skillPaths?.length) fail("skill path not discovered");
if (await fire("tool_call", { toolName: "bash", toolCallId: "t0", input: { command: "cat <<EOF\nx\nEOF" } })) fail("heredoc blocked before /budget");
if (await fire("tool_call", { toolName: "Agent", toolCallId: "t0b", input: {} })) fail("Agent blocked before /budget");

// /budget 40
await commands.get("budget")!("40", { ui });
if (!statuses.at(-1)?.includes("N=2")) fail("wrong status");
if (!notes.at(-1)?.includes("Budget active: 40 lines, 2 questions")) fail("wrong notify");

// skill sent to the model after /budget
if (messages.length !== 1 || messages[0].message.customType !== "budget-workflow" || !messages[0].message.content.includes("Budget workflow") || !messages[0].message.content.includes("Limit: 40")) fail("skill not sent");
if (messages[0].options?.deliverAs !== "nextTurn") fail("skill not queued for next turn");

// heredoc and subagents blocked
if (!(await fire("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "cat <<EOF\nhi\nEOF" } }))?.block) fail("heredoc allowed");
for (const toolName of ["Agent", "SubagentWorkflow", "subagent", "MySubagentTool", "codemode"]) {
  if (!(await fire("tool_call", { toolName, toolCallId: "t1b", input: {} }))?.block) fail(`${toolName} allowed`);
}

// under-limit write allowed and recorded
const p = join(dir, "a.ts");
if (await fire("tool_call", { toolName: "write", toolCallId: "t2", input: { path: "a.ts", content: "x\ny\n" } })) fail("small write blocked");
await fire("tool_result", { toolName: "write", toolCallId: "t2", input: { path: "a.ts", content: "x\ny\n" }, isError: false });

// over-limit write blocked and file absent
const big = Array.from({ length: 41 }, (_, i) => `line${i}`).join("\n") + "\n";
if (!(await fire("tool_call", { toolName: "write", toolCallId: "t3", input: { path: "a.ts", content: big } }))?.block) fail("big write allowed");
if (existsSync(p)) fail("blocked write created file");

// over-limit edit blocked and content preserved
writeFileSync(p, "old\n");
const edits = Array.from({ length: 41 }, (_, i) => ({ oldText: `old${i}`, newText: `new${i}` }));
if (!(await fire("tool_call", { toolName: "edit", toolCallId: "t4", input: { path: "a.ts", edits } }))?.block) fail("big edit allowed");
if (readFileSync(p, "utf8") !== "old\n") fail("blocked edit changed file");

// cumulative budget: 2+30=32 used, next 10 would exceed 40 and is blocked
const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`).join("\n") + "\n";
if ((await fire("tool_call", { toolName: "write", toolCallId: "t4b", input: { path: "c.ts", content: lines(30) } }))?.block) fail("30-line write blocked");
await fire("tool_result", { toolName: "write", toolCallId: "t4b", input: { path: "c.ts", content: lines(30) }, isError: false });
if (!(await fire("tool_call", { toolName: "write", toolCallId: "t4c", input: { path: "d.ts", content: lines(10) } }))?.block) fail("cumulative budget not enforced");
if (existsSync(join(dir, "d.ts"))) fail("blocked cumulative write created file");
// new turn resets budget
ev = { systemPromptOptions: {} as any };
await fire("before_agent_start", ev);
if ((await fire("tool_call", { toolName: "write", toolCallId: "t4d", input: { path: "d.ts", content: lines(10) } }))?.block) fail("budget not reset on new turn");
await fire("tool_result", { toolName: "write", toolCallId: "t4d", input: { path: "d.ts", content: lines(10) }, isError: false });

// Quiz settings follow the active Pi agent directory, not the package or cwd.
const agentDir = join(dir, "pi-agent");
mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
const piSettings = join(agentDir, "settings.json");
const defaultModel = "opencode-go/deepseek-v4.1-flash";
const defaults = { evaluatorModel: defaultModel, questionModel: defaultModel };
deepEqual(loadPiQuizSettings(), defaults);
writeFileSync(piSettings, JSON.stringify({ evaluatorModel: "ignored/legacy" }));
deepEqual(loadPiQuizSettings(), defaults);
for (const questionModel of [undefined, "", " "]) {
  writeFileSync(piSettings, JSON.stringify({ budgetSettings: { evaluatorModel: "mock/eval", questionModel } }));
  deepEqual(loadPiQuizSettings(), { evaluatorModel: "mock/eval", questionModel: "mock/eval" });
}
writeFileSync(piSettings, JSON.stringify({ budgetSettings: { evaluatorModel: 123 } }));
throws(loadPiQuizSettings, /budgetSettings\.evaluatorModel/);
writeFileSync(piSettings, JSON.stringify({ budgetSettings: { evaluatorModel: "mock/eval", questionModel: "mock/questions" } }));

// Quiz: blocks until a correct answer; replays on wrong answer
let prompts = 0;
let sawLoading = false;
let releaseGeneration = () => {};
const generationGate = new Promise<void>((resolve) => { releaseGeneration = resolve; });
const evalAnswers: string[] = [];
const quizCtx = {
  cwd: dir,
  hasUI: true,
  signal: new AbortController().signal,
  sessionManager: { getBranch: () => [], getSessionId: () => "sess-1" },
  shutdown() {},
  modelRegistry: {
    find: (provider: string, id: string) => ({ provider, id }),
    complete: async (model: { provider: string; id: string }, input: any, options: any) => {
      if (options?.sessionId !== "sess-1") fail("missing sessionId in model call");
      const text = input.messages[0].content[0].text as string;
      if ((input.systemPrompt as string).includes("You explain to a student")) {
        equal(`${model.provider}/${model.id}`, "mock/questions");
        return { content: [{ type: "text", text: "mock explanation about countLinesForTool" }] };
      }
      const generating = text.includes("Generate exactly");
      equal(`${model.provider}/${model.id}`, generating ? "mock/questions" : "mock/eval");
      if (generating) {
        await generationGate;
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              questions: Array.from({ length: 2 }, (_, i) => ({
                question: `Q${i + 1} su countLinesForTool?`,
                answer: "expected answer, not shown to the user",
                explanation: "mock",
              })),
            }),
          }],
        };
      }
      const answer = text.split("User's free-form answer:\n")[1]?.trim() ?? "";
      evalAnswers.push(answer);
      return { content: [{ type: "text", text: JSON.stringify({ correct: answer === "corretta", feedback: "mock" }) }] };
    },
  },
  ui: {
    notify(msg: string, kind?: string) { notes.push(`${kind}:${msg}`); },
    setStatus() {},
    custom(factory: any, options: any) {
      prompts += 1;
      deepEqual(events, [{ name: "herdr:blocked", data: { active: true, label: "Budget quiz" } }]);
      deepEqual(options.blocked, { kind: "question", message: "Waiting for your answer" });
      return new Promise((resolve) => {
        let closed = false;
        let tick = () => {};
        const tui = { requestRender() { setImmediate(() => tick()); }, terminal: { rows: 40, columns: 80 } };
        const color = (_k: string, s: string) => s;
        const theme = { fg: color, bg: color, bold: (s: string) => s };
        const keybindings = {
          matches: (data: string, id: string) =>
            (id === "tui.input.submit" && data === "\r") || (id === "app.clear" && data === "\x03"),
        };
        const comp = factory(tui, theme, keybindings, (value: any) => {
          closed = true;
          resolve(value);
        });
        comp.focused = true;
        if (comp.render(80).join("\n").includes("Generating questions")) sawLoading = true;
        comp.handleInput("x");
        comp.handleInput("\r");
        if (evalAnswers.length !== 0) fail("input during loading was not blocked");
        const scripted = ["sbagliata", "corretta", "corretta"];
        let answerIdx = 0;
        let explainSent = false;
        tick = () => {
          if (closed) return;
          const screen = comp.render(80).join("\n");
          if (screen.includes("Enter submits") && answerIdx < scripted.length) {
            if (answerIdx === 0 && !explainSent) {
              explainSent = true;
              comp.handleInput("\x08");
              return;
            }
            if (answerIdx === 0 && !screen.includes("mock explanation about countLinesForTool")) return;
            ok(screen.startsWith("─"));
            ok(screen.includes("Budget quiz") && screen.includes("Your answer"));
            ok(!screen.includes("expected answer, not shown to the user"));
            ok(comp.render(16).every((line: string) => visibleWidth(line) <= 16));
            if (answerIdx === 0) ok(screen.includes("Question 1 of 2") && screen.includes("□ Q1") && screen.includes("mock explanation about countLinesForTool"));
            if (answerIdx === 1) ok(screen.includes("Wrong answer") && screen.includes("Question 1 of 2"));
            if (answerIdx === 2) ok(screen.includes("Question 2 of 2") && screen.includes("✓ Q1"));
            const answer = scripted[answerIdx++];
            for (const ch of answer) comp.handleInput(ch);
            comp.handleInput("\r");
          }
        };
        releaseGeneration();
        setImmediate(tick);
      });
    },
  },
};
await fire("agent_before_settle", {}, quizCtx);
if (prompts !== 1) fail(`quiz should use one persistent screen, got ${prompts}`);
if (!sawLoading) fail("loading screen not shown before questions");
if (evalAnswers.join(",") !== "sbagliata,corretta,corretta") fail(`unexpected answers ${evalAnswers}`);
if (notes.some((n) => n.includes("Wrong answer"))) fail("wrong-answer feedback duplicated to chat notifications");
const blockedCycle = [
  { name: "herdr:blocked", data: { active: true, label: "Budget quiz" } },
  { name: "herdr:blocked", data: { active: false } },
];
deepEqual(events.splice(0), blockedCycle);

await fire("tool_result", { toolName: "write", toolCallId: "quiz-ui-fails", input: { path: "b.ts", content: "line\n" }, isError: false });
await fire("agent_before_settle", {}, {
  ...quizCtx,
  ui: { ...quizCtx.ui, custom: async () => { throw new Error("UI unavailable"); } },
});
ok(notes.at(-1)?.includes("UI unavailable"));
deepEqual(events.splice(0), blockedCycle);

const cancel = new AbortController();
await fire("tool_result", { toolName: "write", toolCallId: "quiz-abort", input: { path: "b.ts", content: "line\n" }, isError: false });
await fire("agent_before_settle", {}, {
  ...quizCtx,
  signal: cancel.signal,
  modelRegistry: { ...quizCtx.modelRegistry, complete: () => new Promise(() => {}) },
  ui: {
    ...quizCtx.ui,
    custom: (factory: Function) => new Promise((resolve) => {
      factory({ requestRender() {} }, { fg: (_key: string, value: string) => value }, {}, resolve);
      cancel.abort();
    }),
  },
});
deepEqual(events.splice(0), blockedCycle);

// Esc closes the quiz as if passed and keeps the turn's changes
const escFile = join(dir, "esc.ts");
await fire("tool_result", { toolName: "write", toolCallId: "quiz-esc", input: { path: "esc.ts", content: "esc\n" }, isError: false });
writeFileSync(escFile, "esc\n");
await fire("agent_before_settle", {}, {
  ...quizCtx,
  shutdown() { fail("esc should not shut down pi"); },
  ui: {
    ...quizCtx.ui,
    custom: (factory: Function) => new Promise((resolve) => {
      let comp: any;
      const tui = {
        terminal: { rows: 40, columns: 80 },
        requestRender() {
          if (comp && comp.render(80).join("\n").includes("Your answer")) comp.handleInput("\x1b");
        },
      };
      const color = (_k: string, s: string) => s;
      comp = factory(tui, { fg: color, bg: color, bold: (s: string) => s }, { matches: () => false }, resolve);
    }),
  },
});
if (readFileSync(escFile, "utf8") !== "esc\n") fail("esc should keep changes");
deepEqual(events.splice(0), blockedCycle);

// Ctrl+D twice discards the turn's changes and exits the quiz without closing pi
const discardNew = join(dir, "discard.ts");
await fire("tool_call", { toolName: "write", toolCallId: "discard-1", input: { path: "discard.ts", content: "x\ny\n" } });
await fire("tool_result", { toolName: "write", toolCallId: "discard-1", input: { path: "discard.ts", content: "x\ny\n" }, isError: false });
writeFileSync(discardNew, "x\ny\n");
await fire("tool_call", { toolName: "write", toolCallId: "discard-2", input: { path: "a.ts", content: "changed\n" } });
await fire("tool_result", { toolName: "write", toolCallId: "discard-2", input: { path: "a.ts", content: "changed\n" }, isError: false });
writeFileSync(p, "changed\n");
if (!existsSync(discardNew)) fail("discard setup did not create new file");
if (readFileSync(p, "utf8") !== "changed\n") fail("discard setup did not modify existing file");
let shutdowns = 0;
await fire("agent_before_settle", {}, {
  ...quizCtx,
  shutdown() { shutdowns += 1; },
  ui: {
    ...quizCtx.ui,
    custom: (factory: Function) => new Promise((resolve) => {
      const comp = factory({ requestRender() {}, terminal: { rows: 40, columns: 80 } }, { fg: (_k: string, s: string) => s, bg: (_k: string, s: string) => s, bold: (s: string) => s }, { matches: () => false }, resolve);
      comp.handleInput("\x04");
      comp.handleInput("\x04");
    }),
  },
});
if (existsSync(discardNew)) fail("discard did not remove new file");
if (readFileSync(p, "utf8") !== "old\n") fail("discard did not restore modified file");
if (shutdowns !== 0) fail("discard should not shut down pi");
if (!notes.at(-1)?.includes("Changes discarded")) fail("missing discard notify");
deepEqual(events.splice(0), blockedCycle);

// /budget-lazy: enforces budget but skips quiz at settle
if (!commands.has("budget-lazy")) fail("missing /budget-lazy command");
await commands.get("budget-lazy")!("40", { ui });
if (!statuses.at(-1)?.includes("budget-lazy 40")) fail("wrong lazy status");
if (!notes.at(-1)?.includes("no quiz")) fail("wrong lazy notify");
if (!(await fire("tool_call", { toolName: "bash", toolCallId: "t5", input: { command: "cat <<EOF\nhi\nEOF" } }))?.block) fail("heredoc allowed in lazy mode");
await fire("tool_call", { toolName: "write", toolCallId: "t6", input: { path: "b.ts", content: "x\n" } });
await fire("tool_result", { toolName: "write", toolCallId: "t6", input: { path: "b.ts", content: "x\n" }, isError: false });
await fire("agent_before_settle", {}, { ...quizCtx, modelRegistry: { find: () => fail("lazy mode called model for questions"), complete: () => fail("lazy mode called model") } });
if (prompts !== 1) fail("lazy mode should not prompt");
deepEqual(events, []);

console.log("all checks passed");
