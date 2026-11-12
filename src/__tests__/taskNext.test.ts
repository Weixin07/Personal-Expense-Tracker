import { execFileSync, spawnSync } from 'child_process';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const REPO_ROOT = join(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'task-next.mjs');

/**
 * Stand-in for the Claude Code CLI, shaped by what the real one did in the
 * spikes. It logs every call to calls.jsonl and keeps sessions in agents.json.
 * `agents --json` also lists one interactive session, as the real CLI lists
 * the terminal it runs in. A short id is its session id's first 8 characters.
 * A session it starts is `working` and `busy`; tests set a finished turn the
 * way the real CLI listed one, `blocked` and `idle`. `rm` drops a session from
 * the list. STUB_STOP_FAIL and STUB_RM_FAIL name an id whose `stop` or `rm`
 * fails; `rm` fails with the message the real CLI gave when its background
 * service didn't answer.
 */
const STUB = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
const dir = process.env.STUB_DIR;
const args = process.argv.slice(2);
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify(args) + '\\n');
const agentsFile = join(dir, 'agents.json');
const agents = existsSync(agentsFile) ? JSON.parse(readFileSync(agentsFile, 'utf8')) : [];
const save = () => writeFileSync(agentsFile, JSON.stringify(agents));
const nextId = () => {
  const counter = join(dir, 'counter');
  const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1;
  writeFileSync(counter, String(n));
  return 'a' + String(n).padStart(7, '0');
};
const nameOf = () => (args.includes('--name') ? args[args.indexOf('--name') + 1] : 'unnamed');
if (args[0] === 'agents') {
  const terminal = { id: null, sessionId: 'typed-session', name: 'terminal', kind: 'interactive', state: null, status: 'busy', pid: 1 };
  process.stdout.write(JSON.stringify([terminal, ...agents]));
} else if (args[0] === '--bg') {
  const id = nextId();
  agents.push({ id, sessionId: id + '-0000-4000-8000-000000000000', name: nameOf(), kind: 'background', state: 'working', status: 'busy', pid: 4242 });
  save();
  process.stdout.write('backgrounded · ' + id + ' · ' + nameOf() + '\\n');
} else if (args[0] === 'stop') {
  if (process.env.STUB_STOP_FAIL === args[1]) {
    process.stderr.write('cannot stop ' + args[1]);
    process.exit(1);
  }
  const agent = agents.find(a => a.id === args[1]);
  if (agent) {
    Object.assign(agent, { state: 'stopped', status: 'idle', pid: null });
    save();
  }
  process.stdout.write('stopped ' + args[1] + '\\n');
} else if (args[0] === 'rm') {
  if (process.env.STUB_RM_FAIL === args[1]) {
    process.stderr.write("couldn't remove " + args[1] + ' — the background service may be restarting. Try again in a moment.');
    process.exit(1);
  }
  const at = agents.findIndex(a => a.id === args[1]);
  if (at >= 0) {
    agents.splice(at, 1);
    save();
  }
  process.stdout.write('removed ' + args[1] + '\\n');
} else {
  process.stdout.write(args.join(' ') + '\\n');
}
`;

/**
 * Stand-in for `dev-services.mjs`. It logs its arguments to devices.jsonl and
 * prints STUB_DEVICES (by default both devices stopped, with the time prefix
 * the real script prints), to stderr when STUB_DEVICES_EXIT is non-zero.
 */
const DEVICES_STUB = `import { appendFileSync } from 'fs';
import { join } from 'path';
const { STUB_DIR, STUB_DEVICES, STUB_DEVICES_EXIT } = process.env;
const args = process.argv.slice(2);
appendFileSync(join(STUB_DIR, 'devices.jsonl'), JSON.stringify(args) + '\\n');
const out = STUB_DEVICES ?? '12:00 emulator: stopped\\n12:00 metro: stopped';
const code = Number(STUB_DEVICES_EXIT ?? 0);
(code ? process.stderr : process.stdout).write(out + '\\n');
process.exit(code);
`;

/**
 * Stand-in for the pre-commit hook. It records the GIT_INDEX_FILE it was given
 * and the paths staged in that index to hook-saw.txt, then acts on STUB_HOOK:
 * `fail` exits 1, `rewrite` changes a.txt, `ghost` adds an index entry whose
 * blob doesn't exist.
 */
const HOOK_STUB = `import { execFileSync } from 'child_process';
import { writeFileSync } from 'fs';
import { join } from 'path';
const mode = process.env.STUB_HOOK ?? 'pass';
const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { encoding: 'utf8' });
writeFileSync(join(process.env.STUB_DIR, 'hook-saw.txt'), (process.env.GIT_INDEX_FILE ?? '') + '\\n' + staged);
if (mode === 'fail') {
  process.stderr.write('lint error in a.txt\\n');
  process.exit(1);
}
if (mode === 'rewrite') {
  writeFileSync('a.txt', 'reformatted\\n');
}
if (mode === 'ghost') {
  execFileSync('git', ['update-index', '--add', '--cacheinfo', '100644,' + '1'.repeat(40) + ',ghost.txt']);
}
`;

const sid = (shortId: string) => `${shortId}-0000-4000-8000-000000000000`;

const SECTIONS = '## Side issues\n\nNone\n\n## Outside git\n\nNone\n\n';
const LOOK_SECTIONS = `## In-task defects\n\nNone\n\n${SECTIONS}`;
const CLOSE_SECTIONS =
  '## Side issues found\n\nNone\n\n## Outside git\n\nNone\n\n';

type Session = {
  phase: string;
  attempt: number;
  id: string | null;
  sessionId: string | null;
  stoppedAt?: string;
};
type TaskState = {
  status: string;
  phase: string;
  attempt: number;
  stopReason: string | null;
  sessions: Session[];
};
type Agent = {
  id: string;
  sessionId: string;
  name: string;
  kind: string;
  state: string;
  status?: string;
  pid: number | null;
};

let repo: string;
let stubDir: string;
let stub: string;

/**
 * The environment without GIT_* variables. Under a git hook (Jest runs from
 * lint-staged at commit) they point at the outer repository, and an absolute
 * GIT_INDEX_FILE would send the scratch repo's `git add` into that index.
 */
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
);

const git = (...args: string[]) =>
  execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    stdio: 'pipe',
    env: ENV,
  });

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'task-next-repo-'));
  stubDir = mkdtempSync(join(tmpdir(), 'task-next-stub-'));
  stub = join(stubDir, 'claude.mjs');
  writeFileSync(stub, STUB);
  writeFileSync(join(stubDir, 'dev-services.mjs'), DEVICES_STUB);
  writeFileSync(join(stubDir, 'hook.mjs'), HOOK_STUB);
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, '.gitignore'), '/doc-temp\n');
  writeFileSync(join(repo, 'a.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  mkdirSync(join(repo, 'doc-temp'));
  writeFileSync(
    join(repo, 'doc-temp', 'pet-task-backlog.md'),
    '### FIX-1 — one\n\n### FIX-2 — two\n',
  );
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(stubDir, { recursive: true, force: true });
});

const run = (args: string[], env: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...ENV,
      TASK_CLAUDE_BIN: stub,
      TASK_DEV_SERVICES: join(stubDir, 'dev-services.mjs'),
      TASK_GIT_HOOK: join(stubDir, 'hook.mjs'),
      TASK_COMMIT_PATH: process.env.PATH ?? '',
      STUB_DIR: stubDir,
      CLAUDE_CODE_EXECPATH: '',
      CLAUDE_CODE_SESSION_ID: 'typed-session',
      ...env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
};

const taskFile = (id: string, name: string) =>
  join(repo, 'doc-temp', 'tasks', id, name);

const report = (id: string, name: string, text: string) => {
  mkdirSync(join(repo, 'doc-temp', 'tasks', id), { recursive: true });
  writeFileSync(taskFile(id, name), text);
};

const state = (id: string): TaskState =>
  JSON.parse(readFileSync(taskFile(id, 'state.json'), 'utf8'));

const patchState = (id: string, change: Partial<TaskState>) =>
  writeFileSync(
    taskFile(id, 'state.json'),
    JSON.stringify({ ...state(id), ...change }),
  );

