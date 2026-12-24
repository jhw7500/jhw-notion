import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {declaredTests, runPart, verifyParts} from './ci-split-tests.mjs';

const scripts = path.dirname(fileURLToPath(import.meta.url));
function fixture(t, {library = path.join(scripts, 'test-support/sharded-test.mjs'), body = ''} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jhw-split-fixture-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const file = path.join(root, 'sample.mjs');
  fs.writeFileSync(file, `import test from ${JSON.stringify(library)};
for (const n of [0, 1, 2]) test(\`case #\${n} "quoted" \\\\\`, async t => { await t.test('nested', () => {}); });
test('skipped', {skip: 'reason'}, () => {});
${body}
`);
  return [file];
}
function run(files, ...shares) {
  // A nested `node --test` that inherits this run's test context would report to it instead of to its own reporters.
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try { return shares.map(share => runPart(files, share)); }
  finally { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; }
}

test('two parts run every declared test once, including skipped ones', t => {
  const files = fixture(t);
  assert.deepEqual(declaredTests(files), ['case #0 "quoted" \\', 'case #1 "quoted" \\', 'case #2 "quoted" \\', 'skipped']);
  const parts = run(files, '1/2', '2/2');
  assert.deepEqual(parts, [{ran: [0, 2], status: 0}, {ran: [1, 3], status: 0}]);
  assert.deepEqual(verifyParts(files, parts.map(part => JSON.stringify(part.ran))), {declared: 4, problems: []});
});

test('a missing part, a repeated part and a file that ignores the split are rejected', t => {
  const files = fixture(t);
  assert.deepEqual(verifyParts(files, ['[0,2]', '']).problems,
    ['ran 0 times: case #1 "quoted" \\', 'ran 0 times: skipped', '4 tests are declared, but 2 ran']);
  assert.deepEqual(verifyParts(files, ['[0,2]', '[0,2]']).problems.slice(0, 2),
    ['ran 2 times: case #0 "quoted" \\', 'ran 0 times: case #1 "quoted" \\']);
  assert.deepEqual(verifyParts(files, ['[0,2]', '[1,3,-1]']).problems, ['4 tests are declared, but 5 ran']);
});

test('a failing test fails its part and still counts as run', t => {
  const files = fixture(t, {body: `test('broken', () => { throw new Error('expected failure'); });`});
  assert.deepEqual(run(files, '1/2', '2/2'), [{ran: [0, 2, 4], status: 1}, {ran: [1, 3], status: 0}]);
});

test('repeated names and an invalid share are refused', t => {
  assert.throws(() => declaredTests(fixture(t, {body: `test('skipped', () => {});`})), /unique names: \["skipped"\]/);
  for (const share of ['3/2', '0/2', 'half']) {
    const refused = spawnSync(process.execPath, fixture(t), {encoding: 'utf8', env: {...process.env, JHW_TEST_SHARD: share}});
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, new RegExp(`invalid JHW_TEST_SHARD: ${share}`));
  }
});

test('the real split files declare their tests through the shared helper', () => {
  const files = spawnSync(process.execPath, [path.join(scripts, 'ci-split-tests.mjs'), 'files'], {encoding: 'utf8'}).stdout.trim().split('\n');
  for (const file of files) {
    const text = fs.readFileSync(path.join(scripts, '..', file), 'utf8');
    assert.match(text, /from '\.\/test-support\/sharded-test\.mjs'/);
    assert.doesNotMatch(text, /from 'node:test'/);
  }
});
