// node:test for the files that CI runs in parts (scripts/ci-split-tests.mjs). JHW_TEST_SHARD=<part>/<parts> registers
// only that part of the top-level tests, dealt out in declaration order. JHW_TEST_SHARD=list prints their names and
// runs none. Unset, this is node:test itself.
import nodeTest from 'node:test';

const selection = process.env.JHW_TEST_SHARD ?? '';
const [part, parts] = (/^([1-9]\d?)\/([1-9]\d?)$/.exec(selection) ?? []).slice(1).map(Number);
if (selection && selection !== 'list' && !(part <= parts)) throw new Error(`invalid JHW_TEST_SHARD: ${selection}`);

let declared = 0;
function select(name, ...rest) {
  const position = declared++;
  if (selection === 'list') process.stdout.write(`${JSON.stringify(name)}\n`);
  else if (position % parts === part - 1) return nodeTest(name, ...rest);
}
export const test = selection ? select : nodeTest;
export default test;