const calls = (): string[][] =>
  existsSync(join(stubDir, 'calls.jsonl'))
    ? readFileSync(join(stubDir, 'calls.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    : [];

const launches = () => calls().filter(call => call[0] === '--bg');

const setAgents = (agents: Agent[]) =>
  writeFileSync(join(stubDir, 'agents.json'), JSON.stringify(agents));

const agents = (): Agent[] =>
  JSON.parse(readFileSync(join(stubDir, 'agents.json'), 'utf8'));

const toCheck = (id = 'FIX-1') => {
  expect(run([id, '--lock']).status).toBe(0);
  report(id, 'build.md', `built\n${SECTIONS}RESULT: OK\n`);
  expect(run([id, '--done', 'build']).status).toBe(0);
};

const failCheck = (id: string, n: number) => {
  report(id, `check-${n}.md`, `found more\n${SECTIONS}RESULT: FIXED\n`);
  return run([id, '--done', 'check']);
};

const toLook = (id = 'FIX-1') => {
  toCheck(id);
  expect(run([id, '--unchanged']).status).toBe(0);
  report(id, 'check-1.md', `clean\n${SECTIONS}RESULT: PASSED\n`);
  const result = run([id, '--done', 'check']);
  expect(result.status).toBe(0);
  return result;
};

const toClose = (id = 'FIX-1') => {
  toLook(id);
  report(id, 'look.md', `looked\n${LOOK_SECTIONS}RESULT: OK\n`);
  expect(run([id, '--done', 'look']).status).toBe(0);
};

const today = () => {
  const date = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const archived = (name: string) =>
  join(repo, 'doc-temp', 'tasks', '_archive', name);

describe('task-next phase transitions', () => {
  it('starts check #1 after a build OK', () => {
    toCheck();

    expect(launches().at(-1)).toEqual([
      '--bg',
      '--name',
      'FIX-1 · check #1',
      '--permission-mode',
      'auto',
      '/task-check FIX-1',
    ]);
    expect(state('FIX-1')).toMatchObject({ phase: 'check', attempt: 1 });
  });

  it('starts another check after a FIXED', () => {
    toCheck();

    const result = failCheck('FIX-1', 1);

    expect(result.stdout).toMatch(/check #1 FIXED → check #2 started/);
    expect(launches().at(-1)?.[2]).toBe('FIX-1 · check #2');
  });

  it('starts the look after the first PASSED', () => {
    const result = toLook();

    expect(result.stdout).toMatch(
      /check #1 PASSED → look started \(a0000002\)/,
    );
    expect(launches().at(-1)).toEqual([
      '--bg',
      '--name',
      'FIX-1 · look',
      '--permission-mode',
      'auto',
      '/task-look FIX-1',
    ]);
    expect(state('FIX-1')).toMatchObject({ phase: 'look', attempt: 1 });
  });

  it("starts close after the look's OK", () => {
    toClose();

    expect(launches().at(-1)?.slice(-1)).toEqual(['/task-close FIX-1']);
    expect(state('FIX-1').phase).toBe('close');
  });

  it('reopens a check after the look, numbered after the last check, then goes straight to close', () => {
    toLook();
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\n| defect | evidence |\n| --- | --- |\n| off by one | a.txt:1 |\n\n${SECTIONS}RESULT: REOPEN\n`,
    );

    const reopened = run(['FIX-1', '--done', 'look']);

    expect(reopened.stdout).toMatch(
      /look REOPEN → check #2 started \(a0000003\)/,
    );
    expect(launches().at(-1)?.[2]).toBe('FIX-1 · check #2');

    expect(run(['FIX-1', '--unchanged']).status).toBe(0);
    report('FIX-1', 'check-2.md', `clean\n${SECTIONS}RESULT: PASSED\n`);
    const passed = run(['FIX-1', '--done', 'check']);

    expect(passed.stdout).toMatch(/check #2 PASSED → close started/);
    expect(launches().at(-1)?.slice(-1)).toEqual(['/task-close FIX-1']);
  });

  it('treats a look that lists in-task defects as REOPEN even when it ends OK', () => {
    toLook();
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\n| defect | evidence |\n| --- | --- |\n| off by one | a.txt:1 |\n\n${SECTIONS}RESULT: OK\n`,
    );

    const result = run(['FIX-1', '--done', 'look']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /look OK, but look\.md lists 1 in-task defect → check #2 started \(a0000003\)/,
    );
    expect(state('FIX-1').sessions.find(s => s.phase === 'look')).toMatchObject(
      { result: 'REOPEN' },
    );
  });

  it('stops when the look reopens after the fifth check', () => {
    toCheck();
    for (let n = 1; n < 5; n++) {
      expect(failCheck('FIX-1', n).status).toBe(0);
    }
    expect(run(['FIX-1', '--unchanged']).status).toBe(0);
    report('FIX-1', 'check-5.md', `clean\n${SECTIONS}RESULT: PASSED\n`);
    expect(run(['FIX-1', '--done', 'check']).status).toBe(0);
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\n| defect | evidence |\n| --- | --- |\n| off by one | a.txt:1 |\n\n${SECTIONS}RESULT: REOPEN\n`,
    );

    const result = run(['FIX-1', '--done', 'look']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /the look reopened after 5 checks\. Continue: node scripts\/task-next\.mjs FIX-1 --from check, so a Check fixes the look's in-task defects/,
    );
    expect(state('FIX-1').status).toBe('stopped');

    expect(run(['FIX-1', '--from', 'check']).status).toBe(0);
    expect(launches().at(-1)?.[2]).toBe('FIX-1 · check #6');
    expect(existsSync(taskFile('FIX-1', 'look.md'))).toBe(true);
  });

  it("keeps a stopped look's report when the look runs again, and reopens a check for its in-task defects", () => {
    toLook();
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\n| defect | evidence |\n| --- | --- |\n| off by one | a.txt:1 |\n\n${SECTIONS}the emulator did not boot\nRESULT: BLOCKED\n`,
    );
    expect(run(['FIX-1', '--done', 'look']).status).toBe(1);

    const rerun = run(['FIX-1', '--from', 'look']);

    expect(rerun.stdout).toMatch(
      /FIX-1 · kept the previous look's report as look-1\.md/,
    );
    expect(readFileSync(taskFile('FIX-1', 'look-1.md'), 'utf8')).toMatch(
      /off by one/,
    );
    expect(existsSync(taskFile('FIX-1', 'look.md'))).toBe(false);

    report('FIX-1', 'look.md', `looked\n${LOOK_SECTIONS}RESULT: OK\n`);
    const result = run(['FIX-1', '--done', 'look']);

    expect(result.stdout).toMatch(
      /look OK, but look-1\.md lists 1 in-task defect → check #2 started/,
    );
  });

  it('stops a look that changed files, naming both ways to continue', () => {
    toLook();
    writeFileSync(join(repo, 'a.txt'), 'edited by the look\n');
    report('FIX-1', 'look.md', `looked\n${LOOK_SECTIONS}RESULT: OK\n`);

    const result = run(['FIX-1', '--done', 'look']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /the look changed files; it must only report\. Continue: revert its edits and run node scripts\/task-next\.mjs FIX-1 --from look, or keep them and run node scripts\/task-next\.mjs FIX-1 --from check so a Check verifies them/,
    );

    expect(run(['FIX-1', '--from', 'check']).status).toBe(0);
    expect(launches().at(-1)?.[2]).toBe('FIX-1 · check #2');
  });

  it('stops a look that changed files even when it reports BLOCKED', () => {
    toLook();
    writeFileSync(join(repo, 'a.txt'), 'edited by the look\n');
    report(
      'FIX-1',
      'look.md',
      `looked\n${LOOK_SECTIONS}the emulator did not boot\nRESULT: BLOCKED\n`,
    );

    const result = run(['FIX-1', '--done', 'look']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /the look changed files; it must only report \(it also reported BLOCKED: the emulator did not boot\)\. Continue: revert its edits and run node scripts\/task-next\.mjs FIX-1 --from look/,
    );
  });

  it('refuses --from look while the tree differs from where the look started', () => {
    toLook();
    writeFileSync(join(repo, 'a.txt'), 'edited by the look\n');
    const before = launches().length;

    const refused = run(['FIX-1', '--from', 'look']);

    expect(refused.status).toBe(1);
    expect(refused.stdout).toMatch(
      /FIX-1 · the tree changed since the look started; revert its edits and run node scripts\/task-next\.mjs FIX-1 --from look, or keep them and run node scripts\/task-next\.mjs FIX-1 --from check so a Check verifies them/,
    );
    expect(launches()).toHaveLength(before);

    writeFileSync(join(repo, 'a.txt'), 'v1\n');
    expect(run(['FIX-1', '--from', 'look']).status).toBe(0);
    expect(launches().at(-1)?.[2]).toBe('FIX-1 · look');
  });

  it('reopens a check for an in-task defect written as a list item', () => {
    toLook();
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\n* off by one (a.txt:1)\n\n${SECTIONS}RESULT: OK\n`,
    );

    expect(run(['FIX-1', '--done', 'look']).stdout).toMatch(
      /look OK, but look\.md lists 1 in-task defect → check #2 started/,
    );
  });

  it('starts close when the in-task defects open with None and then list what was checked', () => {
    toLook();
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\nNone. What I checked:\n1. the import path\n\n${SECTIONS}RESULT: OK\n`,
    );

    expect(run(['FIX-1', '--done', 'look']).stdout).toMatch(
      /look OK → close started/,
    );
  });

  it('starts close when the in-task defects table holds only a None row', () => {
    toLook();
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\n| defect | evidence |\n| --- | --- |\n| None | — |\n\n${SECTIONS}RESULT: OK\n`,
    );

    expect(run(['FIX-1', '--done', 'look']).stdout).toMatch(
      /look OK → close started/,
    );
  });

  it('counts PASSED as FIXED when --unchanged was not clean', () => {
    toCheck();
    writeFileSync(join(repo, 'a.txt'), 'changed in the check\n');

    expect(run(['FIX-1', '--unchanged']).status).toBe(1);
    report('FIX-1', 'check-1.md', `clean\n${SECTIONS}RESULT: PASSED\n`);
    run(['FIX-1', '--done', 'check']);

    expect(launches().at(-1)?.[2]).toBe('FIX-1 · check #2');
  });

  it('counts PASSED as FIXED when --unchanged never ran', () => {
    toCheck();
    report('FIX-1', 'check-1.md', `clean\n${SECTIONS}RESULT: PASSED\n`);

    run(['FIX-1', '--done', 'check']);

    expect(launches().at(-1)?.[2]).toBe('FIX-1 · check #2');
  });

  it('reports changes under --unchanged after a second edit to a modified file', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    writeFileSync(join(repo, 'a.txt'), 'v2\n');
    report('FIX-1', 'build.md', `built\n${SECTIONS}RESULT: OK\n`);
    run(['FIX-1', '--done', 'build']);

    expect(run(['FIX-1', '--unchanged']).status).toBe(0);
    writeFileSync(join(repo, 'a.txt'), 'v3\n');
    expect(run(['FIX-1', '--unchanged']).status).toBe(1);
  });

  it('stops after five checks without a PASSED', () => {
    toCheck();
    for (let n = 1; n < 5; n++) {
      expect(failCheck('FIX-1', n).status).toBe(0);
    }

    const result = failCheck('FIX-1', 5);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /5 checks without a PASSED\. Continue: node scripts\/task-next\.mjs FIX-1 --from check/,
    );
    expect(state('FIX-1').status).toBe('stopped');
  });

  it('reaches awaiting commit and writes commit-message.txt', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      CLOSE_SECTIONS +
        'Swept.\n\n```\nA subject line\n\nA body.\n```\nRESULT: OK\n',
    );

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.stdout).toMatch(/FIX-1: awaiting commit/);
    expect(readFileSync(taskFile('FIX-1', 'commit-message.txt'), 'utf8')).toBe(
      'A subject line\n\nA body.\n',
    );
    expect(state('FIX-1').status).toBe('awaiting commit');
  });

  it('the awaiting-commit line names the decisions in close.md', () => {
    toClose('FIX-1');
    report(
      'FIX-1',
      'close.md',
      [
        CLOSE_SECTIONS,
        '## Decisions taken for you',
        '',
        '| phase | question | choice | why |',
        '| --- | --- | --- | --- |',
        '| build | Which seam? | env var | as TASK_CLAUDE_BIN |',
        '| check #1 | Rename it? | keep | in scope |',
        '',
        '## Commit message',
        '',
        '```',
        'A subject',
        '',
        'A body.',
        '```',
        'RESULT: OK',
        '',
      ].join('\n'),
    );

    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /FIX-1: awaiting commit\. Review the 2 decisions taken for you in close\.md\./,
    );

    toClose('FIX-2');
    report(
      'FIX-2',
      'close.md',
      CLOSE_SECTIONS +
        '## Decisions taken for you\n\nNone\n\n```\nA subject\n```\nRESULT: OK\n',
    );
    expect(run(['FIX-2', '--done', 'close']).stdout).toMatch(
      /FIX-2: awaiting commit\. Review the decisions in close\.md\./,
    );
  });

  it('treats a missing or wrong RESULT word as blocked', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);

    const missing = run(['FIX-1', '--done', 'build']);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toMatch(/build blocked: no build\.md/);

    patchState('FIX-1', { status: 'running' });
    report('FIX-1', 'build.md', 'built\nRESULT: PASSED\n');
    const wrong = run(['FIX-1', '--done', 'build']);
    expect(wrong.status).toBe(1);
    expect(wrong.stdout).toMatch(/PASSED is not a build result/);
    expect(launches()).toHaveLength(0);
  });

  it('refuses --done for a phase that is not current', () => {
    toCheck();

    const result = run(['FIX-1', '--done', 'build']);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/FIX-1 is at check \(running\), not build/);
  });
});

