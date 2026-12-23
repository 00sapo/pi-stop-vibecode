import { readFileSync } from "node:fs";

export interface Settings {
  evaluatorModel: string;
  questionModel?: string;
}


export function loadSettings(path?: string): Settings {
  let raw = "{}";
  if (path) {
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  const { budgetSettings } = JSON.parse(raw.replace(/^\uFEFF/, "")) as { budgetSettings?: Partial<Settings> };
  if (budgetSettings !== undefined && (!budgetSettings || typeof budgetSettings !== "object" || Array.isArray(budgetSettings))) {
    throw new Error("settings.json: budgetSettings must be an object");
  }
  const { evaluatorModel, questionModel } = budgetSettings ?? {};
  if (evaluatorModel !== undefined && (typeof evaluatorModel !== "string" || !evaluatorModel.trim())) {
    throw new Error("settings.json: budgetSettings.evaluatorModel must be a non-empty provider/model string");
  }
  if (questionModel !== undefined && typeof questionModel !== "string") {
    throw new Error("settings.json: budgetSettings.questionModel must be a string");
  }
  const evaluator = evaluatorModel?.trim() ?? "opencode-go/deepseek-v4.1-flash";
  return {
    evaluatorModel: evaluator,
    questionModel: questionModel?.trim() || evaluator,
  };
}
