import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Settings {
  evaluatorModel: string;
  questionModel?: string;
}

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export function loadSettings(): Settings {
  const raw = readFileSync(join(ROOT, "settings.json"), "utf8");
  const parsed = JSON.parse(raw) as Partial<Settings>;
  if (typeof parsed.evaluatorModel !== "string" || parsed.evaluatorModel === "") {
    throw new Error("settings.json: missing evaluatorModel");
  }
  return {
    evaluatorModel: parsed.evaluatorModel,
    questionModel:
      typeof parsed.questionModel === "string" && parsed.questionModel.trim() !== ""
        ? parsed.questionModel.trim()
        : undefined,
  };
}

export function loadSkill(): string {
  return readFileSync(join(ROOT, "skills", "budget-workflow", "SKILL.md"), "utf8");
}