describe('task-next edit lock', () => {
  it('refuses --lock while another task is in progress, naming it', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);

    const result = run(['FIX-2', '--lock']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /^\d\d:\d\d FIX-1 is in progress \(build, running\); finish or clean it before FIX-2$/m,
    );
    expect(
      JSON.parse(
        readFileSync(join(repo, 'doc-temp', 'tasks', '.editing'), 'utf8'),
      ).task,
    ).toBe('FIX-1');
    expect(existsSync(taskFile('FIX-2', 'state.json'))).toBe(false);
  });

  it("frees a committed holder's lock and takes it", () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    patchState('FIX-1', { status: 'awaiting commit' });

    const result = run(['FIX-2', '--lock']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1 · edit lock freed \(FIX-1 is awaiting commit and the tree is clean\)/,
    );
    expect(result.stdout).toMatch(/FIX-2 · edit lock taken/);
    expect(
      JSON.parse(
        readFileSync(join(repo, 'doc-temp', 'tasks', '.editing'), 'utf8'),
      ).task,
    ).toBe('FIX-2');
  });

  it('refuses --lock on a tree with changes no task holds', () => {
    writeFileSync(join(repo, 'a.txt'), 'stray\n');

    const result = run(['FIX-1', '--lock']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/changes no task holds: a\.txt/);
    expect(existsSync(join(repo, 'doc-temp', 'tasks', '.editing'))).toBe(false);
  });

  it('refuses --clean with uncommitted changes', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    writeFileSync(join(repo, 'a.txt'), 'not committed\n');

    const result = run(['FIX-1', '--clean']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/the tree still has changes/);
  });
});

describe('task-next command line', () => {
  it('passes the prompt as one argument with no shell', () => {
    toCheck();

    const launch = launches().at(-1) as string[];
    expect(launch).toHaveLength(6);
    expect(launch[2]).toBe('FIX-1 · check #1');
    expect(launch[5]).toBe('/task-check FIX-1');
  });

  it('runs a .mjs stand-in through node', () => {
    run(['FIX-1', '--start']);

    expect(launches()).toHaveLength(1);
  });

  it('runs claude.exe from CLAUDE_CODE_EXECPATH', () => {
    const result = run(['FIX-1', '--start'], {
      TASK_CLAUDE_BIN: '',
      CLAUDE_CODE_EXECPATH: process.execPath,
    });

    expect(result.stderr).toMatch(/bad option: --bg/);
    expect(launches()).toHaveLength(0);
  });

  const onWindows = process.platform === 'win32' ? it : it.skip;

  onWindows('finds claude.exe beside the claude.cmd shim on PATH', () => {
    const shimDir = join(stubDir, 'shim');
    const exeDir = join(
      shimDir,
      'node_modules',
      '@anthropic-ai',
      'claude-code',
      'bin',
    );
    mkdirSync(exeDir, { recursive: true });
    writeFileSync(join(shimDir, 'claude.cmd'), '@echo off\r\n');
    copyFileSync(process.execPath, join(exeDir, 'claude.exe'));

    const result = run(['FIX-1', '--start'], {
      TASK_CLAUDE_BIN: '',
      PATH: `${shimDir};${process.env.PATH}`,
    });

    expect(result.stderr).toMatch(/bad option: --bg/);
  });

  onWindows('stops with exit 2 when no claude.exe is found', () => {
    const result = run(['FIX-1', '--start'], {
      TASK_CLAUDE_BIN: '',
      PATH: stubDir,
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/no claude\.exe found/);
  });

  it('prints a readable error when claude.exe cannot start', () => {
    const result = run(['FIX-1', '--start'], {
      TASK_CLAUDE_BIN: join(stubDir, 'missing', 'claude.exe'),
    });

    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe(
      "Claude Code couldn't start (ENOENT): it may be updating; run the same command again in a minute",
    );
    expect(existsSync(taskFile('FIX-1', 'state.json'))).toBe(false);
  });

  it('rejects --context and --from build with the usage message', () => {
    toCheck();

    for (const args of [['--context'], ['--from', 'build']]) {
      const result = run(['FIX-1', ...args]);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/^usage: node scripts\/task-next\.mjs/);
    }
    expect(launches()).toHaveLength(1);
  });

  it('starts a cleaned task again', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);
    expect(run(['FIX-1', '--start']).status).toBe(2);
    expect(run(['FIX-1', '--clean']).status).toBe(0);

    expect(run(['FIX-1', '--start']).status).toBe(0);
    expect(state('FIX-1')).toMatchObject({ phase: 'build', status: 'running' });
    expect(launches()).toHaveLength(2);
    expect(
      JSON.parse(
        readFileSync(join(archived(`FIX-1-${today()}`), 'state.json'), 'utf8'),
      ).status,
    ).toBe('cleaned');
  });

  it("exits 2 with one line when a state file or git can't be read", () => {
    report('FIX-1', 'state.json', '{');
    const task = run(['FIX-1', '--from', 'check']);
    expect(task.status).toBe(2);
    expect(task.stderr.trim()).toMatch(/^[^\n]*state\.json is unreadable: .+$/);

    writeFileSync(join(repo, 'doc-temp', 'tasks', '.editing'), '');
    const status = run(['--status']);
    expect(status.status).toBe(2);
    expect(status.stderr.trim()).toMatch(/^[^\n]*\.editing is unreadable: .+$/);

    const device = run(['--needs-device'], { GIT_DIR: join(repo, 'missing') });
    expect(device.status).toBe(2);
    expect(device.stderr.trim()).toMatch(
      /^git status failed: fatal: not a git repository[^\n]*$/,
    );
  });

  it('rejects an id that is not FIX-<n> or has no backlog heading', () => {
    expect(run(['G10', '--start']).status).toBe(2);

    const unknown = run(['FIX-9', '--start']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toMatch(/FIX-9 has no "### FIX-9 " heading/);
  });
});

describe('task-next device check', () => {
  const write = (path: string, text: string) => {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  };

  it('reports device: no for a change outside the bundle', () => {
    write('README.md', 'docs\n');
    write('scripts/tool.mjs', 'export {};\n');
    write('src/__tests__/tool.test.ts', 'test.todo("x");\n');

    expect(run(['FIX-1', '--needs-device']).stdout).toBe('device: no\n');
  });

  it('reports device: yes with the first bundled path', () => {
    write('metro.config.js', 'module.exports = {};\n');
    git('add', 'metro.config.js');
    git('commit', '-q', '-m', 'metro');
    write('README.md', 'docs\n');
    write('metro.config.js', 'module.exports = { resetCache: true };\n');
    write('src/App.tsx', 'export {};\n');

    expect(run(['FIX-1', '--needs-device']).stdout).toBe(
      'device: yes (metro.config.js)\n',
    );
  });

  it('counts an untracked file under src as needing a device', () => {
    write('src/screens/New.tsx', 'export {};\n');

    expect(run(['FIX-1', '--needs-device']).stdout).toBe(
      'device: yes (src/screens/New.tsx)\n',
    );
  });

  it('counts the old path of a staged rename', () => {
    write('src/old.ts', 'export {};\n');
    git('add', 'src/old.ts');
    git('commit', '-q', '-m', 'old');
    git('mv', 'src/old.ts', 'old.ts');

    expect(run(['FIX-1', '--needs-device']).stdout).toBe(
      'device: yes (src/old.ts)\n',
    );
  });
});

