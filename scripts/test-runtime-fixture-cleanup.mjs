import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {makeRuntimeFixtureRemovable, removeRuntimeFixture} from './test-support/runtime-fixture-cleanup.mjs';

test('runtime fixture cleanup opens only release skill directories without following links', t => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'jhw-fixture-cleanup-'));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'jhw-fixture-external-'));
  t.after(() => {
    fs.chmodSync(external, 0o700);
    fs.rmSync(external, {recursive: true, force: true});
    fs.rmSync(outer, {recursive: true, force: true});
  });
  const release = 'r-' + '1'.repeat(40) + '-' + '2'.repeat(64);
  const skills = path.join(outer, 'repo/.jhw-runtime/releases', release, 'skills');
  const nested = path.join(skills, 'codex/jhw-task');
  fs.mkdirSync(nested, {recursive: true, mode: 0o755});
  const skill = path.join(nested, 'SKILL.md');
  fs.writeFileSync(skill, 'fixture\n', {mode: 0o444});
  fs.chmodSync(external, 0o500);
  fs.symlinkSync(external, path.join(skills, 'external'));
  for (const directory of [nested, path.dirname(nested), skills]) fs.chmodSync(directory, 0o555);

  makeRuntimeFixtureRemovable(outer, {repositories: ['repo']});

  assert.equal(fs.statSync(skills).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.dirname(nested)).mode & 0o777, 0o755);
  assert.equal(fs.statSync(nested).mode & 0o777, 0o755);
  assert.equal(fs.statSync(skill).mode & 0o777, 0o444);
  assert.equal(fs.statSync(external).mode & 0o777, 0o500);
  removeRuntimeFixture(outer, {repositories: ['repo']});
  assert.equal(fs.existsSync(outer), false);
});

test('runtime fixture cleanup unlinks a foreign runtime symlink without traversing it', t => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'jhw-fixture-cleanup-'));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'jhw-fixture-external-'));
  t.after(() => {
    fs.rmSync(external, {recursive: true, force: true});
    fs.rmSync(outer, {recursive: true, force: true});
  });
  fs.writeFileSync(path.join(external, 'preserved'), 'foreign\n');
  fs.symlinkSync(external, path.join(outer, '.jhw-runtime'));

  removeRuntimeFixture(outer);

  assert.equal(fs.existsSync(outer), false);
  assert.equal(fs.readFileSync(path.join(external, 'preserved'), 'utf8'), 'foreign\n');
});
