#!/usr/bin/env node
// Claude Code, Gemini CLI and OpenCode link their jhw command directory to
// skills/claude as a whole (scripts/install-wiring.sh), so every Markdown file
// there is exposed as a /jhw:<name> command. Only skill documents with a
// frontmatter description belong in it; repository docs live elsewhere.
// The scripts directory holds only the fixed non-Markdown executable assets.
// The guides directory holds the parts of a long skill that its body tells the reader to open at one step (#422).
// Claude Code lists a nested Markdown file as a command unless its frontmatter hides it.

import assert from "node:assert/strict";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { namedGuides } from "./test-support/skill-text.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const commandDir = join(repoRoot, "skills", "claude");
const entries = readdirSync(commandDir).sort();
const runnerNames = ["issue-contract.sh", "pr-review-mode.sh", "pr-review-request.sh", "pr-round-contract.sh", "pr-round-execute.sh", "task-finish.sh"];
// After compaction Claude Code puts a skill back only up to a limit, so a body with guides must stay below it.
const bodyLimit = 27_000;
let skillCount = 0;
let guideCount = 0;

assert.ok(entries.length > 0, "skills/claude must contain skill documents");
for (const name of entries) {
  const path = join(commandDir, name);
  if (name === "scripts") {
    assert.ok(lstatSync(path).isDirectory(), "scripts: contract assets must be a real directory");
    assert.deepEqual(readdirSync(path).sort(), runnerNames,
      "scripts: only the listed contract scripts belong in the command asset directory");
    for (const runner of runnerNames) {
      const info = lstatSync(join(path, runner));
      assert.ok(info.isFile(), `${runner}: contract asset must be a regular file`);
      assert.equal(info.mode & 0o7777, 0o755, `${runner}: contract asset must have trusted executable mode`);
    }
    continue;
  }
  if (name === "guides") {
    assert.ok(lstatSync(path).isDirectory(), "guides: must be a real directory");
    const files = readdirSync(path).sort();
    const skills = entries.filter((entry) => entry.endsWith(".md")).map((entry) => entry.slice(0, -".md".length));
    for (const file of files) {
      const info = lstatSync(join(path, file));
      assert.ok(info.isFile() && (info.mode & 0o111) === 0, `${file}: a guide must be a regular file that is not executable`);
      assert.match(readFileSync(join(path, file), "utf8"),
        /^---\ndescription: "[^"\n]+"\nuser-invocable: false\ndisable-model-invocation: true\n---\n/,
        `${file}: a guide must be hidden from the command list`);
      assert.ok(skills.some((skill) => file.startsWith(`${skill}-`)), `${file}: a guide must be named after its skill`);
    }
    for (const skill of skills) {
      const owned = files.filter((file) => file.startsWith(`${skill}-`));
      if (owned.length === 0) continue;
      const body = readFileSync(join(commandDir, `${skill}.md`), "utf8");
      assert.deepEqual(namedGuides(skill, body), owned, `${skill}.md: the body must name exactly the guides that exist`);
      for (const file of owned) {
        assert.match(body, new RegExp(`^\\| [^|\\n]+ \\| \`${file}\` \\|$`, "m"), `${skill}.md: a table row must say at which step to read ${file}`);
        for (const other of namedGuides(skill, readFileSync(join(path, file), "utf8"))) {
          assert.ok(owned.includes(other), `${file}: names ${other}, which does not exist`);
        }
      }
      for (const directory of ["$HOME/.claude/commands/jhw/guides", "$HOME/.gemini/commands/jhw/guides",
        "$HOME/.config/opencode/skills/jhw/guides", `$HOME/.codex/skills/jhw-${skill}/references`]) {
        assert.ok(body.includes(`| \`${directory}\` |`), `${skill}.md: must name the installed guide directory ${directory}`);
      }
      const length = [...body].length;
      assert.ok(length <= bodyLimit, `${skill}.md: ${length} characters, over the ${bodyLimit} that survive compaction`);
      guideCount += owned.length;
    }
    continue;
  }
  assert.ok(lstatSync(path).isFile(), `${name}: every entry must be a regular file`);
  assert.ok(name.endsWith(".md"), `${name}: every entry must be a Markdown skill document`);
  const lines = readFileSync(path, "utf8").split("\n");
  assert.equal(lines[0], "---", `${name}: skill must open with frontmatter`);
  const end = lines.indexOf("---", 1);
  assert.ok(end > 0, `${name}: frontmatter must be closed`);
  assert.ok(
    lines.slice(1, end).some((line) => /^description:\s*\S/.test(line)),
    `${name}: frontmatter must declare a description`,
  );
  skillCount += 1;
}

assert.ok(skillCount > 0, "skills/claude must contain skill documents");
console.log(`claude command dir contract: PASS (${skillCount} skills; ${guideCount} guides; ${runnerNames.length} runner assets)`);
