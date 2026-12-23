import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkillsFromDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BudgetEngine } from "../../core/budget.ts";
import { runQuiz } from "./quiz.ts";

const SKILLS_DIR = join(fileURLToPath(new URL("../../../", import.meta.url)), "skills");

function loadSkillText(): string {
  const { skills } = loadSkillsFromDir({ dir: SKILLS_DIR, source: "extension" });
  const skill = skills.find((s) => s.name === "budget-workflow");
  if (!skill) throw new Error("budget-workflow skill not found");
  return readFileSync(skill.filePath, "utf8");
}

function lastAssistantText(ctx: ExtensionContext): string {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as {
      type?: string;
      message?: { role?: string; content?: unknown };
    };
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    const content = Array.isArray(entry.message.content) ? entry.message.content : [];
    return content
      .filter((c): c is { type: "text"; text: string } => (c as { type?: string })?.type === "text")
      .map((c) => c.text)
      .join("\n");
  }
  return "";
}

export default function budgetExtension(pi: ExtensionAPI) {
  const engine = new BudgetEngine();

  pi.on("resources_discover", () => ({ skillPaths: [SKILLS_DIR] }));

  const activate = (command: string, withQuiz: boolean) => async (args: string, ctx: ExtensionContext) => {
    const parsed = Number.parseInt(args.trim(), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      ctx.ui.notify(`Usage: /${command} <positive integer limit>`, "error");
      return;
    }
    engine.activate(parsed, withQuiz);
    const n = Math.max(1, Math.trunc(parsed / 20));
    const content = `${loadSkillText()}\n\n# Active budget\n\nLimit: ${parsed} lines added per turn. ${withQuiz ? `Quiz: ${n} questions at end of turn.` : "Quiz: disabled."}`;
    pi.sendMessage({ customType: "budget-workflow", content, display: false }, { deliverAs: "nextTurn" });
    ctx.ui.setStatus("budget", `${command} ${parsed} · N=${n}`);
    ctx.ui.notify(
      withQuiz
        ? `Budget active: ${parsed} lines, ${n} questions at end of turn.`
        : `Budget lazy active: ${parsed} lines, no quiz at end of turn.`,
      "info",
    );
  };

  pi.registerCommand("budget", {
    description: "Enable the budget workflow: /budget <limit>",
    handler: activate("budget", true),
  });

  pi.registerCommand("budget-lazy", {
    description: "Enable the budget workflow without quiz: /budget-lazy <limit>",
    handler: activate("budget-lazy", false),
  });

  pi.on("before_agent_start", async (event) => {
    if (engine.limit === null) return undefined;
    engine.startTurn();
    return undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    const input = (event.input ?? {}) as Record<string, unknown>;
    return engine.checkToolCall(event.toolCallId, event.toolName, input, ctx.cwd);
  });

  pi.on("tool_result", async (event) => {
    const input = (event.input ?? {}) as Record<string, unknown>;
    engine.noteToolResult(event.toolCallId, event.toolName, input, event.isError);
    return undefined;
  });

  pi.on("agent_before_settle", async (_event, ctx) => {
    if (engine.limit === null) return undefined;
    const changes = engine.consumeChanges();
    if (!engine.quizEnabled || changes.length === 0 || !ctx.hasUI) return undefined;
    pi.events.emit("herdr:blocked", { active: true, label: "Budget quiz" });
    try {
      await runQuiz(ctx, engine.limit, changes, lastAssistantText(ctx));
    } catch (err) {
      ctx.ui.notify(`Budget: quiz failed: ${String(err)}`, "error");
    } finally {
      pi.events.emit("herdr:blocked", { active: false });
    }
    return undefined;
  });
}
