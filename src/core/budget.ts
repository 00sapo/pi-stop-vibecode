import { hasHeredoc } from "./heredoc.ts";
import { countLinesForTool } from "./lines.ts";
import type { ChangeInfo } from "./quiz.ts";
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

export type ToolDecision = { block: true; reason: string } | undefined;

export class BudgetEngine {
  limit: number | null = null;
  quizEnabled = true;

  #dirty: ChangeInfo[] = [];
  #usedLines = 0;
  readonly #reserved = new Map<string, number>();
  readonly #snapshots = new Map<string, Snapshot>();
  readonly #backups = new Map<string, Snapshot>();

  activate(limit: number, withQuiz: boolean): void {
    this.limit = limit;
    this.quizEnabled = withQuiz;
    this.#dirty = [];
    this.#usedLines = 0;
    this.#reserved.clear();
    this.#backups.clear();
  }

  startTurn(): void {
    this.#usedLines = 0;
    this.#reserved.clear();
    this.#backups.clear();
  }

  checkToolCall(
    toolCallId: string,
    toolName: string,
    input: Record<string, unknown>,
    cwd: string,
  ): ToolDecision {
    if (this.limit === null) return undefined;
    if (toolName === "bash") {
      const command = typeof input.command === "string" ? input.command : "";
      if (hasHeredoc(command)) return { block: true, reason: HEREDOC_REASON };
    }
    if (isSubagentTool(toolName)) return { block: true, reason: SUBAGENT_REASON };
    if (isCodemodeTool(toolName)) return { block: true, reason: CODEMODE_REASON };
    if (toolName !== "write" && toolName !== "edit") return undefined;

    const snapshot = takeSnapshot(cwd, input.path);
    if (snapshot) this.#snapshots.set(toolCallId, snapshot);
    const lines = countLinesForTool(toolName, input);
    if (this.#usedLines + lines > this.limit) {
      if (snapshot) restoreSnapshot(snapshot);
      this.#snapshots.delete(toolCallId);
      return {
        block: true,
        reason:
          `BLOCKED: this ${toolName} call touches ${lines} lines and would bring the turn total to ` +
          `${this.#usedLines + lines}, over the budget of ${this.limit} (${this.#usedLines} already used). ` +
          "The file has been restored to its state before the change.",
      };
    }
    this.#usedLines += lines;
    this.#reserved.set(toolCallId, lines);
    return undefined;
  }

  noteToolResult(
    toolCallId: string,
    toolName: string,
    input: Record<string, unknown>,
    isError: boolean,
  ): void {
    if (toolName !== "write" && toolName !== "edit") return;
    const snapshot = this.#snapshots.get(toolCallId);
    this.#snapshots.delete(toolCallId);
    const reserved = this.#reserved.get(toolCallId) ?? 0;
    this.#reserved.delete(toolCallId);
    if (isError) {
      this.#usedLines = Math.max(0, this.#usedLines - reserved);
      return;
    }
    if (snapshot && !this.#backups.has(snapshot.path)) this.#backups.set(snapshot.path, snapshot);
    this.#dirty.push({
      tool: toolName,
      path: typeof input.path === "string" ? input.path : "?",
      lines: countLinesForTool(toolName, input),
      code: changeCode(toolName, input),
    });
  }

  consumeChanges(): ChangeInfo[] {
    const changes = this.#dirty;
    this.#dirty = [];
    return changes;
  }

  discardChanges(): void {
    for (const snapshot of this.#backups.values()) restoreSnapshot(snapshot);
    this.#backups.clear();
    this.#dirty = [];
  }
}
