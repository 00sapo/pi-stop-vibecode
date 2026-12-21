function countTextLines(text: string): number {
  if (text === "") return 0;
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body.split("\n").length;
}

export function countLinesForTool(toolName: string, input: Record<string, unknown>): number {
  if (toolName === "write") {
    const content = typeof input.content === "string" ? input.content : "";
    return countTextLines(content);
  }
  if (toolName === "edit") {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    let total = 0;
    for (const edit of edits) {
      const newText = (edit as { newText?: unknown } | null)?.newText;
      if (typeof newText === "string") total += countTextLines(newText);
    }
    return total;
  }
  return 0;
}
