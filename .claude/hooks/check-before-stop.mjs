// Runs this project's checks when Claude wants to finish, and sends it back if they fail.
// Registered in .claude/settings.json: SessionStart records the starting state, Stop checks.
// Skipped when nothing relevant changed, so questions and doc edits cost nothing.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CWD = '.';
// Tests that assert on elapsed time. They fail when the Mac is busy, so only `just check` and CI run them.
// The fuzz tests are here because every mutant has a time budget (checkInput in test/helpers/fuzz-harness.js).
const TIMING_TESTS = [
  'thins huge tracks to MAX_TRACK_POINTS keeping elevation extremes',
  'caps imported waypoints so matching stays fast',
  'fuel planning terminates on the corrupted FIT route',
  'loads the worst-case route within budget',
  'renders every sticker kind at the most expensive settings within budget',
  'caps climb detail at MAX_DETAIL_CLIMBS cards within budget',
  'seed inputs are valid and load',
  'GPX: mutants are rejected cleanly or render without NaN',
  'TCX: mutants are rejected cleanly or render without NaN',
  'FIT: mutants are rejected cleanly or render without NaN',
  'share link: mutants are rejected cleanly or render without NaN',
];
// Quoted for the shell. The names must not contain single quotes or regex characters.
const SKIP = TIMING_TESTS.map((name) => `--test-skip-pattern='^${name}$'`).join(' ');
// The commands of the `check` recipe in the justfile, minus the timing tests. Keep both in step.
const CHECKS = [
  'node scripts/stamp-assets.mjs --check',
  `node ${SKIP} --test`,
  `node ${SKIP} test/run.js`,
];
const WATCH = ['.', ':(exclude,glob)**/*.md', ':(exclude)docs', ':(exclude).claude', ':(exclude).agents'];
const NEEDS = '';

const input = JSON.parse(readFileSync(0, 'utf8'));
const root = process.env.CLAUDE_PROJECT_DIR;
const session = String(input.session_id).replace(/[^\w-]/g, '');
const stateFile = path.join(tmpdir(), `claude-check-${session}.json`);

function fingerprint() {
  const list = spawnSync('git', ['ls-files', '-coz', '--exclude-standard', '--', ...WATCH],
    { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (list.status !== 0) throw new Error(list.stderr || 'git ls-files failed');
  const hash = createHash('sha256');
  for (const file of [...new Set(list.stdout.split('\0'))].filter(Boolean).sort()) {
    const full = path.join(root, file);
    if (existsSync(full)) hash.update(file).update('\0').update(readFileSync(full));
  }
  return hash.digest('hex');
}

const save = (state) => writeFileSync(stateFile, JSON.stringify(state));
const tell = (systemMessage) => console.log(JSON.stringify({ systemMessage }));

const now = fingerprint();
if (input.hook_event_name === 'SessionStart') {
  save({ ok: now });
  process.exit(0);
}

const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
if (now === state.ok) process.exit(0);
if (NEEDS && !existsSync(path.join(root, NEEDS))) {
  tell(`Checks skipped: ${NEEDS} is missing.`);
  process.exit(0);
}
// Already sent back once for exactly this code: let Claude stop and explain.
if (input.stop_hook_active && now === state.failed) {
  tell('The project checks still fail.');
  process.exit(0);
}

for (const command of CHECKS) {
  const run = spawnSync(command, { cwd: path.join(root, CWD), shell: true, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (run.status === 127) {
    tell(`Checks skipped: "${command}" was not found.`);
    process.exit(0);
  }
  if (run.status !== 0) {
    save({ ...state, failed: now });
    // Test runners print failures in the middle, so list those lines first, then the end of the output.
    const output = `${run.stdout}\n${run.stderr}`.trim();
    const failures = output.split('\n').filter((line) => /^\s*(not ok|✖|×|FAIL)/.test(line)).slice(0, 40).join('\n');
    console.log(JSON.stringify({
      decision: 'block',
      reason: `"${command}" failed. Fix the cause, don't weaken the check. If you can't fix it, say so.\n\n${failures}\n\n${output.slice(-4000)}`,
    }));
    process.exit(0);
  }
}
save({ ok: now });