describe('task-next sessions, as the spikes found them', () => {
  const allDone = () =>
    setAgents(
      agents().map(agent => ({ ...agent, state: 'blocked', status: 'idle' })),
    );
  const setAgent = (id: string, change: Partial<Agent>) =>
    setAgents(
      agents().map(agent =>
        agent.id === id ? { ...agent, ...change } : agent,
      ),
    );
  it('never runs claude stop without an id', () => {
    toCheck();
    allDone();

    failCheck('FIX-1', 1);

    const stops = calls().filter(call => call[0] === 'stop');
    expect(stops).toEqual([['stop', 'a0000001']]);
  });

  it("stops the task's finished sessions when the next phase starts", () => {
    toCheck();
    allDone();

    const result = failCheck('FIX-1', 1);

    expect(result.stdout).toMatch(
      /check #1 FIXED → check #2 started \(a0000002\); stopped check #1/,
    );
    expect(calls()).toContainEqual(['stop', 'a0000001']);
    expect(
      state('FIX-1').sessions.find(s => s.id === 'a0000001')?.stoppedAt,
    ).toBeTruthy();
  });

  it('never stops a busy session at a hand-off', () => {
    toCheck();
    failCheck('FIX-1', 1);

    failCheck('FIX-1', 2);

    expect(calls().filter(call => call[0] === 'stop')).toEqual([]);
  });

  it('stops a handed-off check listed as blocked', () => {
    toCheck();
    setAgent('a0000001', { state: 'blocked', status: 'idle' });

    const result = failCheck('FIX-1', 1);

    expect(calls()).toContainEqual(['stop', 'a0000001']);
    expect(result.stdout).toMatch(/; stopped check #1/);
  });

  it('never stops the calling session', () => {
    toCheck();
    setAgent('a0000001', { state: 'blocked', status: 'idle' });
    report('FIX-1', 'check-1.md', `found more\n${SECTIONS}RESULT: FIXED\n`);

    run(['FIX-1', '--done', 'check'], {
      CLAUDE_CODE_SESSION_ID: sid('a0000001'),
    });

    expect(calls()).not.toContainEqual(['stop', 'a0000001']);
  });

  it('never stops a session without a recorded result', () => {
    toCheck();
    setAgent('a0000001', { state: 'blocked', status: 'idle' });

    run(['FIX-1', '--from', 'check']);

    expect(calls()).not.toContainEqual(['stop', 'a0000001']);
  });

  it('stops the last check when close reaches awaiting commit', () => {
    toClose();
    allDone();
    report(
      'FIX-1',
      'close.md',
      CLOSE_SECTIONS + 'Swept.\n\n```\nA subject\n\nA body.\n```\nRESULT: OK\n',
    );

    const result = run(['FIX-1', '--done', 'close']);

    expect(calls()).toContainEqual(['stop', 'a0000001']);
    expect(calls()).toContainEqual(['stop', 'a0000002']);
    expect(calls()).not.toContainEqual(['stop', 'a0000003']);
    expect(result.stdout).toMatch(/--clean; stopped check #1, look/);
  });

  it("adds the blank line after a commit message's subject", () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      CLOSE_SECTIONS +
        'Swept.\n\n```\nA subject\nA body line.\n```\nRESULT: OK\n',
    );

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.stdout).toMatch(
      /FIX-1 · commit message: added the blank line after the subject/,
    );
    expect(readFileSync(taskFile('FIX-1', 'commit-message.txt'), 'utf8')).toBe(
      'A subject\n\nA body line.\n',
    );
  });

  it('leaves a well-formed commit message unchanged', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      CLOSE_SECTIONS +
        'Swept.\n\n```\nA subject\n\nA body line.\n```\nRESULT: OK\n',
    );

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.stdout).not.toMatch(/added the blank line/);
    expect(readFileSync(taskFile('FIX-1', 'commit-message.txt'), 'utf8')).toBe(
      'A subject\n\nA body line.\n',
    );
  });

  it('keeps the close session running', () => {
    toClose();
    allDone();

    run(['FIX-1', '--from', 'check']);

    expect(calls()).toContainEqual(['stop', 'a0000001']);
    expect(calls()).not.toContainEqual(['stop', 'a0000003']);
  });

  it('reports a failed stop and still hands off', () => {
    toCheck();
    allDone();
    report('FIX-1', 'check-1.md', `found more\n${SECTIONS}RESULT: FIXED\n`);

    const result = run(['FIX-1', '--done', 'check'], {
      STUB_STOP_FAIL: 'a0000001',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /could not stop check #1 \(a0000001\): cannot stop a0000001/,
    );
    expect(result.stdout).toMatch(/check #2 started \(a0000002\)$/m);
  });

  it('shows a blocked session without a pid as not running', () => {
    toCheck();
    setAgents(
      agents().map(agent => ({ ...agent, state: 'blocked', pid: null })),
    );
    expect(run(['--status']).stdout).toMatch(
      /not running; claude attach a0000001 reopens it/,
    );

    setAgents(
      agents().map(agent => ({ ...agent, state: 'blocked', pid: 4242 })),
    );
    expect(run(['--status']).stdout).toMatch(
      /waiting on you: claude attach a0000001/,
    );
  });

  it('stops the task when close reports a late finding', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      'The sweep found an unhandled error path.\nRESULT: BLOCKED\n',
    );

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /close blocked: The sweep found an unhandled error path\. Continue: node scripts\/task-next\.mjs FIX-1 --from close/,
    );
    expect(existsSync(taskFile('FIX-1', 'commit-message.txt'))).toBe(false);
  });
});

describe('task-next one task at a time', () => {
  it('refuses --start while another task holds the lock, launching nothing', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);

    const result = run(['FIX-2', '--start']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /^\d\d:\d\d FIX-1 is in progress \(build, running\); finish or clean it before FIX-2$/m,
    );
    expect(launches()).toHaveLength(0);
    expect(existsSync(taskFile('FIX-2', 'state.json'))).toBe(false);
  });

  it("refuses --start while another task's Build is still planning", () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-2', '--start']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /FIX-1 is in progress \(build, running\); finish or clean it before FIX-2/,
    );
    expect(launches()).toHaveLength(1);
    expect(existsSync(taskFile('FIX-2', 'state.json'))).toBe(false);
  });

  it('refuses --start while another task is stopped', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);
    patchState('FIX-1', { status: 'stopped' });

    const result = run(['FIX-2', '--start']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /FIX-1 is in progress \(build, stopped\); finish or clean it before FIX-2/,
    );
    expect(launches()).toHaveLength(1);
  });

  it('starts a task when the other one is cleaned or awaiting commit on a clean tree', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);
    expect(run(['FIX-1', '--clean']).status).toBe(0);

    expect(run(['FIX-2', '--start']).status).toBe(0);
    patchState('FIX-2', { status: 'awaiting commit' });

    expect(run(['FIX-1', '--start']).status).toBe(0);
    expect(launches()).toHaveLength(3);
  });
});

describe('task-next devices at the end of a task', () => {
  const devicesCalls = (): string[][] =>
    existsSync(join(stubDir, 'devices.jsonl'))
      ? readFileSync(join(stubDir, 'devices.jsonl'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line))
      : [];
  const closeReport = () =>
    report(
      'FIX-1',
      'close.md',
      CLOSE_SECTIONS + 'Swept.\n\n```\nA subject\n\nA body.\n```\nRESULT: OK\n',
    );

  it('stops the devices when the task reaches awaiting commit', () => {
    toClose();
    closeReport();

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1: awaiting commit\. Review the decisions in close\.md\. No side issues found\. Devices: emulator stopped, metro stopped\. Attach: /,
    );
    expect(devicesCalls()).toEqual([['stop']]);
  });

  it("keeps awaiting commit when the devices can't be stopped", () => {
    toClose();
    closeReport();

    const result = run(['FIX-1', '--done', 'close'], {
      STUB_DEVICES: '12:00 emulator: still running after the kill',
      STUB_DEVICES_EXIT: '1',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /Devices: couldn't stop \(emulator: still running after the kill\)\. Attach: /,
    );
    expect(state('FIX-1').status).toBe('awaiting commit');
  });

  it('stops the devices at --clean', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--clean']);

    expect(result.stdout).toMatch(/FIX-1 · cleaned/);
    expect(result.stdout).toMatch(
      /FIX-1 · devices: emulator stopped, metro stopped$/m,
    );
    expect(devicesCalls()).toEqual([['stop']]);
  });

  it('says none running when nothing was up', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--clean'], {
      STUB_DEVICES: '12:00 emulator: not running\n12:00 metro: not running',
    });

    expect(result.stdout).toMatch(/FIX-1 · devices: none running$/m);
  });

  it('leaves the devices running when a phase stops BLOCKED', () => {
    toClose();
    report('FIX-1', 'close.md', 'A late finding.\nRESULT: BLOCKED\n');

    expect(run(['FIX-1', '--done', 'close']).status).toBe(1);
    expect(devicesCalls()).toEqual([]);
  });
});

describe('task-next device record', () => {
  const write = (path: string, text: string) => {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const device = (task: TaskState) =>
    (task as TaskState & { device?: { hash: string; by: string } }).device;

  it('records a passing device run', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    write('src/App.tsx', 'export {};\n');

    const result = run(['FIX-1', '--device-passed']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/FIX-1 · device run recorded \(build\)/);
    expect(device(state('FIX-1'))).toMatchObject({
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      by: 'build',
    });
  });

  it('refuses --device-passed for a task with no state', () => {
    const result = run(['FIX-1', '--device-passed']);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/FIX-1 has no state/);
  });

  it('reuses an unchanged device run', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    write('src/App.tsx', 'export {};\n');
    expect(run(['FIX-1', '--device-passed']).status).toBe(0);
    write('README.md', 'docs\n');

    expect(run(['FIX-1', '--needs-device']).stdout).toBe(
      "device: no (unchanged since build's device run)\n",
    );
    expect(run(['--needs-device']).stdout).toBe('device: yes (src/App.tsx)\n');
  });

  it('needs the device again after a device file changes', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    write('src/App.tsx', 'export {};\n');
    expect(run(['FIX-1', '--device-passed']).status).toBe(0);
    write('src/App.tsx', 'export const changed = 1;\n');

    expect(run(['FIX-1', '--needs-device']).stdout).toBe(
      'device: yes (src/App.tsx)\n',
    );
  });

  it('needs the device again after a file moves out of src', () => {
    write('src/old.ts', 'export {};\n');
    git('add', 'src/old.ts');
    git('commit', '-q', '-m', 'old');
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    write('src/App.tsx', 'export {};\n');
    expect(run(['FIX-1', '--device-passed']).status).toBe(0);
    git('mv', 'src/old.ts', 'old.ts');

    expect(run(['FIX-1', '--needs-device']).stdout).toMatch(/^device: yes \(/);
  });
});

