import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Settings {
  evaluatorModel: string;
  questionModel?: string;
}

const DIR = dirname(fileURLToPath(import.meta.url));

export function loadSettings(): Settings {
  const raw = readFileSync(join(DIR, "settings.json"), "utf8");
  const parsed = JSON.parse(raw) as Partial<Settings>;
  if (typeof parsed.evaluatorModel !== "string" || parsed.evaluatorModel === "") {
    throw new Error("settings.json: evaluatorModel mancante");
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
  return readFileSync(join(DIR, "skills", "budget-workflow", "SKILL.md"), "utf8");
}
