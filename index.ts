import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadSkill } from "./config.ts";
import { hasHeredoc } from "./heredoc.ts";
import { countLinesForTool } from "./lines.ts";
import { runQuiz, type ChangeInfo } from "./quiz.ts";
import { restoreSnapshot, takeSnapshot, type Snapshot } from "./snapshot.ts";

const HEREDOC_REASON =
  "BLOCKED: heredocs (<<) are disabled. Do not use heredocs or inline scripts to " +
  "write/modify files: use `write` for new files, or `read` + `edit` to edit.";

const SUBAGENT_REASON =
  "BLOCKED: the budget workflow does not allow subagents (Agent, SubagentWorkflow, or similar).";

const CODEMODE_REASON =
  "BLOCKED: the budget workflow does not allow the codemode tool. Use the direct tools.";

function isSubagentTool(toolName: string): boolean {
  return /^(?:agent|.*subagent.*)$/i.test(toolName);
}

function isCodemodeTool(toolName: string): boolean {
  return /codemode/i.test(toolName);
}

function changeCode(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "write") {
    return typeof input.content === "string" ? input.content : "";
  }
  if (toolName === "edit") {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    return edits
      .map((edit) => {
        const e = (edit ?? {}) as { oldText?: unknown; newText?: unknown };
        const oldText = typeof e.oldText === "string" ? e.oldText : "";
        const newText = typeof e.newText === "string" ? e.newText : "";
        return `--- before\n${oldText}\n+++ after\n${newText}`;
      })
      .join("\n\n");
  }
  return "";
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
  let limit: number | null = null;
  let quizEnabled = true;
  let skill = "";
  let dirty: ChangeInfo[] = [];
  let usedLines = 0;
  const reservedLines = new Map<string, number>();
  const snapshots = new Map<string, Snapshot>();

  const activate = (command: string, withQuiz: boolean) => async (args: string, ctx: ExtensionContext) => {
    const parsed = Number.parseInt(args.trim(), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      ctx.ui.notify(`Usage: /${command} <positive integer limit>`, "error");
      return;
    }
    limit = parsed;
    quizEnabled = withQuiz;
    skill = loadSkill();
    dirty = [];
    usedLines = 0;
    reservedLines.clear();
    const n = Math.max(1, Math.trunc(parsed / 20));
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
    if (limit === null) return undefined;
    usedLines = 0;
    reservedLines.clear();
    const options = event.systemPromptOptions;
    (options.sections ??= {})["budget-workflow"] = skill;
    return undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (limit === null) return undefined;
    const input = (event.input ?? {}) as Record<string, unknown>;
    if (event.toolName === "bash") {
      const command = typeof input.command === "string" ? input.command : "";
      if (hasHeredoc(command)) return { block: true, reason: HEREDOC_REASON };
    }
    if (isSubagentTool(event.toolName)) {
      return { block: true, reason: SUBAGENT_REASON };
    }
    if (isCodemodeTool(event.toolName)) {
      return { block: true, reason: CODEMODE_REASON };
    }
    if (event.toolName === "write" || event.toolName === "edit") {
      const snapshot = takeSnapshot(ctx.cwd, input.path);
      if (snapshot) snapshots.set(event.toolCallId, snapshot);
      const lines = countLinesForTool(event.toolName, input);
      if (usedLines + lines > limit) {
        if (snapshot) restoreSnapshot(snapshot);
        snapshots.delete(event.toolCallId);
        return {
          block: true,
          reason:
            `BLOCKED: this ${event.toolName} call touches ${lines} lines and would bring the turn total to ` +
            `${usedLines + lines}, over the budget of ${limit} (${usedLines} already used). ` +
            "The file has been restored to its state before the change.",
        };
      }
      usedLines += lines;
      reservedLines.set(event.toolCallId, lines);
    }
    return undefined;
  });

  pi.on("tool_result", async (event) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    snapshots.delete(event.toolCallId);
    const reserved = reservedLines.get(event.toolCallId) ?? 0;
    reservedLines.delete(event.toolCallId);
    if (event.isError) {
      usedLines = Math.max(0, usedLines - reserved);
      return;
    }
    const input = (event.input ?? {}) as Record<string, unknown>;
    const lines = countLinesForTool(event.toolName, input);
    dirty.push({
      tool: event.toolName,
      path: typeof input.path === "string" ? input.path : "?",
      lines,
      code: changeCode(event.toolName, input),
    });
  });

  pi.on("agent_before_settle", async (_event, ctx) => {
    if (limit === null) return undefined;
    if (!quizEnabled) {
      dirty = [];
      return undefined;
    }
    if (dirty.length === 0) return undefined;
    if (!ctx.hasUI) {
      dirty = [];
      return undefined;
    }
    const changes = dirty;
    dirty = [];
    try {
      await runQuiz(ctx, limit, changes, lastAssistantText(ctx));
    } catch (err) {
      ctx.ui.notify(`Budget: quiz failed: ${String(err)}`, "error");
    }
    return undefined;
  });
}