describe('task-next commit check', () => {
  const realIndex = () => git('ls-files', '--stage');
  const hookSaw = () =>
    readFileSync(join(stubDir, 'hook-saw.txt'), 'utf8').split('\n');

  it('passes the commit check through the temporary index, leaving the real one alone', () => {
    writeFileSync(join(repo, 'a.txt'), 'v2\n');
    writeFileSync(join(repo, 'new.txt'), 'new\n');
    const index = realIndex();
    const status = git('status', '--porcelain');

    const result = run(['FIX-1', '--commit-check']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /commit check: passed \(.+ v\d+\.\d+\.\d+, \d+ s\)/,
    );
    const [indexFile, ...staged] = hookSaw();
    expect(indexFile).toMatch(/task-commit-check\.index$/);
    expect(staged.filter(Boolean)).toEqual(['a.txt', 'new.txt']);
    expect(existsSync(indexFile)).toBe(false);
    expect(realIndex()).toBe(index);
    expect(git('status', '--porcelain')).toBe(status);
  });

  it("fails the commit check with the hook's output", () => {
    writeFileSync(join(repo, 'a.txt'), 'v2\n');

    const result = run(['FIX-1', '--commit-check'], { STUB_HOOK: 'fail' });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/commit check: the hook failed \(exit 1\)/);
    expect(result.stdout).toMatch(/lint error in a\.txt/);
  });

  it('fails the commit check when the hook rewrites a file', () => {
    writeFileSync(join(repo, 'a.txt'), 'v2\n');

    const result = run(['FIX-1', '--commit-check'], { STUB_HOOK: 'rewrite' });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/commit check: the hook rewrote a\.txt/);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('reformatted\n');
  });

  it("fails the commit check when the index can't be written after the hook", () => {
    writeFileSync(join(repo, 'a.txt'), 'v2\n');
    const index = realIndex();

    const result = run(['FIX-1', '--commit-check'], { STUB_HOOK: 'ghost' });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /commit check: git write-tree failed after the hook/,
    );
    expect(realIndex()).toBe(index);
  });

  it("removes the temporary index when the hook can't run", () => {
    writeFileSync(join(repo, 'a.txt'), 'v2\n');

    const result = run(['FIX-1', '--commit-check'], {
      TASK_GIT_HOOK: join(stubDir, 'missing', 'hook.exe'),
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(
      /commit check couldn't run the hook \(ENOENT\)/,
    );
    expect(existsSync(join(repo, '.git', 'task-commit-check.index'))).toBe(
      false,
    );
  });

  it("exits 2 with one line when the index can't be copied", () => {
    writeFileSync(join(repo, 'a.txt'), 'v2\n');
    rmSync(join(repo, '.git', 'index'));

    const result = run(['--commit-check']);

    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe(
      "commit check couldn't copy the index (ENOENT)",
    );
    expect(existsSync(join(repo, '.git', 'task-commit-check.index'))).toBe(
      false,
    );
  });

  it('runs --commit-check without a task id', () => {
    writeFileSync(join(repo, 'a.txt'), 'v2\n');

    expect(run(['--commit-check']).status).toBe(0);
  });
});

describe('task-next decision count', () => {
  const closeWith = (rows: string[]) =>
    report(
      'FIX-1',
      'close.md',
      [
        CLOSE_SECTIONS,
        '## Decisions taken for you',
        '',
        ...rows,
        '',
        '```',
        'A subject',
        '```',
        'RESULT: OK',
        '',
      ].join('\n'),
    );

  it('counts only routine decisions', () => {
    toClose();
    closeWith([
      '| phase | question | kind | choice | why |',
      '| --- | --- | --- | --- | --- |',
      '| build | Which seam? | routine | env var | as TASK_CLAUDE_BIN |',
      '| build | Add a changelog entry? | changelog entries | yours: no | tooling only |',
      '| check #1 | Rename it? | `routine` | keep | in scope |',
    ]);

    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /Review the 2 decisions taken for you in close\.md\./,
    );
  });

  it('counts every row in a table without a kind column', () => {
    toClose();
    closeWith([
      '| phase | question | choice | why |',
      '| --- | --- | --- | --- |',
      '| build | Which seam? | env var | as TASK_CLAUDE_BIN |',
      '| build | Which name? | short | readable |',
      '| check #1 | Rename it? | keep | in scope |',
    ]);

    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /Review the 3 decisions taken for you in close\.md\./,
    );
  });

  it('reads the kind and a plan change regardless of case and emphasis', () => {
    toClose();
    closeWith([
      '| phase | question | kind | choice | why |',
      '| --- | --- | --- | --- | --- |',
      '| check #1 | **Plan change:** split the parser? | Routine | split | in scope |',
      '| build | Which seam? | *routine* | env var | as before |',
    ]);

    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /Review the 2 decisions taken for you \(1 plan change\) in close\.md\./,
    );
  });
});

const sideIssuesFound = (rows: string[]) =>
  [
    '## Side issues found',
    '',
    '| phase | side issue | evidence | backlog |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    '## Outside git',
    '',
    'None',
    '',
  ].join('\n');

const closeAwaiting = (rows: string[]) => {
  toClose();
  report(
    'FIX-1',
    'close.md',
    `${sideIssuesFound(rows)}\n## Commit message\n\n\`\`\`\nA subject\n\`\`\`\nRESULT: OK\n`,
  );
  return run(['FIX-1', '--done', 'close']);
};

describe('task-next report sections', () => {
  it('counts a report without ## Side issues as blocked, naming the heading', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    report(
      'FIX-1',
      'build.md',
      'built\n## Outside git\n\nNone\n\nRESULT: OK\n',
    );

    const result = run(['FIX-1', '--done', 'build']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /build blocked: no "## Side issues" section in build\.md/,
    );
    expect(launches()).toHaveLength(0);
  });

  it('counts close.md without ## Side issues found as blocked', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      `${SECTIONS}\`\`\`\nA subject\n\`\`\`\nRESULT: OK\n`,
    );

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /close blocked: no "## Side issues found" section in close\.md/,
    );
  });

  it('counts look.md without ## In-task defects as blocked', () => {
    toLook();
    report('FIX-1', 'look.md', `looked\n${SECTIONS}RESULT: OK\n`);

    const result = run(['FIX-1', '--done', 'look']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /look blocked: no "## In-task defects" section in look\.md/,
    );
  });

  it("keeps a BLOCKED report's own reason when sections are missing", () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    report('FIX-1', 'build.md', 'the emulator did not boot\nRESULT: BLOCKED\n');

    const result = run(['FIX-1', '--done', 'build']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/build blocked: the emulator did not boot/);
  });
});

