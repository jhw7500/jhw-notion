#!/usr/bin/env node
// Exercises the generator's public file outputs; no installed HOME is touched.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const sourceGenerator = join(dirname(fileURLToPath(import.meta.url)), 'sync-codex-skills.mjs');

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'jhw-runner-refs-'));
  try {
    await mkdir(join(root, 'scripts'), { recursive: true });
    await mkdir(join(root, 'skills/claude/scripts'), { recursive: true });
    await copyFile(sourceGenerator, join(root, 'scripts/sync-codex-skills.mjs'));
    for (const command of ['issue', 'task', 'pr', 'recall']) {
      await writeFile(join(root, `skills/claude/${command}.md`), `---\ndescription: ${command} contract\n---\n`);
    }
    for (const [name, text] of [['issue-contract.sh', 'issue-runner'], ['task-finish.sh', 'task-runner'],
      ['pr-review-mode.sh', 'pr-mode'], ['pr-review-request.sh', 'pr-request'], ['pr-round-contract.sh', 'pr-round'], ['pr-round-execute.sh', 'pr-execute']]) {
      await writeFile(join(root, 'skills/claude/scripts', name), `#!/bin/bash\nprintf '%s\\n' '${text}' "$@"\n`, { mode: 0o755 });
      await chmod(join(root, 'skills/claude/scripts', name), 0o755);
    }
    const generate = (...args) => exec(process.execPath, ['scripts/sync-codex-skills.mjs', ...args], { cwd: root })
      .then(({ stdout, stderr }) => ({ exit: 0, stdout, stderr }),
        error => ({ exit: error.code, stdout: error.stdout, stderr: error.stderr }));
    await run(root, generate);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('generated helper references execute the correct canonical runner and survive orphan cleanup', async () => {
  await fixture(async (root, generate) => {
    assert.equal((await generate()).exit, 0);
    for (const [command, name, expected] of [
      ['issue', 'issue-contract.sh', 'issue-runner'],
      ['task', 'task-finish.sh', 'task-runner'],
      ['pr', 'pr-review-mode.sh', 'pr-mode'],
      ['pr', 'pr-review-request.sh', 'pr-request'],
      ['pr', 'pr-round-contract.sh', 'pr-round'],
      ['pr', 'pr-round-execute.sh', 'pr-execute'],
    ]) {
      const reference = join(root, `skills/codex/jhw-${command}/references`, name);
      assert.equal((await lstat(reference)).isSymbolicLink(), true, `${command}: helper reference must be generated`);
      assert.equal(await readlink(reference), `../../../claude/scripts/${name}`);
      assert.equal((await exec(reference, ['literal $(not-executed)'])).stdout, `${expected}\nliteral $(not-executed)\n`);
    }
    await writeFile(join(root, 'skills/codex/jhw-task/references/unrelated.sh'), 'must be removed');
    assert.notEqual((await generate('--check')).exit, 0, 'unrelated reference is drift');
    assert.equal((await generate()).exit, 0);
    assert.equal((await generate('--check')).exit, 0, 'known helper references must remain allowed');
    await assert.rejects(lstat(join(root, 'skills/codex/jhw-task/references/unrelated.sh')), { code: 'ENOENT' });
    await rm(join(root, 'skills/codex/jhw-task/references/task-finish.sh'));
    assert.notEqual((await generate('--check')).exit, 0, 'missing helper reference is drift');
  });
});

test('each guide is linked only from the skill it is named after, and a stale guide link is drift', async () => {
  await fixture(async (root, generate) => {
    const guides = join(root, 'skills/claude/guides');
    await mkdir(guides);
    await writeFile(join(guides, 'pr-merge.md'), 'merge guide');
    await writeFile(join(guides, 'task-merge.md'), 'task guide');
    assert.notEqual((await generate('--check')).exit, 0, 'a guide without its reference is drift');
    assert.equal((await generate()).exit, 0);
    assert.equal((await generate('--check')).exit, 0);
    for (const [command, name] of [['pr', 'pr-merge.md'], ['task', 'task-merge.md']]) {
      assert.equal(await readlink(join(root, `skills/codex/jhw-${command}/references`, name)), `../../../claude/guides/${name}`);
    }
    await assert.rejects(lstat(join(root, 'skills/codex/jhw-pr/references/task-merge.md')), { code: 'ENOENT' });
    await rm(join(guides, 'pr-merge.md'));
    const stale = await generate('--check');
    assert.notEqual(stale.exit, 0, 'a reference to a removed guide is drift');
    assert.match(stale.stderr, /jhw-pr\/references\/pr-merge\.md/);
    assert.equal((await generate()).exit, 0);
    await assert.rejects(lstat(join(root, 'skills/codex/jhw-pr/references/pr-merge.md')), { code: 'ENOENT' });
  });
});

test('a guide that no skill would link, or that is not a plain file, stops generation', async () => {
  for (const [name, make] of [
    ['prmerge.md', (path) => writeFile(path, 'no owner')],
    ['pr-notes.txt', (path) => writeFile(path, 'not Markdown')],
    ['pr-merge.md', (path) => symlink('/etc/hostname', path)],
    ['pr-run.md', (path) => writeFile(path, 'executable', { mode: 0o755 })],
  ]) {
    await fixture(async (root, generate) => {
      await mkdir(join(root, 'skills/claude/guides'));
      await make(join(root, 'skills/claude/guides', name));
      const result = await generate();
      assert.notEqual(result.exit, 0, `${name} must stop generation`);
      assert.match(result.stderr, new RegExp(name.replace('.', '\\.')), `${name}: the error must name the file`);
    });
  }
});

test('canonical runner must exist and have executable trusted file mode', async () => {
  await fixture(async (root, generate) => {
    const runner = join(root, 'skills/claude/scripts/task-finish.sh');
    await chmod(runner, 0o644);
    assert.notEqual((await generate()).exit, 0, 'non-executable canonical runner must fail generation');
    await rm(runner);
    assert.notEqual((await generate()).exit, 0, 'missing canonical runner must fail generation');
  });
});

test('canonical runner symlink cannot introduce an external executable', async () => {
  await fixture(async (root, generate) => {
    const runner = join(root, 'skills/claude/scripts/task-finish.sh');
    await rm(runner);
    await symlink('/bin/true', runner);
    assert.notEqual((await generate()).exit, 0, 'canonical runner must be a regular file');
  });
});
