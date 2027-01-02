#!/usr/bin/env node
// Runs skills/claude/scripts/pr-review-request.sh as a user would: a real git checkout, the real shared contract
// files and the real jq queries. Only GitHub and the clock are replaced, and any call the fake does not know fails.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const installed = join(root, 'skills/claude/scripts/pr-review-request.sh');
const codexInstalled = join(root, 'skills/codex/jhw-pr/references/pr-review-request.sh');
const which = name => execFileSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
const real = { date: which('date'), git: which('git'), jq: which('jq') };
const START = Date.parse('2026-08-29T00:00:00Z') / 1000;
const iso = epoch => new Date(epoch * 1000).toISOString().replace('.000Z', 'Z');
const BOT = 'chatgpt-codex-connector[bot]';
const RUN = id => `https://github.com/example/repo/actions/runs/${id}`;
const WORKFLOW = ['name: Claude Code', 'run-name: jhw-review-comment-${{ github.event.comment.id || github.run_id }}', '',
  'on:', '  issue_comment:', '    types: [created]', ''].join('\n');
const canary = { id: 5, user: { login: BOT, type: 'Bot' }, created_at: '2026-08-01T00:00:00Z',
  html_url: 'https://github.com/example/repo/pull/7#issuecomment-5', body: 'Codex Review: no major issues.' };

const sandbox = mkdtempSync(join(tmpdir(), 'jhw-pr-review-request-'));
after(() => rmSync(sandbox, { recursive: true, force: true }));
const git = (cwd, ...args) => execFileSync(real.git, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', cwd, ...args],
  { encoding: 'utf8' }).trim();

// One checkout with the PR commits, one that has to fetch them first.
const checkout = join(sandbox, 'checkout');
const stale = join(sandbox, 'stale');
mkdirSync(checkout);
git(checkout, 'init', '-q', '-b', 'main');
writeFileSync(join(checkout, 'file'), 'one\n');
git(checkout, 'add', 'file');
git(checkout, 'commit', '-qm', 'base');
execFileSync(real.git, ['clone', '-q', checkout, stale]);
const base = git(checkout, 'rev-parse', 'HEAD');
writeFileSync(join(checkout, 'file'), 'two\n');
git(checkout, 'commit', '-qam', 'head');
const head = git(checkout, 'rev-parse', 'HEAD');
git(checkout, 'update-ref', 'refs/pull/42/head', head);
git(checkout, 'remote', 'add', 'origin', 'https://github.com/example/repo.git');
git(stale, 'remote', 'set-url', 'origin', 'https://github.com/example/repo.git');

const fakeGh = `#!${process.execPath}
const fs = require('node:fs'); const { spawnSync } = require('node:child_process');
const dir = process.env.FAKE_DIR; const argv = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(dir + '/state.json', 'utf8'));
const clock = Number(fs.readFileSync(dir + '/clock', 'utf8')); const tick = Number(fs.readFileSync(dir + '/tick', 'utf8'));
const view = { ...state.world }; for (const [at, change] of Object.entries(state.later || {})) if (tick >= Number(at)) Object.assign(view, change);
if (state.after && fs.readFileSync(dir + '/log', 'utf8').includes(state.after[0])) Object.assign(view, state.after[1]);
const option = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const log = extra => fs.appendFileSync(dir + '/log', JSON.stringify({ argv, tick, ...extra }) + '\\n');
// A plain process.stdout.write loses the rest of a long answer when the pipe is small, which happens on a busy host.
const say = text => fs.writeFileSync(1, text);
const give = value => {
  const query = option('--jq') ?? option('-q');
  if (query === undefined) { say(typeof value === 'string' ? value : JSON.stringify(value)); process.exit(0); }
  const r = spawnSync(${JSON.stringify(real.jq)}, ['-r', query], { input: JSON.stringify(value), encoding: 'utf8' });
  if (r.status !== 0) { process.stderr.write(r.stderr); log({ unknown: 'jq' }); process.exit(1); }
  say(r.stdout); process.exit(0);
};
const what = argv.join(' ');
if ((view.fail || []).some(part => what.includes(part))) { log({ failed: true }); process.stderr.write('gh: Bad gateway (HTTP 502)\\n'); process.exit(1); }
if ((view.missing || []).some(part => what.includes(part))) { log({ missing: true }); process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1); }
if (argv[0] === 'pr' && argv[1] === 'view' && argv[2] === '42' && option('--repo') === 'example/repo') { log(); give({ state: view.state, headRefOid: view.head, baseRefOid: view.base }); }
if (argv[0] !== 'api') { log({ unknown: 'command' }); process.exit(1); }
const endpoint = argv.slice(1).find((a, i, all) => !a.startsWith('-') && !['-X', '-f', '-H', '--jq'].includes(all[i - 1]));
const path = endpoint.split('?')[0]; const R = 'repos/example/repo';
if (endpoint === 'user') { log(); give({ login: 'octo' }); }
if (endpoint === 'graphql') { log(); give({ data: { repository: { pullRequests: { nodes: [] } } } }); }
if (path === R + '/issues/42/comments' && option('-X') === 'POST') {
  const body = option('-f').slice('body='.length); const id = 9001 + state.posted.length;
  const made = { id, user: { login: 'octo', type: 'User' }, created_at: new Date(clock * 1000).toISOString().replace('.000Z', 'Z'), body, html_url: 'https://github.com/example/repo/pull/42#issuecomment-' + id };
  state.posted.push(made); fs.writeFileSync(dir + '/state.json', JSON.stringify(state)); log({ post: body, id }); give(made);
}
if (option('-X')) { log({ unknown: 'write' }); process.exit(1); }
log();
if (path === R + '/issues/42/comments') give([...view.comments, ...state.posted]);
if (path === R + '/issues/comments') give(view.repoComments);
if (path === R + '/pulls/comments') give([]);
if (path === R + '/pulls/42/reviews') give(view.reviews);
if (path === R + '/pulls/42/comments') give(view.inline);
if (path === R + '/issues/42/reactions') give([]);
let m = path.match(/issues\\/comments\\/(\\d+)\\/reactions$/); if (m) give(view.reactions[m[1]] || []);
if (path === R + '/actions/workflows/claude.yml') give({ state: view.workflowState, path: '.github/workflows/claude.yml' });
if (path === R + '/contents/.github/workflows/claude.yml') give(view.workflowText);
if (path === R + '/actions/workflows/claude.yml/runs') give({ workflow_runs: view.runs.filter(r => r.path.startsWith('.github/workflows/claude.yml')) });
if (path === R + '/actions/runs') give({ workflow_runs: view.runs });
log({ unknown: 'endpoint' }); process.exit(1);
`;