describe('task-next side issues reach close.md', () => {
  const sideIssues = (rows: string[]) =>
    [
      '## Side issues',
      '',
      '| side issue | evidence |',
      '| --- | --- |',
      ...rows,
      '',
      '## Outside git',
      '',
      'None',
      '',
    ].join('\n');
  const closeWithRows = (rows: string[]) =>
    report(
      'FIX-1',
      'close.md',
      `${sideIssuesFound(rows)}\n## Commit message\n\n\`\`\`\nA subject\n\`\`\`\nRESULT: OK\n`,
    );

  it("blocks a close.md that leaves out a report's side issues", () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n${sideIssues(['| x is stale | x.ts:1 |'])}RESULT: OK\n`,
    );
    closeWithRows([]);

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /close blocked: close\.md's side issues leave out build \(1 in build\.md\); copy them under ## Side issues found/,
    );
  });

  it('accepts a merged row naming every phase that found it', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n${sideIssues(['| x is stale | x.ts:1 |'])}RESULT: OK\n`,
    );
    report(
      'FIX-1',
      'check-1.md',
      `clean\n${sideIssues(['| x is stale again | x.ts:1 |'])}RESULT: PASSED\n`,
    );
    closeWithRows(['| build, check #1 | x is stale | x.ts:1 | new |']);

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
  });

  it('logs the side issues close.md left out as unreviewed when the run is discarded', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n${sideIssues(['| x is stale | x.ts:1 |'])}RESULT: OK\n`,
    );
    closeWithRows([]);
    expect(run(['FIX-1', '--done', 'close']).status).toBe(1);

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: x is stale/,
    );
  });

  it('requires the side issues of a look report --from look kept, and logs them as unreviewed on discard', () => {
    toLook();
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\nNone\n\n${sideIssues(['| y leaks | y.ts:9 |'])}the emulator did not boot\nRESULT: BLOCKED\n`,
    );
    expect(run(['FIX-1', '--done', 'look']).status).toBe(1);
    expect(run(['FIX-1', '--from', 'look']).status).toBe(0);
    report('FIX-1', 'look.md', `looked\n${LOOK_SECTIONS}RESULT: OK\n`);
    expect(run(['FIX-1', '--done', 'look']).status).toBe(0);
    closeWithRows([]);

    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /close\.md's side issues leave out look #1 \(1 in look-1\.md\)/,
    );
    expect(run(['FIX-1', '--discard']).stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: y leaks/,
    );
  });

  it('does not require a side issue a later phase fixed inside the Deliverable', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n${sideIssues(['| x is stale | x.ts:1 |'])}RESULT: OK\n`,
    );
    report(
      'FIX-1',
      'check-1.md',
      `clean\n${sideIssues(['| x is stale (from build): inside the Deliverable, fixed here | x.ts:1 |'])}RESULT: PASSED\n`,
    );
    closeWithRows([]);

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
  });

  it('reads the fixed-here marker in any case and with a closing period', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n${sideIssues(['| x is stale | x.ts:1 |'])}RESULT: OK\n`,
    );
    report(
      'FIX-1',
      'check-1.md',
      `clean\n${sideIssues(['| x is stale (from build): Inside the deliverable, fixed here. | x.ts:1 |'])}RESULT: PASSED\n`,
    );
    closeWithRows([]);

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
  });

  it('accepts a merged row whose phases are joined by "and"', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n${sideIssues(['| x is stale | x.ts:1 |'])}RESULT: OK\n`,
    );
    report(
      'FIX-1',
      'check-1.md',
      `clean\n${sideIssues(['| x is stale again | x.ts:1 |'])}RESULT: PASSED\n`,
    );
    closeWithRows(['| build and check #1 | x is stale | x.ts:1 | noted |']);

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
  });

  it('reads every section of a heading a report repeats', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n## Side issues\n\nNone\n\n## Verify run 1\n\nclean\n\n${sideIssues(['| x is stale | x.ts:1 |'])}RESULT: OK\n`,
    );
    closeWithRows([]);
    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /close\.md's side issues leave out build \(1 in build\.md\)/,
    );

    expect(run(['FIX-1', '--discard']).stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: x is stale/,
    );
  });

  it.each(['requirement-analysis-report.md', 'diagnosis-report.md'])(
    'requires the side issues %s lists, under the phase analysis',
    name => {
      toClose();
      report(
        'FIX-1',
        name,
        `# Analysis\n\n${sideIssues(['| lint skips .mjs | package.json:80 |'])}`,
      );
      closeWithRows([]);
      expect(run(['FIX-1', '--done', 'close']).stdout).toContain(
        `close.md's side issues leave out analysis (1 in ${name})`,
      );

      expect(run(['FIX-1', '--discard']).stdout).toMatch(
        /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: lint skips \.mjs/,
      );
      expect(
        readFileSync(
          join(repo, 'doc-temp', 'tasks', 'side-issues-noted.md'),
          'utf8',
        ),
      ).toMatch(/\| FIX-1 \| analysis \| unreviewed \| lint skips \.mjs \|/);
    },
  );

  it('reads side issues under a numbered heading', () => {
    toClose();
    report(
      'FIX-1',
      'requirement-analysis-report.md',
      `# Analysis\n\n## 2. Impact surfaces\n\nnone\n\n${sideIssues(['| lint skips .mjs | package.json:80 |']).replace('## Side issues', '## 3. Side issues')}`,
    );
    closeWithRows([]);

    expect(run(['FIX-1', '--done', 'close']).stdout).toContain(
      "close.md's side issues leave out analysis (1 in requirement-analysis-report.md)",
    );
  });

  it('blocks a close.md that collects fewer side issues from a report than it lists', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n${sideIssues(['| x is stale | x.ts:1 |', '| y is slow | y.ts:2 |'])}RESULT: OK\n`,
    );
    closeWithRows(['| build | x is stale | x.ts:1 | FIX-2 |']);

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /close\.md's side issues leave out build \(2 in build\.md, 1 collected\); copy them under ## Side issues found/,
    );

    expect(run(['FIX-1', '--discard']).stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: y is slow\n/,
    );
  });

  it('accepts a row naming the analysis phase', () => {
    toClose();
    report(
      'FIX-1',
      'requirement-analysis-report.md',
      `# Analysis\n\n${sideIssues(['| lint skips .mjs | package.json:80 |'])}`,
    );
    closeWithRows(['| analysis | lint skips .mjs | package.json:80 | new |']);

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
  });

  it('reads a side issue or an outside-git change written as a list item', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      'built\n## Side issues\n\n- x is stale (x.ts:1)\n\n## Outside git\n\n- set core.hooksPath\n\nRESULT: OK\n',
    );
    closeWithRows([]);
    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /close\.md's side issues leave out build \(1 in build\.md\)/,
    );

    const result = run(['FIX-1', '--discard']);

    expect(result.stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: x is stale \(x\.ts:1\)/,
    );
    expect(result.stdout).toMatch(/build: set core\.hooksPath\n/);
  });

  it('reads a lone None list item as no rows', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      'built\n## Side issues\n\n- None.\n\n## Outside git\n\n- _None_\n\nRESULT: OK\n',
    );
    closeWithRows([]);

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
  });

  it('reads no rows from a section that opens with None and then lists what was checked', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      'built\n## Side issues\n\nNone. Areas checked:\n- the tests\n- the docs\n\n## Outside git\n\nNone\n\nRESULT: OK\n',
    );
    closeWithRows([]);

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
  });

  it('reads a table row of only None, N/A or dashes as no row', () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n${sideIssues(['| None | — |'])}RESULT: OK\n`,
    );
    report(
      'FIX-1',
      'check-1.md',
      `clean\n${sideIssues(['| N/A | - |'])}RESULT: PASSED\n`,
    );
    closeWithRows([]);

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
    expect(run(['FIX-1', '--discard']).stdout).not.toMatch(/logged/);
  });

  it("blocks a close.md whose only row for a report's side issue is a None row naming its phase", () => {
    toClose();
    report(
      'FIX-1',
      'build.md',
      `built\n${sideIssues(['| x is stale | x.ts:1 |'])}RESULT: OK\n`,
    );
    closeWithRows(['| build | None | — | noted |']);

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /close\.md's side issues leave out build \(1 in build\.md\)/,
    );
    const discard = run(['FIX-1', '--discard']);
    expect(discard.stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: x is stale$/m,
    );
    expect(discard.stdout).not.toMatch(/you noted/);
  });

  it("counts a list item under close.md's side issues as unanswered", () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      '## Side issues found\n\n- close: the README link is dead (README.md:12)\n\n## Outside git\n\nNone\n\n## Commit message\n\n```\nA subject\n```\nRESULT: OK\n',
    );

    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /1 side issue found \(1 new\)/,
    );
    const result = run(['FIX-1', '--clean']);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /1 side issue in close\.md still unanswered: close: the README link is dead \(README\.md:12\) \(backlog cell ""\)/,
    );
  });

  it('reads backlog cells regardless of case and emphasis', () => {
    closeAwaiting(['| build | a | f.ts:1 | **New** |']);

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /1 side issue in close\.md still unanswered: a\. Answer them/,
    );
  });

  it('counts an unknown backlog value as unanswered', () => {
    const awaiting = closeAwaiting(['| build | a | f.ts:1 | todo |']);

    expect(awaiting.stdout).toMatch(/1 side issue found \(1 new\)/);
    const result = run(['FIX-1', '--clean']);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /1 side issue in close\.md still unanswered: a \(backlog cell "todo"\)/,
    );
  });

  it("counts a FIX cell its entry doesn't match as unanswered, naming why", () => {
    writeFileSync(
      join(repo, 'doc-temp', 'pet-task-backlog.md'),
      "### FIX-1 — one\n\n### FIX-2 — two ✅ DONE (abc1234)\n\n### FIX-3 — three ✅ CLOSED (won't fix)\n\n### FIX-4 — four ⏸ HELD (with G1)\n\n### FIX-5 — five\n",
    );
    const awaiting = closeAwaiting([
      '| build | a | f.ts:1 | FIX-2 |',
      '| build | b | f.ts:2 | FIX-9 |',
      '| build | c | f.ts:3 | FIX-5 (closed) |',
      '| build | d | f.ts:4 | FIX-3 |',
      '| build | e | f.ts:5 | FIX-3 (closed) |',
      '| build | f | f.ts:6 | FIX-4 |',
      '| build | g | f.ts:7 | FIX-5 |',
    ]);

    expect(awaiting.stdout).toMatch(/7 side issues found \(4 new\)/);
    const result = run(['FIX-1', '--clean']);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      '4 side issues in close.md still unanswered: a (backlog cell "FIX-2": FIX-2 is ✅ DONE, so the problem is back and the cell is new); b (backlog cell "FIX-9": no FIX-9 in the backlog); c (backlog cell "FIX-5 (closed)": FIX-5 isn\'t ✅ CLOSED); d (backlog cell "FIX-3": FIX-3 is ✅ CLOSED; write FIX-3 (closed)).',
    );
  });

  it('logs a side issue noted by hand in any case', () => {
    closeAwaiting(['| check #1 | z is slow | z.ts:3 | Noted |']);

    expect(run(['FIX-1', '--discard']).status).toBe(0);

    expect(
      readFileSync(
        join(repo, 'doc-temp', 'tasks', 'side-issues-noted.md'),
        'utf8',
      ),
    ).toMatch(/\| FIX-1 \| check #1 \| noted \| z is slow \| z\.ts:3 \|/);
  });

  it('accepts a phase written without its #', () => {
    toClose();
    report(
      'FIX-1',
      'check-1.md',
      `clean\n${sideIssues(['| y leaks | y.ts:9 |'])}RESULT: PASSED\n`,
    );
    closeWithRows(['| Check 1 | y leaks | y.ts:9 | noted |']);

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
  });

  it('reads report rows under other header names by position', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    report(
      'FIX-1',
      'build.md',
      'built\n## Side issues\n\n| issue | evidence |\n| --- | --- |\n| x is stale | x.ts:1 |\n\n## Outside git\n\n| what | how to undo |\n| --- | --- |\n| set core.hooksPath | git config --local --unset core.hooksPath |\n\nRESULT: OK\n',
    );
    expect(run(['FIX-1', '--done', 'build']).status).toBe(0);

    const result = run(['FIX-1', '--discard']);

    expect(result.stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: x is stale/,
    );
    expect(result.stdout).toMatch(
      /build: set core\.hooksPath \(undo: git config --local --unset core\.hooksPath\)/,
    );
  });
});

describe('task-next awaiting-commit summary', () => {
  it('counts side issues, new ones, plan changes and outside-git changes, reading an escaped pipe as text', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      [
        '## Side issues found',
        '',
        '| phase | side issue | evidence | backlog |',
        '| --- | --- | --- | --- |',
        '| build | a | f.ts:3 | new |',
        '| check #1 | b | `grep x \\| wc -l` prints 0 | FIX-2 |',
        '| build | c | f.ts:2 | fixed in check #1 |',
        '',
        '## Outside git',
        '',
        '| phase | change | undo |',
        '| --- | --- | --- |',
        '| build | core.hooksPath set | git config --local core.hooksPath .husky |',
        '',
        '## Decisions taken for you',
        '',
        '| phase | question | kind | choice | why |',
        '| --- | --- | --- | --- | --- |',
        '| check #1 | Plan change: split the parser? | routine | split | in scope |',
        '| build | Which seam? | routine | env var | as before |',
        '',
        '## Commit message',
        '',
        '```',
        'A subject',
        '```',
        'RESULT: OK',
        '',
      ].join('\n'),
    );

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.stdout).toMatch(
      /Review the 2 decisions taken for you \(1 plan change\) in close\.md\. 2 side issues found \(1 new\); Close asks you where to record the new ones\. 1 change outside git listed in close\.md\. Devices: /,
    );
    expect(
      (state('FIX-1') as TaskState & { summary?: unknown }).summary,
    ).toEqual({
      decisions: 2,
      planChanges: 1,
      sideIssues: 2,
      newSideIssues: 1,
      outsideGit: 1,
    });
  });

  it('says no side issues found when there are none', () => {
    expect(closeAwaiting([]).stdout).toMatch(
      /Review the decisions in close\.md\. No side issues found\. Devices: /,
    );
  });

  it('says no side issues found when close.md holds only a None row', () => {
    expect(closeAwaiting(['| — | None | — | — |']).stdout).toMatch(
      /No side issues found\. Devices: /,
    );
  });

  it('counts no side issue or outside-git change for a None row per phase', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      [
        '## Side issues found',
        '',
        '| phase | side issue | evidence | backlog |',
        '| --- | --- | --- | --- |',
        '| build | None | — | — |',
        '| look | None | | |',
        '',
        '## Outside git',
        '',
        '| phase | change | undo |',
        '| --- | --- | --- |',
        '| build | None | — |',
        '',
        '## Commit message',
        '',
        '```',
        'A subject',
        '```',
        'RESULT: OK',
      ].join('\n'),
    );

    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /Review the decisions in close\.md\. No side issues found\. Devices: /,
    );
    expect(run(['FIX-1', '--clean', '--force']).status).toBe(0);
  });

  it('says none new when every side issue is already recorded', () => {
    expect(
      closeAwaiting([
        '| build | b | f.ts:1 | FIX-2 |',
        '| look | c | g.ts:1 | noted |',
      ]).stdout,
    ).toMatch(/2 side issues found, none new\. Devices: /);
  });
});

