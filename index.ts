import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadSkill } from "./config.ts";
import { hasHeredoc } from "./heredoc.ts";
import { countLinesForTool } from "./lines.ts";
import { runQuiz, type ChangeInfo } from "./quiz.ts";
import { restoreSnapshot, takeSnapshot, type Snapshot } from "./snapshot.ts";

const HEREDOC_REASON =
  "BLOCKED: gli heredoc (<<) sono disabilitati. Non usare heredoc o script inline per " +
  "scrivere/modificare file: usa `write` per i file nuovi, o `read` + `edit` per modificare.";

const SUBAGENT_REASON =
  "BLOCKED: il workflow budget non ammette subagent (Agent, SubagentWorkflow o simili).";

function isSubagentTool(toolName: string): boolean {
  return /^(?:agent|.*subagent.*)$/i.test(toolName);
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
        return `--- prima\n${oldText}\n+++ dopo\n${newText}`;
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
      ctx.ui.notify(`Uso: /${command} <limite intero positivo>`, "error");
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
        ? `Budget attivo: ${parsed} righe, ${n} domande a fine turno.`
        : `Budget lazy attivo: ${parsed} righe, nessun quiz a fine turno.`,
      "info",
    );
  };

  pi.registerCommand("budget", {
    description: "Attiva il workflow budget: /budget <limite>",
    handler: activate("budget", true),
  });

  pi.registerCommand("budget-lazy", {
    description: "Attiva il workflow budget senza quiz: /budget-lazy <limite>",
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
            `BLOCKED: questa chiamata ${event.toolName} tocca ${lines} righe e porterebbe il totale del turno a ` +
            `${usedLines + lines}, oltre il budget di ${limit} (già usate ${usedLines}). ` +
            "Il file è stato riportato allo stato precedente alla modifica.",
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
      ctx.ui.notify(`Budget: verifica fallita: ${String(err)}`, "error");
    }
    return undefined;
  });
}
