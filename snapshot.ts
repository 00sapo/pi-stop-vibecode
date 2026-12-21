import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export interface Snapshot {
  path: string;
  existed: boolean;
  content: string;
}

export function takeSnapshot(cwd: string, path: unknown): Snapshot | null {
  if (typeof path !== "string" || path === "") return null;
  const abs = resolve(cwd, path);
  if (!existsSync(abs)) return { path: abs, existed: false, content: "" };
  try {
    return { path: abs, existed: true, content: readFileSync(abs, "utf8") };
  } catch {
    return null;
  }
}

export function restoreSnapshot(snapshot: Snapshot): void {
  if (snapshot.existed) writeFileSync(snapshot.path, snapshot.content, "utf8");
  else rmSync(snapshot.path, { force: true });
}