describe('task-next starting point', () => {
  type Baseline = {
    head: string;
    config: string[];
    ignored: string[];
    backlogHash: string;
    at: string;
  };
  const baseline = () =>
    (state('FIX-1') as TaskState & { baseline: Baseline }).baseline;

  it('records the starting point once at --lock', () => {
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    const first = baseline();

    expect(first).toMatchObject({
      head: git('rev-parse', 'HEAD').trim(),
      backlogHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(first.ignored).toContain('doc-temp/');
    expect(first.config).toContain('user.name=Test');
    expect(readFileSync(taskFile('FIX-1', 'backlog-at-start.md'), 'utf8')).toBe(
      readFileSync(join(repo, 'doc-temp', 'pet-task-backlog.md'), 'utf8'),
    );

    writeFileSync(
      join(repo, 'doc-temp', 'pet-task-backlog.md'),
      '### FIX-1 — one\n\n### FIX-2 — two\n\n### FIX-3 — three\n',
    );
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    expect(baseline()).toEqual(first);
  });

  it("leaves VS Code's merge-base keys out of the config snapshot", () => {
    git('config', 'branch.main.vscode-merge-base', 'origin/main');

    expect(run(['FIX-1', '--lock']).status).toBe(0);

    expect(baseline().config.join('\n')).not.toMatch(/vscode-merge-base/);
  });
});

describe('task-next --discard', () => {
  const devicesCalls = (): string[][] =>
    existsSync(join(stubDir, 'devices.jsonl'))
      ? readFileSync(join(stubDir, 'devices.jsonl'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line))
      : [];
  const noted = () =>
    readFileSync(
      join(repo, 'doc-temp', 'tasks', 'side-issues-noted.md'),
      'utf8',
    );

  it('discards a reverted run: sessions removed, folder archived, lock freed, devices stopped', () => {
    toCheck();

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/FIX-1 · removed check #1/);
    expect(calls()).toContainEqual(['rm', 'a0000001']);
    expect(existsSync(join(repo, 'doc-temp', 'tasks', 'FIX-1'))).toBe(false);
    expect(
      JSON.parse(
        readFileSync(join(archived(`FIX-1-${today()}`), 'state.json'), 'utf8'),
      ).status,
    ).toBe('discarded');
    expect(existsSync(join(repo, 'doc-temp', 'tasks', '.editing'))).toBe(false);
    expect(devicesCalls()).toEqual([['stop']]);
  });

  it('stops a running session before removing it', () => {
    toCheck();

    run(['FIX-1', '--discard']);

    const stopAt = calls().findIndex(
      call => call[0] === 'stop' && call[1] === 'a0000001',
    );
    const rmAt = calls().findIndex(
      call => call[0] === 'rm' && call[1] === 'a0000001',
    );
    expect(stopAt).toBeGreaterThanOrEqual(0);
    expect(stopAt).toBeLessThan(rmAt);
  });

  it('refuses on a changed tree, removing nothing', () => {
    toCheck();
    writeFileSync(join(repo, 'a.txt'), 'not reverted\n');

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/the repo isn't back where the run started/);
    expect(result.stdout).toMatch(/uncommitted: a\.txt/);
    expect(calls().filter(call => call[0] === 'rm')).toEqual([]);
    expect(existsSync(taskFile('FIX-1', 'state.json'))).toBe(true);
  });

  it('refuses a commit that changes the tree', () => {
    toCheck();
    writeFileSync(join(repo, 'a.txt'), 'committed\n');
    git('commit', '-q', '-am', 'run change');

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/changed since the start:/);
    expect(result.stdout).toMatch(/a\.txt/);
  });

  it('accepts a revert commit that returns the tree to the start, listing it', () => {
    toCheck();
    writeFileSync(join(repo, 'a.txt'), 'committed\n');
    git('commit', '-q', '-am', 'run change');
    git('revert', '--no-edit', 'HEAD');

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /commits since the start \(no net change\): /,
    );
  });

  it('refuses while a side issue is unanswered, and prints every failing reason together', () => {
    closeAwaiting(['| build | a | f.ts:1 | new |']);
    writeFileSync(join(repo, 'a.txt'), 'not reverted\n');

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /1 side issue in close\.md still unanswered: a\. Answer them in Close \(claude attach a0000003\), or set their backlog cell to noted yourself\./,
    );
    expect(result.stdout).toMatch(/uncommitted: a\.txt/);
    expect(existsSync(taskFile('FIX-1', 'close.md'))).toBe(true);
  });

  it('names the archive -2 when the date is taken', () => {
    toCheck();
    mkdirSync(archived(`FIX-1-${today()}`), { recursive: true });

    expect(run(['FIX-1', '--discard']).status).toBe(0);

    expect(existsSync(join(archived(`FIX-1-${today()}-2`), 'state.json'))).toBe(
      true,
    );
  });

  it('keeps the folder when the move fails, and archives it when the same command runs again', () => {
    toCheck();
    const archive = join(repo, 'doc-temp', 'tasks', '_archive');
    mkdirSync(archive);
    chmodSync(archive, 0o555);
    const held = openSync(taskFile('FIX-1', 'build.md'), 'r');

    const result = run(['FIX-1', '--discard']);
    closeSync(held);
    chmodSync(archive, 0o755);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /FIX-1 · couldn't move doc-temp\/tasks\/FIX-1\/ \((EPERM|EBUSY|EACCES)\): close any file open in it and run the same command again/,
    );
    expect(state('FIX-1').status).toBe('discarded');

    expect(run(['FIX-1', '--discard']).status).toBe(0);
    expect(existsSync(join(repo, 'doc-temp', 'tasks', 'FIX-1'))).toBe(false);
  });

  it('reports a session it could not remove and exits 1, still archiving', () => {
    toCheck();

    const result = run(['FIX-1', '--discard'], { STUB_RM_FAIL: 'a0000001' });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /could not remove check #1 \(a0000001\): couldn't remove a0000001 — the background service may be restarting\. Try again in a moment\. Remove it with: claude rm a0000001/,
    );
    expect(existsSync(join(archived(`FIX-1-${today()}`), 'state.json'))).toBe(
      true,
    );
  });

  it('prints a git config change with its undo command', () => {
    toCheck();
    git('config', 'core.hooksPath', '.husky');

    const result = run(['FIX-1', '--discard']);

    expect(result.stdout).toMatch(
      /git config: core\.hookspath was added; undo: git config --local --unset-all core\.hookspath/,
    );
  });

  it('reports a changed backlog', () => {
    toCheck();
    writeFileSync(
      join(repo, 'doc-temp', 'pet-task-backlog.md'),
      '### FIX-1 — one\n\n### FIX-2 — two\n\n### FIX-3 — filed\n',
    );

    const result = run(['FIX-1', '--discard']);

    expect(result.stdout).toMatch(
      /the backlog changed since the run started \(0 side issues filed by this run\); compare with doc-temp\/tasks\/_archive\/FIX-1-[\d-]+\/backlog-at-start\.md/,
    );
  });

  it('checks only the working tree for a run with no starting point', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /no starting point recorded; checked the working tree only/,
    );
  });

  it('logs the side issues of a run that stopped before Close as unreviewed', () => {
    toCheck();
    report(
      'FIX-1',
      'build.md',
      `built\n## Side issues\n\n| side issue | evidence |\n| --- | --- |\n| x is stale | x.ts:1 |\n\n## Outside git\n\nNone\n\nRESULT: OK\n`,
    );
    report(
      'FIX-1',
      'check-1.md',
      `found more\n## Side issues\n\n| side issue | evidence |\n| --- | --- |\n| x is stale (from build): inside the Deliverable, fixed here | x.ts:1 |\n| y leaks | y.ts:9 |\n\n## Outside git\n\nNone\n\nRESULT: FIXED\n`,
    );

    const result = run(['FIX-1', '--discard']);

    expect(result.stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: y leaks/,
    );
    expect(noted()).toMatch(
      /^# Noted side issues\n\n.+\n\n\| date \| task \| phase \| status \| side issue \| evidence \|\n\| --- \| --- \| --- \| --- \| --- \| --- \|\n\| [\d-]+ \| FIX-1 \| check #1 \| unreviewed \| y leaks \| y\.ts:9 \|\n$/,
    );
  });

  it('leaves regenerated build outputs out of the new ignored paths', () => {
    writeFileSync(
      join(repo, '.git', 'info', 'exclude'),
      '/coverage/\n/android/app/build/\n/scratch/\n',
    );
    mkdirSync(join(repo, 'android', 'app'), { recursive: true });
    writeFileSync(join(repo, 'android', 'app', 'build.gradle'), '\n');
    git('add', '.');
    git('commit', '-q', '-m', 'android');
    toCheck();
    for (const dir of ['coverage', 'android/app/build', 'scratch']) {
      mkdirSync(join(repo, dir), { recursive: true });
      writeFileSync(join(repo, dir, 'out.txt'), 'x');
    }

    const result = run(['FIX-1', '--discard']);

    expect(result.stdout).toMatch(
      /new ignored paths since the start: scratch\/\n/,
    );
  });

  it('logs a side issue noted by hand in close.md', () => {
    closeAwaiting(['| check #1 | z is slow | z.ts:3 | noted |']);

    expect(run(['FIX-1', '--discard']).status).toBe(0);

    expect(noted()).toMatch(
      /\| FIX-1 \| check #1 \| noted \| z is slow \| z\.ts:3 \|/,
    );
  });

  it("compares and logs a noted side issue without Close's noted-before count", () => {
    mkdirSync(join(repo, 'doc-temp', 'tasks'), { recursive: true });
    writeFileSync(
      join(repo, 'doc-temp', 'tasks', 'side-issues-noted.md'),
      '# Noted side issues\n\nx\n\n| date | task | phase | status | side issue | evidence |\n| --- | --- | --- | --- | --- | --- |\n| 2026-11-01 | FIX-1 | build | noted | z is slow | z.ts:3 |\n| 2026-11-01 | FIX-1 | build | noted | w is flaky (noted 1× before: FIX-2 2026-10-30) | w.ts:1 |\n',
    );
    closeAwaiting([
      '| build | z is slow (noted 1× before: FIX-2 2026-10-30) | z.ts:3 | noted |',
      '| build | w is flaky (noted 1× before: FIX-2 2026-10-30) | w.ts:1 | noted |',
      '| check #1 | y leaks (noted 2× before: FIX-2 2026-10-30, FIX-3 2026-10-31) | y.ts:9 | noted |',
    ]);

    expect(run(['FIX-1', '--discard']).status).toBe(0);

    expect(noted().match(/z is slow/g)).toHaveLength(1);
    expect(noted().match(/w is flaky/g)).toHaveLength(1);
    expect(noted()).toMatch(
      /\| FIX-1 \| check #1 \| noted \| y leaks \| y\.ts:9 \|\n$/,
    );
  });
});

