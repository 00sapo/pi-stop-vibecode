/**
 * Rileva heredoc (<<EOF, <<'EOF', <<-EOF, ...) in un comando bash.
 * Ammette here-string (<<<), shift aritmetici ($((1 << 4))) e << tra virgolette.
 */
export function hasHeredoc(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && !inSingle) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch !== "<" || command[i + 1] !== "<") continue;
    if (command[i - 1] === "<" || command[i + 2] === "<" || command[i + 2] === "=") continue;
    let j = i + 2;
    if (command[j] === "-") j += 1;
    while (command[j] === " " || command[j] === "\t") j += 1;
    const next = command[j];
    // Delimitatore: virgoletta, escape o parola (non cifra/parentesi, per evitare shift aritmetici).
    if (next === "'" || next === '"' || next === "\\" || /[A-Za-z_]/.test(next ?? "")) {
      return true;
    }
  }
  return false;
}