const reaction = (content, at) => ({ id: 77, user: { login: BOT, type: 'Bot' }, content, created_at: iso(at) });
const run = (id, request, status, conclusion, path = '.github/workflows/claude.yml') => ({ id, path, status, conclusion,
  event: 'issue_comment', display_title: `jhw-review-comment-${request}`, html_url: RUN(id) });
const answer = (id, runId, first = "**Claude finished @octo's task in 54s**") => ({ id, user: { login: 'claude[bot]', type: 'Bot' },
  created_at: iso(START + 60), html_url: `https://github.com/example/repo/pull/42#issuecomment-${id}`, body: `${first} —— [View job](${RUN(runId)})\n\n### Review\nP1 is fine.` });
const requestUrl = id => `request=https://github.com/example/repo/pull/42#issuecomment-${id}`;

let count = 0;
async function ask({ world = {}, later = {}, after: afterCall, posted = [], args = [], reviewers, cwd = checkout, script = installed, node }) {
  const dir = join(sandbox, `run-${count += 1}`);
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, 'clock'), String(START));
  writeFileSync(join(dir, 'tick'), '0');
  writeFileSync(join(dir, 'log'), '');
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ later, after: afterCall, posted, world: { state: 'OPEN', head, base, comments: [],
    repoComments: [canary], reviews: [], inline: [], reactions: {}, runs: [], workflowState: 'active', workflowText: WORKFLOW, ...world } }));
  const tools = { gh: fakeGh,
    date: `#!/usr/bin/env bash\nif [[ "$*" == +%s ]]; then cat "$FAKE_DIR/clock"; else exec ${real.date} "$@"; fi\n`,
    sleep: '#!/usr/bin/env bash\necho $(( $(cat "$FAKE_DIR/clock") + ${1%.*} )) >"$FAKE_DIR/clock"; echo $(( $(cat "$FAKE_DIR/tick") + 1 )) >"$FAKE_DIR/tick"\n',
    git: `#!/usr/bin/env bash\nif [[ "\${1}" == fetch ]]; then shift; a=(); for x in "$@"; do [[ "$x" == origin ]] && x=${checkout}; a+=("$x"); done; exec ${real.git} fetch "\${a[@]}"; fi\nexec ${real.git} "$@"\n`,
    ...(node ? { node } : {}) };
  for (const [name, text] of Object.entries(tools)) { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); }
  const argv = [script, '--repo', 'example/repo', '--pr', '42', ...(reviewers === undefined ? [] : ['--reviewers', reviewers]), ...args];
  const result = await new Promise(done => execFile('bash', argv, { cwd, timeout: 120000, env: { HOME: dir, TMPDIR: dir, FAKE_DIR: dir,
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}` } }, (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout, stderr })));
  const log = readFileSync(join(dir, 'log'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.deepEqual(log.filter(entry => entry.unknown), [], 'the command may only use the GitHub calls this test knows');
  assert.equal(log.some(entry => /label/i.test(entry.argv.filter(a => !a.startsWith('body=')).join(' '))), false, 'no label is ever touched');
  const posts = log.filter(entry => entry.post);
  return { ...result, log, posted: JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).posted, seconds: Number(readFileSync(join(dir, 'clock'), 'utf8')) - START,
    asked: posts.filter(entry => entry.post.startsWith('@')).map(entry => entry.post.split('\n')[0]),
    recorded: posts.filter(entry => entry.post.includes('app-review-result-state:')).map(entry =>
      JSON.parse(Buffer.from(entry.post.match(/app-review-result-state:(\S+) -->/)[1], 'base64').toString())) };
}

const receipt = (name, state) => `<!-- jhw-pr:app-review-${name}:v1 -->\n<!-- jhw-pr:app-review-${name}-state:${Buffer.from(JSON.stringify(state)).toString('base64')} -->`;
const mine = (id, at, body) => ({ id, user: { login: 'octo', type: 'User' }, created_at: iso(at), body, html_url: `https://github.com/example/repo/pull/42#issuecomment-${id}` });
function codexRequest(id, at, forHead = head, forBase = base) {
  const state = { schema: 1, reviewer: 'codex', pr: 42, head: forHead, base_oid: forBase, diff_hash: '1'.repeat(64), snapshot: `${id}`.padStart(64, '0'),
    approval: { level: 'none', token: '', reason_b64: '' } };
  return { state, comment: mine(id, at, `@codex review\n\n<!-- jhw-pr:review-request reviewer=codex head=${forHead} base=${forBase} -->\n${receipt('attempt', state)}`) };
}
function finishedRequests(total) {
  return Array.from({ length: total }, (_, i) => {
    const { state, comment } = codexRequest(100 + i * 2, START - 9000 + i * 600, String(i + 1).repeat(40));
    return [comment, mine(101 + i * 2, START - 8900 + i * 600, receipt('result', { schema: 1, reviewer: 'codex', pr: 42, request_comment_id: comment.id,
      head: state.head, base_oid: base, diff_hash: state.diff_hash, snapshot: state.snapshot, status: 'CLEAN', reason: 'none', blocking_count: 0, finding_digest: 'none', elapsed_seconds: 100 }))];
  }).flat();
}

describe('pr-review-request.sh', { concurrency: 6 }, () => {
  it('asks only Codex and reports its answer', async () => {
    const r = await ask({ reviewers: 'codex', later: { 2: { reactions: { 9001: [reaction('+1', START + 30)] } } } });
    assert.equal(r.stdout, `codex CLEAN blocking=0 ${requestUrl(9001)}\n`, r.stderr);
    assert.equal(r.code, 0);
    assert.deepEqual(r.asked, ['@codex review']);
    assert.equal(r.log.some(entry => entry.argv.join(' ').includes('claude.yml')), false, 'the other reviewer is not even looked up');
    assert.deepEqual(r.recorded.map(({ status, request_comment_id }) => [status, request_comment_id]), [['CLEAN', 9001]]);
  });

  it('reports blocking Codex findings as an answer, not as a failure', async () => {
    const review = { id: 31, user: { login: BOT, type: 'Bot' }, commit_id: head, submitted_at: iso(START + 30), state: 'COMMENTED', body: '**P1** This drops the lock.' };
    const r = await ask({ reviewers: 'codex', later: { 1: { reviews: [review] } } });
    assert.equal(r.stdout, `codex FEEDBACK blocking=1 ${requestUrl(9001)}\n`, r.stderr);
    assert.equal(r.code, 0);
  });

  it('asks only Claude and follows the run of its own request in claude.yml', async () => {
    const others = [run(900, 9001, 'completed', 'failure', '.github/workflows/gemini-dispatch.yml'), run(901, 8000, 'completed', 'failure')];
    const r = await ask({ reviewers: 'claude', cwd: sandbox, later: { 1: { runs: [...others, run(500, 9001, 'in_progress', null)] },
      3: { runs: [...others, run(500, 9001, 'completed', 'success')], comments: [answer(9100, 901), answer(9101, 500), answer(9102, 5001)] } } });
    assert.equal(r.stdout, `claude ANSWERED answer=https://github.com/example/repo/pull/42#issuecomment-9101 ${requestUrl(9001)}\n`, r.stderr);
    assert.equal(r.code, 0);
    assert.deepEqual(r.asked, ['@claude review']);
    assert.equal(r.seconds, 60, 'the answer counts only after the run has finished');
  });

  it('does not take another workflow\'s success for the Claude run', async () => {
    const r = await ask({ reviewers: 'claude', later: { 1: { runs: [run(500, 9001, 'completed', 'failure', '.github/workflows/claude.yml@refs/heads/main'),
      run(900, 9001, 'completed', 'success', '.github/workflows/gemini-dispatch.yml')], comments: [answer(9100, 900)] } } });
    assert.equal(r.stdout, `claude FAILED reason=workflow_failure run=${RUN(500)} ${requestUrl(9001)}\n`, r.stderr);
    assert.equal(r.code, 1);
  });

  for (const [name, change, reason, link] of [
    ['a Claude error reply', { runs: [run(500, 9001, 'completed', 'success')], comments: [answer(9100, 500, '**Claude encountered an error**')] }, 'reviewer_response_failed', 'answer=https://github.com/example/repo/pull/42#issuecomment-9100'],
    ['a run without a reply', { runs: [run(500, 9001, 'completed', 'success')] }, 'answer_missing', `run=${RUN(500)}`],
    ['a run whose jobs were all skipped', { runs: [run(500, 9001, 'completed', 'skipped')] }, 'workflow_skipped', `run=${RUN(500)}`],
    ['a run that never starts', {}, 'run_not_started', ''],
  ]) it(`does not report ${name} as an answer`, async () => {
    const r = await ask({ reviewers: 'claude', world: change });
    assert.equal(r.stdout, `claude FAILED reason=${reason}${link && ` ${link}`} ${requestUrl(9001)}\n`, r.stderr);
    assert.equal(r.code, 1);
  });

  it('asks both when both are named and prints one line each', async () => {
    const r = await ask({ reviewers: 'claude,codex', script: codexInstalled, later: { 1: { reactions: { 9001: [reaction('+1', START + 5)] },
      runs: [run(500, 9002, 'completed', 'success')], comments: [answer(9100, 500)] } } });
    assert.deepEqual(r.stdout.split('\n').map(line => line.split(' ').slice(0, 2).join(' ')), ['codex CLEAN', 'claude ANSWERED', ''], r.stderr);
    assert.deepEqual(r.asked, ['@codex review', '@claude review']);
  });

  it('continues an earlier request for the same head and base, for its own full time', async () => {
    const claudeMarker = `@claude review\n\n<!-- jhw-pr:mention-request reviewer=claude head=${head} base=${base} -->`;
    const comments = [codexRequest(800, START - 7200).comment, mine(801, START - 7200, claudeMarker)];
    const r = await ask({ reviewers: 'codex,claude', world: { comments }, later: { 3: { reactions: { 800: [reaction('+1', START + 50)] },
      runs: [run(500, 801, 'completed', 'success')], comments: [...comments, answer(9100, 500)] } } });
    assert.equal(r.stdout, `codex CLEAN blocking=0 ${requestUrl(800)}\nclaude ANSWERED answer=https://github.com/example/repo/pull/42#issuecomment-9100 ${requestUrl(801)}\n`, r.stderr);
    assert.deepEqual(r.asked, []);
  });

  it('asks again when the earlier request was for another head or base', async () => {
    const comments = [mine(801, START - 7200, `@claude review\n\n<!-- jhw-pr:mention-request reviewer=claude head=${head} base=${'9'.repeat(40)} -->`),
      mine(802, START - 7100, `@claude review\n\n<!-- jhw-pr:mention-request reviewer=claude head=${'9'.repeat(40)} base=${base} -->`)];
    const r = await ask({ reviewers: 'claude', world: { comments, runs: [run(500, 9001, 'completed', 'success')] }, later: { 1: { comments: [...comments, answer(9100, 500)] } } });
    assert.deepEqual(r.asked, ['@claude review']);
    assert.match(r.stdout, /^claude ANSWERED/, r.stderr);
  });

  it('keeps the App review budget and prints what an approval needs', async () => {
    const comments = finishedRequests(3);
    const refused = await ask({ reviewers: 'codex,claude', world: { comments } });
    assert.equal(refused.code, 4, refused.stderr);
    assert.equal(refused.stdout, '');
    assert.deepEqual(refused.asked, [], 'no other reviewer is asked either');
    const token = refused.stderr.match(/--approve-app-review (codex:app-review-approve-v1-[0-9a-f]{64})/)?.[1];
    assert.ok(token, refused.stderr);
    const approved = await ask({ reviewers: 'codex', world: { comments }, args: ['--approve-app-review', token], later: { 1: { reactions: { 9001: [reaction('+1', START + 5)] } } } });
    assert.match(approved.stdout, /^codex CLEAN/, approved.stderr);
    assert.deepEqual(approved.asked, ['@codex review']);
    const override = await ask({ reviewers: 'codex', world: { comments: finishedRequests(5) } });
    assert.equal(override.code, 4);
    assert.match(override.stderr, /--override-app-review codex:app-review-override-v1-[0-9a-f]{64} --override-reason/);
  });

  for (const [name, change] of [['head', { head: '7'.repeat(40) }], ['base', { base: '8'.repeat(40) }]]) {
    it(`drops the answers when the ${name} moves while waiting`, async () => {
      const r = await ask({ reviewers: 'codex,claude', world: { reactions: { 9001: [reaction('+1', START + 5)] } },
        later: { 2: { ...change, runs: [run(500, 9002, 'completed', 'success')], comments: [answer(9100, 500)] } } });
      assert.equal(r.code, 3, r.stderr);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /STOP scope_changed: /);
    });
  }

  it('drops an answer that was read just before the head moved', async () => {
    const r = await ask({ reviewers: 'claude', world: { runs: [run(500, 9001, 'completed', 'success')], comments: [answer(9100, 500)] },
      after: ['claude.yml/runs', { head: '7'.repeat(40) }] });
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.stdout, '');
  });

  it('asks nobody when the head moves during the checks', async () => {
    const r = await ask({ reviewers: 'codex,claude', after: ['contents/.github/workflows/claude.yml', { head: '7'.repeat(40) }] });
    assert.equal(r.code, 3, r.stderr);
    assert.deepEqual(r.asked, []);
  });

  it('says so when Codex has never answered in the repository, and still asks the other reviewer', async () => {
    const r = await ask({ reviewers: 'codex,claude', world: { repoComments: [], runs: [run(500, 9001, 'completed', 'success')] }, later: { 1: { comments: [answer(9100, 500)] } } });
    assert.match(r.stdout, /^codex UNAVAILABLE reason=canary_unavailable\nclaude ANSWERED /, r.stderr);
    assert.equal(r.code, 1);
    assert.deepEqual(r.asked, ['@claude review']);
  });

  for (const [name, change, code, reason] of [
    ['a failing Codex lookup', { fail: ['repos/example/repo/issues/comments?'] }, 5, 'canary_check_failed'],
    ['a failing last Codex lookup', { repoComments: [], fail: ['api graphql'] }, 5, 'canary_check_failed'],
    ['a failing Claude workflow lookup', { fail: ['actions/workflows/claude.yml'] }, 5, 'workflow_check_failed'],
    ['a failing Claude workflow file lookup', { fail: ['contents/.github/workflows/claude.yml'] }, 5, 'workflow_check_failed'],
    ['an unreadable PR', { fail: ['pr view'] }, 5, 'pr_lookup_failed'],
    ['a merged PR', { state: 'MERGED' }, 2, 'pr_not_open'],
    ['a failing request', { fail: ['-X POST'] }, 5, 'request_post_failed'],
  ]) it(`stops on ${name} without calling a reviewer missing`, async () => {
    const r = await ask({ reviewers: 'codex,claude', world: change });
    assert.equal(r.code, code, r.stderr);
    assert.match(r.stderr, new RegExp(`^STOP ${reason}: `, 'm'));
    assert.doesNotMatch(r.stdout + r.stderr, /unavailable/i);
    assert.deepEqual(r.asked, []);
  });

  it('stops on a node that cannot run the checks', async () => {
    const node = `#!/usr/bin/env bash\n[[ "\${1}" == --version ]] && { echo v12.22.9; exit 0; }\necho "SyntaxError: Unexpected token '.'" >&2; exit 1\n`;
    const r = await ask({ reviewers: 'codex', node });
    assert.equal(r.code, 5);
    assert.match(r.stderr, /^STOP node_unsupported: .*v12\.22\.9/m);
    assert.deepEqual(r.asked, []);
  });

  for (const [name, change, reason] of [
    ['is not installed', { missing: ['actions/workflows/claude.yml'] }, 'workflow_unavailable'],
    ['is turned off', { workflowState: 'disabled_manually' }, 'workflow_disabled'],
    ['does not name its runs', { workflowText: WORKFLOW.replace(/run-name.*\n/, '') }, 'workflow_event_contract_unsupported'],
    ['does not run on comments', { workflowText: WORKFLOW.replace('issue_comment', 'issues') }, 'workflow_event_contract_unsupported'],
  ]) it(`reports that the Claude workflow ${name}`, async () => {
    const r = await ask({ reviewers: 'claude', world: change });
    assert.equal(r.stdout, `claude UNAVAILABLE reason=${reason}\n`, r.stderr);
    assert.equal(r.code, 1);
    assert.deepEqual(r.asked, []);
  });

  it('waits through a passing lookup failure and never records it as a Codex result', async () => {
    const r = await ask({ reviewers: 'codex,claude', later: { 1: { fail: ['pulls/42/reviews', 'actions/workflows/claude.yml/runs'] }, 2: { fail: ['pr view'] },
      3: { fail: [], reactions: { 9001: [reaction('+1', START + 5)] }, runs: [run(500, 9002, 'completed', 'success')], comments: [answer(9100, 500)] } } });
    assert.match(r.stdout, /^codex CLEAN .*\nclaude ANSWERED /, r.stderr);
    assert.deepEqual(r.recorded.map(({ status }) => status), ['CLEAN']);
  });

  for (const [name, input, stdout] of [
    ['the Claude run', { reviewers: 'claude', world: { fail: ['claude.yml/runs'] } }, `claude FAILED reason=lookup_failed ${requestUrl(9001)}`],
    ['the Claude answer', { reviewers: 'claude', world: { runs: [run(500, 9001, 'completed', 'success')] }, after: ['claude.yml/runs', { fail: ['issues/42/comments'] }] },
      `claude FAILED reason=lookup_failed run=${RUN(500)} ${requestUrl(9001)}`],
    ['the Codex signals', { reviewers: 'codex', world: { fail: ['pulls/42/reviews'] } }, `codex FAILED reason=signal_lookup_failed ${requestUrl(9001)}`],
  ]) it(`does not call it silence when ${name} could not be read until the end`, async () => {
    const r = await ask({ ...input, args: ['--timeout', '5'] });
    assert.equal(r.stdout, `${stdout}\n`, r.stderr);
    assert.equal(r.code, 5);
    assert.deepEqual(r.recorded, []);
  });

  it('records the Codex answer that it read, even when the next lookup fails', async () => {
    const r = await ask({ reviewers: 'codex', world: { reactions: { 9001: [reaction('+1', START + 5)] } },
      after: ['issues/comments/9001/reactions', { fail: ['pulls/42/reviews'] }] });
    assert.match(r.stdout, /^codex CLEAN /, r.stderr);
    assert.deepEqual(r.recorded.map(({ status }) => status), ['CLEAN']);
  });

  it('tries again when the Codex answer could not be recorded, but not forever', async () => {
    const signal = { reactions: { 9001: [reaction('+1', START + 5)] } };
    const once = await ask({ reviewers: 'codex', later: { 1: { ...signal, fail: ['-X POST'] }, 2: { fail: [] } } });
    assert.match(once.stdout, /^codex CLEAN /, once.stderr);
    assert.deepEqual(once.recorded.map(({ status }) => status), ['CLEAN']);
    const never = await ask({ reviewers: 'codex', later: { 1: { ...signal, fail: ['-X POST'] } } });
    assert.equal(never.stdout, `codex FAILED reason=result_record_failed ${requestUrl(9001)}\n`, never.stderr);
    assert.equal(never.code, 5, 'the reviewer did answer');
    assert.equal(never.seconds, 60);
  });

  const clean = { reactions: { 9001: [reaction('+1', START + 5)] } };
  const finished = { runs: [run(500, 9001, 'completed', 'success')] };
  const refusal = { comments: [{ id: 9500, user: { login: BOT, type: 'Bot' }, created_at: iso(START + 5), html_url: 'https://github.com/example/repo/pull/42#issuecomment-9500',
    body: 'You have reached your Codex usage limits for code reviews.' }] };
  for (const [name, input, code, stdout] of [
    ['a Codex answer read in the last look but not recorded', { reviewers: 'codex', later: { 3: { ...clean, fail: ['-X POST'] } } }, 5,
      `codex FAILED reason=result_record_failed ${requestUrl(9001)}`],
    ['a Codex answer not recorded and then unreadable', { reviewers: 'codex', later: { 2: { ...clean, fail: ['-X POST'] }, 3: { fail: ['pulls/42/reviews'] } } }, 5,
      `codex FAILED reason=result_record_failed ${requestUrl(9001)}`],
    ['a Codex refusal read in the last look but not recorded', { reviewers: 'codex', later: { 3: { ...refusal, fail: ['-X POST'] } } }, 1,
      `codex FAILED reason=reviewer_response_failed ${requestUrl(9001)}`],
    ['a silent Codex whose timeout could not be recorded', { reviewers: 'codex', later: { 1: { fail: ['-X POST'] } } }, 1, `codex TIMEOUT ${requestUrl(9001)}`],
    ['a withdrawn Codex answer that was not recorded', { reviewers: 'codex', later: { 1: { ...clean, fail: ['-X POST'] }, 3: { reactions: {} } } }, 1,
      `codex TIMEOUT ${requestUrl(9001)}`],
    ['a Claude run that ended without an answer', { reviewers: 'claude', later: { 3: finished } }, 1,
      `claude FAILED reason=answer_missing run=${RUN(500)} ${requestUrl(9001)}`],
    ['a Claude run that was started again', { reviewers: 'claude', later: { 2: finished, 3: { runs: [run(500, 9001, 'in_progress', null)] } } }, 1,
      `claude TIMEOUT run=${RUN(500)} ${requestUrl(9001)}`],
  ]) it(`says at the time limit what it knows about ${name}`, async () => {
    const r = await ask({ ...input, args: ['--timeout', '1'] });
    assert.equal(r.stdout, `${stdout}\n`, r.stderr);
    assert.equal(r.code, code);
    assert.equal(r.seconds, 60);
  });

  it('reports a Codex refusal as itself when it cannot be recorded, also after a recorded timeout', async () => {
    const never = await ask({ reviewers: 'codex', later: { 1: { ...refusal, fail: ['-X POST'] } } });
    const silent = await ask({ reviewers: 'codex', args: ['--timeout', '1'] });
    assert.deepEqual(silent.recorded.map(({ status }) => status), ['TIMEOUT'], silent.stderr);
    const again = await ask({ reviewers: 'codex', posted: silent.posted, world: refusal });
    for (const r of [never, again]) {
      assert.equal(r.stdout, `codex FAILED reason=reviewer_response_failed ${requestUrl(9001)}\n`, r.stderr);
      assert.equal(r.code, 1);
    }
  });

  const both = { reviewers: 'codex,claude' };
  const claudeAnswer = { runs: [run(500, 9002, 'completed', 'success')], comments: [answer(9100, 500)] };
  for (const [name, later, stdout] of [
    ['only Codex has answered', { 1: clean, 2: { state: 'MERGED' } }, `codex CLEAN blocking=0 ${requestUrl(9001)}\n`],
    ['only Claude has answered', { 1: claudeAnswer, 2: { state: 'CLOSED' } }, `claude ANSWERED answer=https://github.com/example/repo/pull/42#issuecomment-9100 ${requestUrl(9002)}\n`],
    ['a Codex answer is not recorded yet', { 1: { ...clean, fail: ['-X POST'] }, 2: { state: 'MERGED' } }, `codex FAILED reason=result_record_failed ${requestUrl(9001)}\n`],
    ['a Codex answer was withdrawn before it was recorded', { 1: { ...clean, fail: ['-X POST'] }, 2: { reactions: {} }, 3: { state: 'MERGED' } }, ''],
    ['nobody has answered', { 2: { state: 'MERGED' } }, ''],
  ]) it(`prints what it has read when the PR is closed while ${name}`, async () => {
    const r = await ask({ ...both, later });
    assert.equal(r.stdout, stdout, r.stderr);
    assert.match(r.stderr, /^STOP pr_not_open: /m);
    assert.equal(r.code, 2);
    assert.equal(r.seconds, 20 * Math.max(...Object.keys(later)));
  });

  it('reports a finished wait as usual when the PR is merged right after the last answer', async () => {
    const r = await ask({ ...both, later: { 1: { ...clean, ...claudeAnswer } }, after: ['app-review-result-state:', { state: 'MERGED' }] });
    assert.match(r.stdout, /^codex CLEAN .*\nclaude ANSWERED /, r.stderr);
    assert.equal(r.code, 0);
  });

  it('asks nobody when the PR is merged during the checks, and stops waiting when it is merged later', async () => {
    const checks = await ask({ reviewers: 'codex,claude', after: ['contents/.github/workflows/claude.yml', { state: 'MERGED' }] });
    assert.equal(checks.code, 2, checks.stderr);
    assert.match(checks.stderr, /^STOP pr_not_open: /m);
    assert.deepEqual(checks.asked, []);
    const waiting = await ask({ reviewers: 'claude', later: { 2: { state: 'MERGED' } } });
    assert.equal(waiting.code, 2, waiting.stderr);
    assert.match(waiting.stderr, /^STOP pr_not_open: /m);
    assert.equal(waiting.seconds, 40);
  });

  it('says how to go on when a Codex request for another head is still open', async () => {
    const r = await ask({ reviewers: 'codex,claude', world: { comments: [codexRequest(800, START - 120, '7'.repeat(40)).comment] } });
    assert.equal(r.code, 4, r.stderr);
    assert.match(r.stderr, /^an earlier Codex request .* older than 20 minutes.*--reviewers claude/m);
    assert.match(r.stderr, /^STOP app_review_pending: /m);
    assert.deepEqual(r.asked, []);
  });

  it('records the answer to an earlier request for another head and asks again', async () => {
    const old = '7'.repeat(40);
    const comments = [codexRequest(800, START - 120, old).comment];
    const later = { 1: { reactions: { 9002: [reaction('+1', START + 10)] } } };
    const review = { id: 31, user: { login: BOT, type: 'Bot' }, commit_id: old, submitted_at: iso(START - 60), state: 'COMMENTED', body: 'Codex Review' };
    const finding = { id: 32, user: { login: BOT, type: 'Bot' }, pull_request_review_id: 31, commit_id: head, original_commit_id: old, created_at: iso(START - 60), body: '**P1** This drops the lock.' };
    for (const [name, world, expected] of [
      ['clean', { reactions: { 800: [reaction('+1', START - 60)] } }, ['CLEAN', 0]],
      ['a finding that GitHub moved to the new head', { reviews: [review], inline: [finding] }, ['FEEDBACK', 1]],
    ]) {
      const r = await ask({ reviewers: 'codex', world: { comments, ...world }, later });
      assert.equal(r.stdout, `codex CLEAN blocking=0 ${requestUrl(9002)}\n`, `${name}: ${r.stderr}`);
      assert.deepEqual(r.recorded.map(({ request_comment_id, head: on, status, blocking_count }) => [request_comment_id, on, status, blocking_count]),
        [[800, old, ...expected], [9002, head, 'CLEAN', 0]], name);
    }
  });

  it('does not ask again when the answer to an earlier request cannot be read', async () => {
    const r = await ask({ reviewers: 'codex,claude', world: { comments: [codexRequest(800, START - 7200, '7'.repeat(40)).comment], fail: ['pulls/42/reviews'] } });
    assert.equal(r.code, 5, r.stderr);
    assert.match(r.stderr, /^STOP earlier_answer_unread: /m);
    assert.deepEqual([r.asked, r.recorded], [[], []], 'an unread answer is not a timeout');
  });

  it('gives up when the PR stays unreadable', async () => {
    const r = await ask({ reviewers: 'claude', later: { 1: { fail: ['pr view'] } } });
    assert.equal(r.code, 5, r.stderr);
    assert.match(r.stderr, /STOP pr_lookup_failed: .*ten times/);
    assert.equal(r.stdout, '');
  });

  it('ends at the time limit and goes on when it is run again', async () => {
    const r = await ask({ reviewers: 'codex,claude', args: ['--timeout', '5'], world: { runs: [run(500, 9002, 'queued', null)] } });
    assert.equal(r.stdout, `codex TIMEOUT ${requestUrl(9001)}\nclaude TIMEOUT run=${RUN(500)} ${requestUrl(9002)}\n`, r.stderr);
    assert.equal(r.code, 1);
    assert.equal(r.seconds, 300);
    const again = await ask({ reviewers: 'codex,claude', posted: r.posted, later: { 1: { reactions: { 9001: [reaction('+1', START + 400)] },
      runs: [run(500, 9002, 'completed', 'success')], comments: [answer(9100, 500)] } } });
    assert.match(again.stdout, /^codex CLEAN .*-9001\nclaude ANSWERED .*-9002\n$/, again.stderr);
    assert.deepEqual(again.asked, [], 'the same command goes on waiting for the same requests');
  });

  it('fetches the PR commits when the checkout does not have them', async () => {
    assert.throws(() => git(stale, 'cat-file', '-e', head));
    const r = await ask({ reviewers: 'codex', cwd: stale, later: { 1: { reactions: { 9001: [reaction('+1', START + 5)] } } } });
    assert.match(r.stdout, /^codex CLEAN/, r.stderr);
  });

  it('needs a checkout of the same repository for Codex', async () => {
    const other = join(sandbox, 'other');
    mkdirSync(other);
    git(other, 'init', '-q');
    git(other, 'remote', 'add', 'origin', 'https://github.com/example/other.git');
    const r = await ask({ reviewers: 'codex', cwd: other });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /STOP wrong_checkout: /);
    assert.deepEqual(r.asked, []);
  });

  for (const [name, input] of [
    ['no reviewer', {}], ['an empty reviewer list', { reviewers: '' }], ['an unknown reviewer', { reviewers: 'codex,gemini' }], ['a repeated reviewer', { reviewers: 'codex,codex' }],
    ['an unknown option', { reviewers: 'codex', args: ['--merge', 'now'] }], ['a missing value', { reviewers: 'codex', args: ['--timeout'] }],
    ['a timeout of zero', { reviewers: 'codex', args: ['--timeout', '0'] }], ['a malformed PR number', { reviewers: 'codex', args: ['--pr', '42x'] }],
    ['a malformed repository', { reviewers: 'codex', args: ['--repo', 'example'] }], ['a malformed approval', { reviewers: 'codex', args: ['--approve-app-review', 'yes'] }],
  ]) it(`refuses ${name} before any GitHub call`, async () => {
    const r = await ask(input);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /STOP usage: /);
    assert.deepEqual(r.log, []);
  });
});
