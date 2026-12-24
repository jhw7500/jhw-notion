#!/usr/bin/env node
// Runs the slowest runtime test files in parts on separate CI jobs, and proves that the parts add up to the whole.
//   files                 print the split files
//   run <part>/<parts>    run one part; append split-<part>=<positions of the tests that ran> to $GITHUB_OUTPUT
//   verify <positions>... fail unless every declared test ran in exactly one of the given parts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const self = fileURLToPath(import.meta.url);
const SPLIT_FILES = ['scripts/test-runtime-deploy.mjs', 'scripts/test-runtime-coexist.mjs'];

// Also the reporter of its own runs: one JSON line for each top-level test that ran.
export default async function* ranTests(events) {
  for await (const {type, data} of events) {
    if ((type === 'test:pass' || type === 'test:fail') && data.nesting === 0) yield `${JSON.stringify(data.name)}\n`;
  }
}

const names = text => text.split('\n').filter(Boolean).map(line => JSON.parse(line));
export function declaredTests(files) {
  const declared = files.flatMap(file => names(execFileSync(process.execPath, [file],
    {encoding: 'utf8', env: {...process.env, JHW_TEST_SHARD: 'list'}, maxBuffer: 16 * 1024 * 1024})));
  const repeated = declared.filter((name, index) => declared.indexOf(name) !== index);
  if (declared.length === 0 || repeated.length > 0) throw new Error(`split tests need unique names: ${JSON.stringify(repeated)}`);
  return declared;
}

export function runPart(files, share) {
  const declared = declaredTests(files);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jhw-split-tests-'));
  try {
    const report = path.join(scratch, 'ran');
    const {status} = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-reporter-destination=stdout',
      `--test-reporter=${self}`, `--test-reporter-destination=${report}`, ...files],
    {stdio: 'inherit', env: {...process.env, JHW_TEST_SHARD: share}});
    const ran = names(fs.readFileSync(report, 'utf8')).map(name => declared.indexOf(name));
    return {ran, status: status === 0 && ran.includes(-1) ? 1 : status ?? 1};
  } finally { fs.rmSync(scratch, {recursive: true, force: true}); }
}

export function verifyParts(files, values) {
  const declared = declaredTests(files);
  const ran = values.flatMap(value => JSON.parse(value || '[]'));
  const problems = declared.flatMap((name, position) => {
    const times = ran.filter(candidate => candidate === position).length;
    return times === 1 ? [] : [`ran ${times} times: ${name}`];
  });
  if (ran.length !== declared.length) problems.push(`${declared.length} tests are declared, but ${ran.length} ran`);
  return {declared: declared.length, problems};
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === self) {
  const [command, ...values] = process.argv.slice(2);
  process.chdir(path.dirname(path.dirname(self)));
  if (command === 'files' && values.length === 0) {
    process.stdout.write(`${SPLIT_FILES.join('\n')}\n`);
  } else if (command === 'run' && values.length === 1 && /^\d+\/\d+$/.test(values[0])) {
    const {ran, status} = runPart(SPLIT_FILES, values[0]);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `split-${values[0].split('/')[0]}=${JSON.stringify(ran)}\n`);
    process.exitCode = status;
  } else if (command === 'verify' && values.length > 0) {
    const {declared, problems} = verifyParts(SPLIT_FILES, values);
    for (const problem of problems) console.error(problem);
    if (problems.length === 0) console.log(`split tests: ${declared} declared, each ran once in ${values.length} parts`);
    process.exitCode = problems.length === 0 ? 0 : 1;
  } else {
    console.error('usage: ci-split-tests.mjs files | run <part>/<parts> | verify <positions>...');
    process.exitCode = 2;
  }
}