describe('task-next --clean', () => {
  it('archives the folder', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--clean']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1 · archived to doc-temp\/tasks\/_archive\/FIX-1-[\d-]+\//,
    );
    expect(existsSync(join(repo, 'doc-temp', 'tasks', 'FIX-1'))).toBe(false);
  });

  it('refuses while a side issue is unanswered, even with --force', () => {
    closeAwaiting(['| build | a | f.ts:1 | new |']);

    const result = run(['FIX-1', '--clean', '--force']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/1 side issue in close\.md still unanswered/);
    expect(existsSync(taskFile('FIX-1', 'state.json'))).toBe(true);
  });

  it('reports a session it could not remove', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--clean'], { STUB_RM_FAIL: 'a0000001' });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/could not remove build \(a0000001\)/);
    expect(result.stdout).toMatch(/FIX-1 · cleaned, but 1 session is left/);
  });

  it('never removes the calling session', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--clean'], {
      CLAUDE_CODE_SESSION_ID: sid('a0000001'),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /this session \(a0000001\) stays: \/exit it, or run claude rm a0000001 from another terminal/,
    );
    expect(calls()).not.toContainEqual(['rm', 'a0000001']);
  });

  it("reports a Claude Code that couldn't start", () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--clean'], {
      TASK_CLAUDE_BIN: join(stubDir, 'missing', 'claude.exe'),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /could not remove build \(a0000001\): Claude Code couldn't start \(ENOENT\)/,
    );
  });
});

describe('task-next restarting a finished run', () => {
  it('starts a cleaned task left in place in an empty folder', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);
    patchState('FIX-1', { status: 'cleaned' });
    report('FIX-1', 'check-1.md', 'an old run\nRESULT: PASSED\n');

    const result = run(['FIX-1', '--start']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1 · archived the previous run to doc-temp\/tasks\/_archive\/FIX-1-[\d-]+\//,
    );
    expect(existsSync(taskFile('FIX-1', 'check-1.md'))).toBe(false);
    expect(state('FIX-1')).toMatchObject({ phase: 'build', status: 'running' });
  });

  it("refuses --lock, --done build and --from over a finished run's folder", () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);
    patchState('FIX-1', { status: 'cleaned' });

    for (const args of [['--lock'], ['--done', 'build'], ['--from', 'check']]) {
      const result = run(['FIX-1', ...args]);
      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(
        /FIX-1 · doc-temp\/tasks\/FIX-1\/ holds a finished run \(cleaned\); run node scripts\/task-next\.mjs FIX-1 --clean again to archive it/,
      );
    }
    expect(launches()).toHaveLength(1);
    expect(state('FIX-1').status).toBe('cleaned');
  });

  it('refuses --lock over a run past build, naming how to continue or end it', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      `${CLOSE_SECTIONS}## Commit message\n\n\`\`\`\nA subject\n\`\`\`\nRESULT: OK\n`,
    );
    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);

    const awaiting = run(['FIX-1', '--lock']);

    expect(awaiting.status).toBe(1);
    expect(awaiting.stdout).toMatch(
      /FIX-1 · doc-temp\/tasks\/FIX-1\/ holds a run at close \(awaiting commit\); end it with node scripts\/task-next\.mjs FIX-1 --clean once its change is committed or --discard once it is reverted, then type \/task-build FIX-1 again/,
    );
    expect(state('FIX-1')).toMatchObject({
      phase: 'close',
      status: 'awaiting commit',
    });
    expect(existsSync(join(repo, 'doc-temp', 'tasks', '.editing'))).toBe(false);

    patchState('FIX-1', { phase: 'check', attempt: 2, status: 'stopped' });

    expect(run(['FIX-1', '--lock']).stdout).toMatch(
      /holds a run at check #2 \(stopped\); continue it with node scripts\/task-next\.mjs FIX-1 --from check, or end it with/,
    );
    expect(state('FIX-1').status).toBe('stopped');
  });

  it('leaves cleaned and discarded tasks out of --status', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);
    patchState('FIX-1', { status: 'cleaned' });

    expect(run(['--status']).stdout).not.toMatch(/FIX-1/);
  });
});

describe('task-next commit message', () => {
  it('takes it from under ## Commit message when an earlier section has a fence', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      `${CLOSE_SECTIONS}## Sweep\n\n\`\`\`\nnot the message\n\`\`\`\n\n## Commit message\n\n\`\`\`\nThe subject\n\nThe body.\n\`\`\`\nRESULT: OK\n`,
    );

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);

    expect(readFileSync(taskFile('FIX-1', 'commit-message.txt'), 'utf8')).toBe(
      'The subject\n\nThe body.\n',
    );
  });

  it('reads numbered close.md headings, taking the message from under its own', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      '## 1. Side issues found\n\nNone\n\n## 3. Outside git\n\nNone\n\n## 4. Commit check\n\n```\ncommit check: passed\n```\n\n## 5. Commit message\n\n```\nThe subject\n\nThe body.\n```\nRESULT: OK\n',
    );

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);

    expect(readFileSync(taskFile('FIX-1', 'commit-message.txt'), 'utf8')).toBe(
      'The subject\n\nThe body.\n',
    );
  });

  it('falls back to the first fenced block without the heading', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      `${CLOSE_SECTIONS}\`\`\`\nThe subject\n\`\`\`\nRESULT: OK\n`,
    );

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);

    expect(readFileSync(taskFile('FIX-1', 'commit-message.txt'), 'utf8')).toBe(
      'The subject\n',
    );
  });
});
