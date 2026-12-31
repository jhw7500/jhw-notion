// A long skill keeps its order, approvals and merge conditions in the body and names the guide file each step reads first.
// The guides are in guides/ beside the body (Claude, Gemini, OpenCode) or beside the body itself (Codex references/).
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export function namedGuides(skill, text) {
  return [...new Set([...text.matchAll(new RegExp(`\`(${skill}-[a-z0-9-]+\\.md)\``, "g"))].map((match) => match[1]))].sort();
}

// A guide that the body names but the reader cannot open fails here with its path.
export function readSkillWithGuides(bodyPath) {
  const body = readFileSync(bodyPath, "utf8");
  const nested = join(dirname(bodyPath), "guides");
  const directory = existsSync(nested) ? nested : dirname(bodyPath);
  return [body, ...namedGuides(basename(bodyPath, ".md"), body).map((name) => readFileSync(join(directory, name), "utf8"))].join("\n");
}
