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
  utimesSync,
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
 * service didn't answer. STUB_RM_WRITE names a file every `rm` writes, a
 * removal that changes the tree.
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
  const stray = process.env.STUB_RM_WRITE;
  if (stray) {
    writeFileSync(stray, 'written by rm\\n');
  }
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

const OWNER = '';

const SECTIONS = '## Side issues\n\nNone\n\n## Outside git\n\nNone\n\n';
const LOOK_SECTIONS = `## In-task defects\n\nNone\n\n${SECTIONS}`;
const CLOSE_HEAD = '## Side issues found\n\nNone\n\n## Outside git\n\nNone\n\n';
const CLOSE_SECTIONS = `${CLOSE_HEAD}## Decisions taken for you\n\nNone\n\n`;
const closeReport = (message = 'A subject\n\nA body.') =>
  `${CLOSE_SECTIONS}## Commit message\n\n\`\`\`\n${message}\n\`\`\`\nRESULT: OK\n`;

type Session = {
  phase: string;
  attempt: number;
  id: string | null;
  sessionId: string | null;
  stoppedAt?: string;
};
type Baseline = {
  head?: string;
  config: string[];
  ignored: string[];
  backlogHash: string;
  refs?: string[];
  stash?: number;
  hooks?: Record<string, string>;
  memory?: Record<string, string> | null;
  at: string;
};
type TaskState = {
  status: string;
  phase: string;
  attempt: number;
  stopReason: string | null;
  sessions: Session[];
  baseline?: Baseline;
  verifiedHash?: string;
  summary?: unknown;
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
type Finding = Record<string, unknown>;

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
      TASK_MEMORY_DIR: join(stubDir, 'memory'),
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

const record = (id: string, args: string[], sessionId = 'typed-session') =>
  run([id, '--record', ...args], { CLAUDE_CODE_SESSION_ID: sessionId });

const answer = (id: string, args: string[], sessionId = OWNER) =>
  run([id, '--answer', ...args], { CLAUDE_CODE_SESSION_ID: sessionId });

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

const findings = (id = 'FIX-1'): Finding[] =>
  existsSync(taskFile(id, 'findings.jsonl'))
    ? readFileSync(taskFile(id, 'findings.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    : [];

const notedPath = () => join(repo, 'doc-temp', 'tasks', 'side-issues-noted.md');

const noted = () => readFileSync(notedPath(), 'utf8');

const calls = (): string[][] =>
  existsSync(join(stubDir, 'calls.jsonl'))
    ? readFileSync(join(stubDir, 'calls.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    : [];

const launches = () => calls().filter(call => call[0] === '--bg');

const devicesCalls = (): string[][] =>
  existsSync(join(stubDir, 'devices.jsonl'))
    ? readFileSync(join(stubDir, 'devices.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    : [];

const setAgents = (agents: Agent[]) =>
  writeFileSync(join(stubDir, 'agents.json'), JSON.stringify(agents));

const agents = (): Agent[] =>
  JSON.parse(readFileSync(join(stubDir, 'agents.json'), 'utf8'));

const setAgent = (id: string, change: Partial<Agent>) =>
  setAgents(
    agents().map(agent => (agent.id === id ? { ...agent, ...change } : agent)),
  );

const leftover = (name: string): Agent => ({
  id: 'b0000001',
  sessionId: 'b0000001-0000-4000-8000-000000000000',
  name,
  kind: 'background',
  state: 'blocked',
  status: 'idle',
  pid: null,
});

const begin = (id = 'FIX-1') => expect(run([id, '--begin']).status).toBe(0);

const lock = (id = 'FIX-1') => {
  begin(id);
  expect(run([id, '--lock']).status).toBe(0);
};

const toCheck = (id = 'FIX-1') => {
  lock(id);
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

const closeAwaiting = (decisions = 'None') => {
  toClose();
  report(
    'FIX-1',
    'close.md',
    `${CLOSE_HEAD}## Decisions taken for you\n\n${decisions}\n\n## Commit message\n\n\`\`\`\nA subject\n\`\`\`\nRESULT: OK\n`,
  );
  return run(['FIX-1', '--done', 'close']);
};

const today = () => {
  const date = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const archived = (name: string) =>
  join(repo, 'doc-temp', 'tasks', '_archive', name);

const baseline = (id = 'FIX-1') => state(id).baseline as Baseline;

const sideIssue = (text = 'x is stale', evidence = 'x.ts:1') => [
  'side-issue',
  text,
  '--evidence',
  evidence,
];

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
    expect(
      record(
        'FIX-1',
        ['defect', 'off by one', '--evidence', 'a.txt:1'],
        sid('a0000002'),
      ).status,
    ).toBe(0);
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\nRecorded\n\n${SECTIONS}RESULT: REOPEN\n`,
    );

    const reopened = run(['FIX-1', '--done', 'look']);

    expect(reopened.stdout).toMatch(
      /look REOPEN → check #2 started \(a0000003\)/,
    );
    expect(launches().at(-1)?.[2]).toBe('FIX-1 · check #2');

    writeFileSync(join(repo, 'a.txt'), 'fixed\n');
    expect(
      answer('FIX-1', ['D1', 'fixed', 'counts from 0'], sid('a0000003')).status,
    ).toBe(0);
    report('FIX-1', 'check-2.md', `fixed it\n${SECTIONS}RESULT: FIXED\n`);
    expect(run(['FIX-1', '--done', 'check']).stdout).toMatch(
      /check #2 FIXED → check #3 started \(a0000004\)/,
    );

    expect(run(['FIX-1', '--unchanged']).status).toBe(0);
    report('FIX-1', 'check-3.md', `clean\n${SECTIONS}RESULT: PASSED\n`);
    const passed = run(['FIX-1', '--done', 'check']);

    expect(passed.stdout).toMatch(/check #3 PASSED → close started/);
    expect(launches().at(-1)?.slice(-1)).toEqual(['/task-close FIX-1']);
  });

  it('reopens a check for an open defect even when the look ends OK', () => {
    toLook();
    record(
      'FIX-1',
      ['defect', 'off by one', '--evidence', 'a.txt:1'],
      sid('a0000002'),
    );
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\nRecorded\n\n${SECTIONS}RESULT: OK\n`,
    );

    const result = run(['FIX-1', '--done', 'look']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /look OK, but D1 is open → check #2 started \(a0000003\)/,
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
    record(
      'FIX-1',
      ['defect', 'off by one', '--evidence', 'a.txt:1'],
      sid('a0000006'),
    );
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\nRecorded\n\n${SECTIONS}RESULT: REOPEN\n`,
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

  it("keeps a stopped look's report when the look runs again, and the first look's defect still reopens", () => {
    toLook();
    record(
      'FIX-1',
      ['defect', 'off by one', '--evidence', 'a.txt:1'],
      sid('a0000002'),
    );
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\nRecorded\n\n${SECTIONS}the emulator did not boot\nRESULT: BLOCKED\n`,
    );
    expect(run(['FIX-1', '--done', 'look']).status).toBe(1);

    const rerun = run(['FIX-1', '--from', 'look']);

    expect(rerun.stdout).toMatch(
      /FIX-1 · kept the previous look's report as look-1\.md/,
    );
    expect(readFileSync(taskFile('FIX-1', 'look-1.md'), 'utf8')).toMatch(
      /the emulator did not boot/,
    );
    expect(existsSync(taskFile('FIX-1', 'look.md'))).toBe(false);

    report('FIX-1', 'look.md', `looked\n${LOOK_SECTIONS}RESULT: OK\n`);
    const result = run(['FIX-1', '--done', 'look']);

    expect(result.stdout).toMatch(
      /look #2 OK, but D1 is open → check #2 started/,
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
    setAgent('a0000002', { state: 'stopped', status: 'idle', pid: null });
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
    lock();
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
    report('FIX-1', 'close.md', closeReport('A subject line\n\nA body.'));

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.stdout).toMatch(/FIX-1: awaiting commit/);
    expect(readFileSync(taskFile('FIX-1', 'commit-message.txt'), 'utf8')).toBe(
      'A subject line\n\nA body.\n',
    );
    expect(state('FIX-1').status).toBe('awaiting commit');
  });

  it('the awaiting-commit line names the decisions in close.md', () => {
    expect(
      closeAwaiting(
        [
          '| phase | question | kind | choice | why |',
          '| --- | --- | --- | --- | --- |',
          '| build | Which seam? | routine | env var | as TASK_CLAUDE_BIN |',
          '| check #1 | Rename it? | routine | keep | in scope |',
        ].join('\n'),
      ).stdout,
    ).toMatch(
      /FIX-1: awaiting commit\. Review the 2 decisions taken for you in close\.md\./,
    );

    toClose('FIX-2');
    report('FIX-2', 'close.md', closeReport('A subject'));
    expect(run(['FIX-2', '--done', 'close']).stdout).toMatch(
      /FIX-2: awaiting commit\. Review the decisions in close\.md\./,
    );
  });

  it('treats a missing or wrong RESULT word as blocked', () => {
    lock();

    const missing = run(['FIX-1', '--done', 'build']);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toMatch(/build blocked: no build\.md/);

    report('FIX-1', 'build.md', `built\n${SECTIONS}RESULT: PASSED\n`);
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

describe('task-next --begin', () => {
  it('writes a running build state for the calling session, with a starting point but no commit', () => {
    const result = run(['FIX-1', '--begin']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/FIX-1 · run begun by this session/);
    expect(state('FIX-1')).toMatchObject({
      task: 'FIX-1',
      build: 'requirements',
      status: 'running',
      phase: 'build',
      attempt: 1,
      sessions: [
        { phase: 'build', attempt: 1, id: null, sessionId: 'typed-session' },
      ],
    });
    expect(baseline().head).toBeUndefined();
    expect(baseline()).toMatchObject({
      backlogHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      refs: [expect.stringMatching(/^refs\/heads\//)],
      stash: 0,
      hooks: {},
      memory: null,
    });
    expect(baseline().config).toContain('user.name=Test');
    expect(launches()).toHaveLength(0);
  });

  it('records the flow as diagnose with --diagnose', () => {
    expect(run(['FIX-1', '--begin', '--diagnose']).status).toBe(0);

    expect(state('FIX-1')).toMatchObject({ build: 'diagnose' });
  });

  it('does nothing when the calling session already began the run', () => {
    begin();
    const before = readFileSync(taskFile('FIX-1', 'state.json'), 'utf8');

    const again = run(['FIX-1', '--begin']);

    expect(again.status).toBe(0);
    expect(again.stdout).toMatch(/FIX-1 · already begun by this session/);
    expect(readFileSync(taskFile('FIX-1', 'state.json'), 'utf8')).toBe(before);
  });

  it('does nothing when the started Build runs it from its own session', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--begin'], {
      CLAUDE_CODE_SESSION_ID: sid('a0000001'),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/FIX-1 · already begun by this session/);
  });

  it('adopts the calling session when a started Build has no session id', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);
    patchState('FIX-1', {
      sessions: state('FIX-1').sessions.map(s => ({ ...s, sessionId: null })),
    });
    setAgents([]);

    const result = run(['FIX-1', '--begin'], {
      CLAUDE_CODE_SESSION_ID: 'build-session',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1 · already begun; this session is now its Build/,
    );
    expect(state('FIX-1').sessions[0].sessionId).toBe('build-session');
  });

  it('refuses while another task is in progress, naming it', () => {
    begin('FIX-1');

    const result = run(['FIX-2', '--begin']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /^\d\d:\d\d FIX-1 is in progress \(build, running\); finish or clean it before FIX-2$/m,
    );
    expect(existsSync(taskFile('FIX-2', 'state.json'))).toBe(false);
  });

  it('refuses a run another session began', () => {
    begin();

    const result = run(['FIX-1', '--begin'], {
      CLAUDE_CODE_SESSION_ID: 'other-session',
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'FIX-1 · doc-temp/tasks/FIX-1/ holds a run at build (running) that another session began; continue it there, or end it with node scripts/task-next.mjs FIX-1 --clean once its change is committed or --discard once it is reverted',
    );
    expect(state('FIX-1').sessions[0].sessionId).toBe('typed-session');
  });

  it('ends a folder without state, logging its sections, before beginning', () => {
    report(
      'FIX-1',
      'requirement-analysis-report.md',
      '# Analysis\n\n## Side issues\n\n- lint skips .mjs (package.json:80)\n',
    );

    const result = run(['FIX-1', '--begin']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: requirement-analysis-report\.md "## Side issues" held: - lint skips \.mjs \(package\.json:80\)/,
    );
    expect(result.stdout).toMatch(
      /FIX-1 · archived files an earlier run left without state to doc-temp\/tasks\/_archive\/FIX-1-[\d-]+\//,
    );
    expect(result.stdout).toMatch(/FIX-1 · run begun by this session/);
    expect(
      existsSync(taskFile('FIX-1', 'requirement-analysis-report.md')),
    ).toBe(false);
    expect(noted()).toMatch(/\| FIX-1 \| analysis \| unreviewed \|/);
  });

  it('archives a finished run before beginning', () => {
    begin();
    patchState('FIX-1', { status: 'cleaned' });

    const result = run(['FIX-1', '--begin']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1 · archived the previous run to doc-temp\/tasks\/_archive\/FIX-1-[\d-]+\//,
    );
    expect(state('FIX-1').status).toBe('running');
  });

  it.each(['--begin', '--start'])(
    "%s warns about a session named for the task that the state doesn't list",
    option => {
      setAgents([leftover('FIX-1 · close')]);

      const result = run(['FIX-1', option]);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'FIX-1 · session left from an earlier run: b0000001 (close); remove it with claude rm b0000001',
      );
      expect(calls()).not.toContainEqual(['rm', 'b0000001']);
    },
  );

  it('exits 2 outside a Claude Code session', () => {
    const result = run(['FIX-1', '--begin'], { CLAUDE_CODE_SESSION_ID: '' });

    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe(
      "--begin runs in the Build's Claude Code session (CLAUDE_CODE_SESSION_ID is unset)",
    );
    expect(existsSync(taskFile('FIX-1', 'state.json'))).toBe(false);
  });
});

describe('task-next edit lock', () => {
  it('refuses --lock with no state, naming --begin', () => {
    const none = run(['FIX-1', '--lock']);
    report('FIX-1', 'requirement-analysis-report.md', '# Analysis\n');
    const files = run(['FIX-1', '--lock']);

    for (const result of [none, files]) {
      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(
        /FIX-1 · no run begun: run node scripts\/task-next\.mjs FIX-1 --begin first/,
      );
    }
    expect(existsSync(join(repo, 'doc-temp', 'tasks', '.editing'))).toBe(false);
  });

  it('refuses --begin, and --lock on a patched state, while another task holds the lock', () => {
    lock('FIX-1');

    const begun = run(['FIX-2', '--begin']);

    expect(begun.status).toBe(1);
    expect(begun.stdout).toMatch(
      /^\d\d:\d\d FIX-1 is in progress \(build, running\); finish or clean it before FIX-2$/m,
    );
    expect(existsSync(taskFile('FIX-2', 'state.json'))).toBe(false);

    report(
      'FIX-2',
      'state.json',
      JSON.stringify({ ...state('FIX-1'), task: 'FIX-2' }),
    );
    const locked = run(['FIX-2', '--lock']);

    expect(locked.status).toBe(1);
    expect(locked.stdout).toMatch(
      /FIX-1 is in progress \(build, running\); finish or clean it before FIX-2/,
    );
    expect(
      JSON.parse(
        readFileSync(join(repo, 'doc-temp', 'tasks', '.editing'), 'utf8'),
      ).task,
    ).toBe('FIX-1');
  });

  it("frees a committed holder's lock and takes it", () => {
    lock('FIX-1');
    patchState('FIX-1', { status: 'awaiting commit' });

    const begun = run(['FIX-2', '--begin']);
    const locked = run(['FIX-2', '--lock']);

    expect(begun.status).toBe(0);
    expect(begun.stdout).toMatch(
      /FIX-1 · edit lock freed \(FIX-1 is awaiting commit and the tree is clean\)/,
    );
    expect(locked.status).toBe(0);
    expect(locked.stdout).toMatch(/FIX-2 · edit lock taken/);
    expect(
      JSON.parse(
        readFileSync(join(repo, 'doc-temp', 'tasks', '.editing'), 'utf8'),
      ).task,
    ).toBe('FIX-2');
  });

  it('refuses --lock on a tree with changes no task holds', () => {
    begin();
    writeFileSync(join(repo, 'a.txt'), 'stray\n');

    const result = run(['FIX-1', '--lock']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/changes no task holds: a\.txt/);
    expect(existsSync(join(repo, 'doc-temp', 'tasks', '.editing'))).toBe(false);
  });

  it('refuses --clean with uncommitted changes', () => {
    lock();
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
    report('FIX-1', 'close.md', closeReport());

    const result = run(['FIX-1', '--done', 'close']);

    expect(calls()).toContainEqual(['stop', 'a0000001']);
    expect(calls()).toContainEqual(['stop', 'a0000002']);
    expect(calls()).not.toContainEqual(['stop', 'a0000003']);
    expect(result.stdout).toMatch(/--clean; stopped check #1, look/);
  });

  it("adds the blank line after a commit message's subject", () => {
    toClose();
    report('FIX-1', 'close.md', closeReport('A subject\nA body line.'));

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
    report('FIX-1', 'close.md', closeReport('A subject\n\nA body line.'));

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
    expect(result.stdout).toContain(
      'close blocked: The sweep found an unhandled error path; also no "## Side issues found" section in close.md;',
    );
    expect(result.stdout).toContain(
      'Continue: fix close.md and run node scripts/task-next.mjs FIX-1 --done close again in that session (claude attach a0000003), or start a new one with node scripts/task-next.mjs FIX-1 --from close',
    );
    expect(existsSync(taskFile('FIX-1', 'commit-message.txt'))).toBe(false);
  });
});

describe('task-next one task at a time', () => {
  it('refuses --start while another task holds the lock, launching nothing', () => {
    lock('FIX-1');

    const result = run(['FIX-2', '--start']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /^\d\d:\d\d FIX-1 is in progress \(build, running\); finish or clean it before FIX-2$/m,
    );
    expect(launches()).toHaveLength(0);
    expect(existsSync(taskFile('FIX-2', 'state.json'))).toBe(false);
  });

  it("refuses --start while a typed Build's --begin holds the task", () => {
    begin('FIX-1');

    const result = run(['FIX-2', '--start']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /FIX-1 is in progress \(build, running\); finish or clean it before FIX-2/,
    );
    expect(launches()).toHaveLength(0);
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
  it('stops the devices when the task reaches awaiting commit', () => {
    toClose();
    report('FIX-1', 'close.md', closeReport());

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1: awaiting commit\. Review the decisions in close\.md\. No side issues found\. Devices: emulator stopped, metro stopped\. Attach: /,
    );
    expect(devicesCalls()).toEqual([['stop']]);
  });

  it("keeps awaiting commit when the devices can't be stopped", () => {
    toClose();
    report('FIX-1', 'close.md', closeReport());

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
    lock();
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
    lock();
    write('src/App.tsx', 'export {};\n');
    expect(run(['FIX-1', '--device-passed']).status).toBe(0);
    write('README.md', 'docs\n');

    expect(run(['FIX-1', '--needs-device']).stdout).toBe(
      "device: no (unchanged since build's device run)\n",
    );
    expect(run(['--needs-device']).stdout).toBe('device: yes (src/App.tsx)\n');
  });

  it('needs the device again after a device file changes', () => {
    lock();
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
    lock();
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
        CLOSE_HEAD,
        '## Decisions taken for you',
        '',
        ...rows,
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

  it('blocks decisions written as bullets or under another header', () => {
    toClose();
    const problem =
      'close.md\'s "## Decisions taken for you" must hold None or one table with the header phase | question | kind | choice | why';

    closeWith(['- Plan change: redid the plan for X (routine)']);
    const bullets = run(['FIX-1', '--done', 'close']);
    closeWith([
      '| phase | question | choice | why |',
      '| --- | --- | --- | --- |',
      '| build | Which seam? | env var | as before |',
    ]);
    const header = run(['FIX-1', '--done', 'close']);

    for (const result of [bullets, header]) {
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(problem);
    }
    expect(existsSync(taskFile('FIX-1', 'commit-message.txt'))).toBe(false);
  });
});

describe('task-next report sections', () => {
  it('counts a report without ## Side issues as blocked, naming the heading', () => {
    lock();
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

  it("keeps a BLOCKED report's own reason and adds its section problems", () => {
    lock();
    report('FIX-1', 'build.md', 'the emulator did not boot\nRESULT: BLOCKED\n');

    const result = run(['FIX-1', '--done', 'build']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'build blocked: the emulator did not boot; also no "## Side issues" section in build.md; no "## Outside git" section in build.md.',
    );
  });
});

describe('task-next section rule', () => {
  const FORMS: [string, string][] = [
    [
      'None-of bullets',
      '- None of the CSV import errors are logged (src/import/x.ts:12)\n- A second real side issue (src/y.ts:3)',
    ],
    [
      'None-then-bullet',
      'None in the code. On the emulator:\n\n- The list flickers on rotate (logcat 12:00)',
    ],
    [
      'None-but sentence',
      'None blocking, but the README names the old flag at README.md:12.',
    ],
    ['prose', 'The README still names the old flag, at README.md:12.'],
    [
      'no outer pipes',
      'side issue | evidence\n--- | ---\nREADME names the old flag | README.md:12',
    ],
    ['headerless row', '| README names the old flag | README.md:12 |'],
    ['H3 sections', '### README names the old flag\n\nSee README.md:12.'],
    ['Recorded.', 'Recorded.'],
    ['none', 'none'],
    ['None.', 'None.'],
    ['**None**', '**None**'],
    [
      'a table',
      '| side issue | evidence |\n| --- | --- |\n| x is stale | x.ts:1 |',
    ],
    ['a bullet', '- x is stale (x.ts:1)'],
    ['prose naming a file', 'x is stale; see x.ts:1'],
    ['None and a second line', 'None\nx is stale (x.ts:1)'],
    ['an empty body', ''],
  ];
  const GATED: [string, string][] = [
    ['Side issues', 'side-issue'],
    ['Outside git', 'outside-git'],
    ['In-task defects', 'defect'],
  ];

  it.each(
    GATED.flatMap(([name, kind]) =>
      FORMS.map(([form, body]) => [name, kind, form, body]),
    ),
  )(
    '## %s (%s) written as %s stops --done, naming the --record command',
    (name, kind, _form, body) => {
      const bodies: Record<string, string> = {
        'In-task defects': 'None',
        'Side issues': 'None',
        'Outside git': 'None',
        [name]: body,
      };
      const sections = (names: string[]) =>
        names
          .map(heading => `## ${heading}\n\n${bodies[heading]}\n\n`)
          .join('');
      begin();
      let result;
      if (name === 'In-task defects') {
        patchState('FIX-1', {
          phase: 'look',
          sessions: [
            ...state('FIX-1').sessions,
            { phase: 'look', attempt: 1, id: null, sessionId: null },
          ],
        });
        report(
          'FIX-1',
          'look.md',
          `looked\n${sections(['In-task defects', 'Side issues', 'Outside git'])}RESULT: OK\n`,
        );
        result = run(['FIX-1', '--done', 'look']);
      } else {
        report(
          'FIX-1',
          'build.md',
          `built\n${sections(['Side issues', 'Outside git'])}RESULT: OK\n`,
        );
        result = run(['FIX-1', '--done', 'build']);
      }

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        `"## ${name}" must hold one line, Recorded or None: record each item with node scripts/task-next.mjs FIX-1 --record ${kind} …, then write Recorded`,
      );
    },
  );

  it('accepts exactly None and Recorded', () => {
    lock();
    expect(record('FIX-1', sideIssue()).status).toBe(0);
    report(
      'FIX-1',
      'build.md',
      'built\n## Side issues\n\nRecorded\n\n## Outside git\n\nNone\n\nRESULT: OK\n',
    );

    expect(run(['FIX-1', '--done', 'build']).status).toBe(0);
  });

  it('accepts a numbered gated heading', () => {
    lock();
    report(
      'FIX-1',
      'requirement-analysis-report.md',
      '# Analysis\n\n## 2. Impact surfaces\n\nsome\n\n## 3. Side issues\n\nNone\n',
    );
    report(
      'FIX-1',
      'build.md',
      'built\n## 5.1 Side issues\n\nNone\n\n## 6) Outside git\n\nNone\n\nRESULT: OK\n',
    );

    expect(run(['FIX-1', '--done', 'build']).status).toBe(0);
  });

  it('blocks Recorded when the phase recorded nothing of that kind', () => {
    lock();
    record('FIX-1', [
      'outside-git',
      'set core.hooksPath',
      '--undo',
      'git config --local --unset core.hooksPath',
    ]);
    report(
      'FIX-1',
      'build.md',
      'built\n## Side issues\n\nRecorded\n\n## Outside git\n\nRecorded\n\nRESULT: OK\n',
    );

    const result = run(['FIX-1', '--done', 'build']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `build.md's "## Side issues" says Recorded, but build recorded no side issue`,
    );
    expect(result.stdout).not.toMatch(/"## Outside git" says Recorded/);
  });

  it("ignores the owner's records for Recorded", () => {
    lock();
    record('FIX-1', sideIssue(), OWNER);
    report(
      'FIX-1',
      'build.md',
      'built\n## Side issues\n\nRecorded\n\n## Outside git\n\nNone\n\nRESULT: OK\n',
    );

    expect(run(['FIX-1', '--done', 'build']).stdout).toContain(
      `build.md's "## Side issues" says Recorded, but build recorded no side issue`,
    );
  });

  it('blocks a look that ends REOPEN with no defect recorded', () => {
    toLook();
    report('FIX-1', 'look.md', `looked\n${LOOK_SECTIONS}RESULT: REOPEN\n`);

    const result = run(['FIX-1', '--done', 'look']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'look blocked: look.md ends REOPEN, but no in-task defect is recorded: record each with node scripts/task-next.mjs FIX-1 --record defect …',
    );
    expect(launches().at(-1)?.[2]).toBe('FIX-1 · look');
  });

  it('blocks a report that repeats a gated heading', () => {
    lock();
    report(
      'FIX-1',
      'build.md',
      `built\n## Side issues\n\nNone\n\n## Verify run 1\n\nclean\n\n${SECTIONS}RESULT: OK\n`,
    );

    expect(run(['FIX-1', '--done', 'build']).stdout).toContain(
      '"## Side issues" appears 2 times in build.md',
    );
  });

  it.each(['requirement-analysis-report.md', 'diagnosis-report.md'])(
    "checks %s's ## Side issues at --done build",
    name => {
      lock();
      report(
        'FIX-1',
        name,
        '# Analysis\n\n## Side issues\n\n| side issue | evidence |\n| --- | --- |\n| lint skips .mjs | package.json:80 |\n',
      );
      report('FIX-1', 'build.md', `built\n${SECTIONS}RESULT: OK\n`);

      const stopped = run(['FIX-1', '--done', 'build']);

      expect(stopped.status).toBe(1);
      expect(stopped.stdout).toContain(
        `${name}'s "## Side issues" must hold one line, Recorded or None`,
      );
      expect(stopped.stdout).toContain(
        `Continue: fix ${name} and run node scripts/task-next.mjs FIX-1 --done build again in the Build session`,
      );

      report('FIX-1', name, '# Analysis\n\n## Side issues\n\nNone\n');
      expect(run(['FIX-1', '--done', 'build']).status).toBe(0);
    },
  );
});

describe('task-next records', () => {
  it("stamps the calling session's phase and attempt", () => {
    toCheck();

    const result = record('FIX-1', sideIssue(), sid('a0000001'));

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1 · recorded S1 \(side issue, check #1\)/,
    );
    expect(findings()).toEqual([
      expect.objectContaining({
        type: 'record',
        id: 'S1',
        kind: 'side-issue',
        text: 'x is stale',
        evidence: 'x.ts:1',
        undo: null,
        phase: 'check',
        attempt: 1,
        by: 'session',
      }),
    ]);
  });

  it('stamps owner when the caller matches no session', () => {
    toCheck();

    const unset = record(
      'FIX-1',
      ['outside-git', 'set x', '--undo', 'unset x'],
      OWNER,
    );
    const unknown = record(
      'FIX-1',
      ['defect', 'off by one', '--evidence', 'a.txt:1'],
      'someone-else',
    );

    expect(unset.stdout).toMatch(/recorded O1 \(change outside git, owner\)/);
    expect(unknown.stdout).toMatch(/recorded D1 \(in-task defect, owner\)/);
    expect(findings().map(line => [line.phase, line.attempt, line.by])).toEqual(
      [
        ['owner', null, 'owner'],
        ['owner', null, 'owner'],
      ],
    );
  });

  it('fills a missing session id from claude agents before stamping', () => {
    toCheck();
    patchState('FIX-1', {
      sessions: state('FIX-1').sessions.map(s =>
        s.id === 'a0000001' ? { ...s, sessionId: null } : s,
      ),
    });

    const result = record('FIX-1', sideIssue(), sid('a0000001'));

    expect(result.stdout).toMatch(/\(side issue, check #1\)/);
    expect(
      state('FIX-1').sessions.find(s => s.id === 'a0000001')?.sessionId,
    ).toBe(sid('a0000001'));
  });

  it('numbers ids per kind', () => {
    begin();

    record('FIX-1', sideIssue('a'));
    record('FIX-1', sideIssue('b'));
    record('FIX-1', ['outside-git', 'c', '--undo', 'u']);
    record('FIX-1', ['defect', 'd', '--evidence', 'e']);

    expect(findings().map(line => line.id)).toEqual(['S1', 'S2', 'O1', 'D1']);
  });

  it('refuses an empty or multi-line text, an unknown kind, and a missing --evidence or --undo (exit 2)', () => {
    begin();

    for (const [args, message] of [
      [sideIssue(''), 'the text must be one non-empty line'],
      [sideIssue('two\nlines'), 'the text must be one non-empty line'],
      [['bug', 'x', '--evidence', 'e'], 'usage: node scripts/task-next.mjs'],
      [['side-issue', 'x'], '--record side-issue needs --evidence "<…>"'],
      [['defect', 'x', '--evidence', ' '], '--record defect needs --evidence'],
      [['outside-git', 'x'], '--record outside-git needs --undo "<…>"'],
      [['side-issue', 'x', '--undo', 'u'], 'usage: node scripts/task-next.mjs'],
    ] as [string[], string][]) {
      const result = record('FIX-1', args);
      expect({ args, status: result.status }).toEqual({ args, status: 2 });
      expect(result.stderr).toContain(message);
    }
    expect(findings()).toEqual([]);
  });

  it('refuses a run with no state or a finished one (exit 1)', () => {
    const none = record('FIX-1', sideIssue());
    begin();
    patchState('FIX-1', { status: 'cleaned' });
    const finished = record('FIX-1', sideIssue());

    expect(none.status).toBe(1);
    expect(none.stdout).toMatch(
      /FIX-1 · no run: a Build runs node scripts\/task-next\.mjs FIX-1 --begin first/,
    );
    expect(finished.status).toBe(1);
    expect(finished.stdout).toMatch(/holds a finished run \(cleaned\)/);
    expect(findings()).toEqual([]);
  });

  it('returns the existing id for an exact repeat', () => {
    begin();
    record('FIX-1', sideIssue());

    const repeat = record('FIX-1', sideIssue());

    expect(repeat.status).toBe(0);
    expect(repeat.stdout).toMatch(/FIX-1 · already recorded as S1/);
    expect(findings()).toHaveLength(1);
  });

  it('exits 2 naming the line when findings.jsonl holds an unreadable line', () => {
    begin();
    record('FIX-1', sideIssue());
    writeFileSync(
      taskFile('FIX-1', 'findings.jsonl'),
      `${readFileSync(taskFile('FIX-1', 'findings.jsonl'), 'utf8')}{\n`,
    );

    for (const result of [
      run(['FIX-1', '--findings']),
      record('FIX-1', sideIssue('y')),
    ]) {
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(
        /doc-temp\/tasks\/FIX-1\/findings\.jsonl line 2 is unreadable: /,
      );
    }
  });

  it('exits 2 when the records lock stays taken', () => {
    begin();
    writeFileSync(taskFile('FIX-1', 'findings.jsonl.lock'), '');

    const result = record('FIX-1', sideIssue());

    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe(
      'doc-temp/tasks/FIX-1/findings.jsonl.lock is held; if no task-next.mjs command is running, delete it and run the same command again',
    );
    expect(findings()).toEqual([]);
  });
});

describe('task-next answers', () => {
  const backlog = (text: string) =>
    writeFileSync(join(repo, 'doc-temp', 'pet-task-backlog.md'), text);
  const MARKED =
    "### FIX-1 — one\n\n### FIX-2 — two ✅ DONE (abc1234)\n\n### FIX-3 — three ✅ CLOSED (won't fix)\n\n### FIX-4 — four ⏸ HELD (with G1)\n\n### FIX-5 — five\n";
  const answers = () => findings().filter(line => line.type === 'answer');

  it('accepts covered for an open or ⏸ HELD entry and refuses it for a ✅ DONE or ✅ CLOSED one, naming why', () => {
    backlog(MARKED);
    begin();
    for (const n of [1, 2, 3, 4]) {
      record('FIX-1', sideIssue(`issue ${n}`, `f.ts:${n}`));
    }

    expect(answer('FIX-1', ['S1', 'covered', 'FIX-5']).stdout).toMatch(
      /FIX-1 · S1: covered FIX-5/,
    );
    expect(answer('FIX-1', ['S2', 'covered', 'fix-4']).stdout).toMatch(
      /FIX-1 · S2: covered FIX-4/,
    );
    for (const [args, reason] of [
      [
        ['S3', 'covered', 'FIX-2'],
        'S3: FIX-2 is ✅ DONE, so the problem is back: leave S3 unanswered; nothing recorded',
      ],
      [
        ['S4', 'covered', 'FIX-3'],
        'S4: FIX-3 is ✅ CLOSED: answer closed FIX-3; nothing recorded',
      ],
      [
        ['S4', 'covered', 'FIX-9'],
        'S4: no FIX-9 in the backlog; nothing recorded',
      ],
    ]) {
      const result = answer('FIX-1', args as string[]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`FIX-1 · ${reason}`);
    }
    expect(answers()).toHaveLength(2);
  });

  it('accepts closed only for a ✅ CLOSED entry', () => {
    backlog(MARKED);
    begin();
    record('FIX-1', sideIssue());

    const open = answer('FIX-1', ['S1', 'closed', 'FIX-5']);
    const closed = answer('FIX-1', ['S1', 'closed', 'FIX-3']);

    expect(open.status).toBe(1);
    expect(open.stdout).toContain(
      "FIX-1 · S1: FIX-5 isn't ✅ CLOSED: answer covered FIX-5; nothing recorded",
    );
    expect(closed.status).toBe(0);
    expect(answers()).toEqual([
      expect.objectContaining({ value: 'closed', fix: 'FIX-3' }),
    ]);
  });

  it('refuses filed and cites for a missing heading', () => {
    backlog(MARKED);
    begin();
    record('FIX-1', sideIssue());

    for (const value of ['filed', 'cites']) {
      const result = answer('FIX-1', ['S1', value, 'FIX-9']);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        'FIX-1 · S1: no FIX-9 in the backlog; nothing recorded',
      );
    }
    expect(answer('FIX-1', ['S1', 'cites', 'FIX-2']).status).toBe(0);
    expect(answer('FIX-1', ['S1', 'filed', 'FIX-5']).status).toBe(0);
  });

  it('noted appends one noted-log row with the id, and a second noted appends none', () => {
    begin();
    record('FIX-1', sideIssue());

    const first = answer('FIX-1', ['S1', 'noted']);
    const second = answer('FIX-1', ['S1', 'noted']);

    expect(first.stdout).toMatch(
      /FIX-1 · S1: noted\n\d\d:\d\d FIX-1 · logged S1 to doc-temp\/tasks\/side-issues-noted\.md/,
    );
    expect(noted()).toMatch(
      /^# Noted side issues\n\n.+\n\n\| date \| task \| phase \| status \| side issue \| evidence \|\n\| --- \| --- \| --- \| --- \| --- \| --- \|\n\| [\d-]+ \| FIX-1 \| build \| noted \| x is stale \(S1\) \| x\.ts:1 \|\n$/,
    );
    expect(second.status).toBe(0);
    expect(second.stdout).not.toMatch(/logged/);
    expect(noted().match(/x is stale/g)).toHaveLength(1);
  });

  it("refuses noted when the noted log's header row is missing, writing nothing", () => {
    begin();
    record('FIX-1', sideIssue());
    writeFileSync(notedPath(), '# Noted side issues\n\nhand-edited\n');

    const result = answer('FIX-1', ['S1', 'noted']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'doc-temp/tasks/side-issues-noted.md has no "| date | task | phase | status | side issue | evidence |" row; restore it, then run the same command again',
    );
    expect(noted()).toBe('# Noted side issues\n\nhand-edited\n');
    expect(answers()).toEqual([]);
  });

  it("same needs another record of the same kind that isn't answered same", () => {
    begin();
    record('FIX-1', sideIssue('a'));
    record('FIX-1', sideIssue('b'));
    record('FIX-1', sideIssue('c'));
    record('FIX-1', ['defect', 'd', '--evidence', 'e']);

    for (const other of ['S1', 'D1', 'S9']) {
      expect(answer('FIX-1', ['S1', 'same', other]).stdout).toContain(
        'FIX-1 · S1: same needs another record of the same kind; nothing recorded',
      );
    }
    expect(answer('FIX-1', ['S2', 'same', 'S1']).stdout).toMatch(
      /FIX-1 · S2: same S1/,
    );
    expect(answer('FIX-1', ['S3', 'same', 'S2']).stdout).toContain(
      'FIX-1 · S3: S2 is answered same S1: answer same S1; nothing recorded',
    );
    expect(answer('FIX-1', ['S3', 'same', 'S1']).status).toBe(0);
  });

  it('fixed is accepted from the running Check after it changed a file', () => {
    toCheck();
    record('FIX-1', sideIssue());
    writeFileSync(join(repo, 'a.txt'), 'fixed\n');

    const result = answer(
      'FIX-1',
      ['S1', 'fixed', 'the import reads x'],
      sid('a0000001'),
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/FIX-1 · S1: fixed/);
    expect(answers()).toEqual([
      expect.objectContaining({
        value: 'fixed',
        note: 'the import reads x',
        phase: 'check',
        attempt: 1,
        by: 'session',
      }),
    ]);
  });

  it('fixed is refused from Close, from the look, from a Check that changed nothing, and from an earlier Check', () => {
    toCheck();
    record('FIX-1', sideIssue());
    const fixed = (session: string) =>
      answer('FIX-1', ['S1', 'fixed', 'x'], sid(session));

    expect(fixed('a0000001').stdout).toContain(
      'FIX-1 · S1: fixed needs a change: this Check has changed no file since it started; nothing recorded',
    );
    expect(failCheck('FIX-1', 1).status).toBe(0);
    const earlier = fixed('a0000001');
    expect(run(['FIX-1', '--unchanged']).status).toBe(0);
    report('FIX-1', 'check-2.md', `clean\n${SECTIONS}RESULT: PASSED\n`);
    expect(run(['FIX-1', '--done', 'check']).status).toBe(0);
    const look = fixed('a0000003');
    report('FIX-1', 'look.md', `looked\n${LOOK_SECTIONS}RESULT: OK\n`);
    expect(run(['FIX-1', '--done', 'look']).status).toBe(0);
    const close = fixed('a0000004');

    for (const result of [earlier, look, close]) {
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        'FIX-1 · S1: only the running Check or you can answer fixed; nothing recorded',
      );
    }
    expect(answers()).toEqual([]);
  });

  it('not-a-defect from a Check needs a note starting "yours: ", and only defects take it', () => {
    toLook();
    record(
      'FIX-1',
      ['defect', 'off by one', '--evidence', 'a.txt:1'],
      sid('a0000002'),
    );
    record('FIX-1', sideIssue(), sid('a0000002'));
    report(
      'FIX-1',
      'look.md',
      '## In-task defects\n\nRecorded\n\n## Side issues\n\nRecorded\n\n## Outside git\n\nNone\n\nRESULT: REOPEN\n',
    );
    expect(run(['FIX-1', '--done', 'look']).status).toBe(0);
    const check = sid('a0000003');

    expect(
      answer('FIX-1', ['D1', 'not-a-defect', 'it is intended'], check).stdout,
    ).toContain(
      `FIX-1 · D1: a Check's not-a-defect note starts "yours: " with the owner's answer; nothing recorded`,
    );
    expect(
      answer('FIX-1', ['S1', 'not-a-defect', 'yours: keep it'], check).stdout,
    ).toContain(
      'FIX-1 · S1: not-a-defect answers an in-task defect; nothing recorded',
    );
    expect(
      answer('FIX-1', ['D1', 'not-a-defect', 'yours: keep the rounding'], check)
        .status,
    ).toBe(0);
    expect(answers()).toEqual([
      expect.objectContaining({
        id: 'D1',
        value: 'not-a-defect',
        note: 'yours: keep the rounding',
      }),
    ]);
  });

  it('refuses any answer to an outside-git record and to an unknown id', () => {
    begin();
    record('FIX-1', ['outside-git', 'set x', '--undo', 'unset x']);

    expect(answer('FIX-1', ['O1', 'noted']).stdout).toContain(
      'FIX-1 · O1: outside-git records take no answer; nothing recorded',
    );
    expect(answer('FIX-1', ['S7', 'noted']).stdout).toContain(
      'FIX-1 · S7: no record S7; nothing recorded',
    );
    expect(answers()).toEqual([]);
  });

  it("refuses a Build's or a Check's answer that only Close or the owner gives", () => {
    toCheck();
    record('FIX-1', sideIssue());

    for (const session of ['typed-session', sid('a0000001')]) {
      expect(
        answer('FIX-1', ['S1', 'covered', 'FIX-2'], session).stdout,
      ).toContain(
        'FIX-1 · S1: only Close or you can answer covered; nothing recorded',
      );
    }
    expect(answers()).toEqual([]);
  });

  it('the last answer to a record wins', () => {
    begin();
    record('FIX-1', sideIssue());
    answer('FIX-1', ['S1', 'noted']);

    answer('FIX-1', ['S1', 'covered', 'FIX-2']);

    expect(run(['FIX-1', '--findings']).stdout).toContain(
      '| S1 | build | x is stale | x.ts:1 | covered FIX-2 (owner) |',
    );
  });
});

describe('task-next --findings', () => {
  it('prints the summary line and one table per kind, escaping pipes', () => {
    toCheck();
    record('FIX-1', sideIssue('grep x | wc -l prints 0', 'scripts/a.mjs:3'));
    record(
      'FIX-1',
      sideIssue('README names the old flag', 'README.md:12'),
      sid('a0000001'),
    );
    record('FIX-1', [
      'outside-git',
      'pushed test.csv',
      '--undo',
      'adb shell rm /sdcard/test.csv',
    ]);
    answer('FIX-1', ['S2', 'covered', 'FIX-2']);

    const result = run(['FIX-1', '--findings']);

    expect(result.stdout).toBe(
      [
        'FIX-1 · 3 records: 2 side issues (1 unanswered), 1 change outside git, 0 in-task defects (0 open)',
        '',
        '| id | phase | side issue | evidence | answer |',
        '| --- | --- | --- | --- | --- |',
        '| S1 | build | grep x \\| wc -l prints 0 | scripts/a.mjs:3 | — |',
        '| S2 | check #1 | README names the old flag | README.md:12 | covered FIX-2 (owner) |',
        '',
        '| id | phase | change outside git | undo |',
        '| --- | --- | --- | --- |',
        '| O1 | build | pushed test.csv | adb shell rm /sdcard/test.csv |',
        '',
      ].join('\n'),
    );
  });

  it('prints no records without a file', () => {
    expect(run(['FIX-1', '--findings']).stdout).toBe('FIX-1 · no records\n');
  });
});

describe('task-next continuing a stopped phase', () => {
  it('a Build stopped by build.md hands off to check #1 when its session fixes the report and runs --done build again', () => {
    lock();
    report(
      'FIX-1',
      'build.md',
      `built\n${SECTIONS}the emulator did not boot\nRESULT: BLOCKED\n`,
    );

    const stopped = run(['FIX-1', '--done', 'build']);

    expect(stopped.status).toBe(1);
    expect(stopped.stdout).toMatch(
      /build blocked: the emulator did not boot\. Continue: fix build\.md and run node scripts\/task-next\.mjs FIX-1 --done build again in the Build session$/m,
    );
    expect(state('FIX-1').status).toBe('stopped');

    report('FIX-1', 'build.md', `built\n${SECTIONS}RESULT: OK\n`);
    const resumed = run(['FIX-1', '--done', 'build']);

    expect(resumed.status).toBe(0);
    expect(resumed.stdout).toMatch(/build OK → check #1 started \(a0000001\)/);
  });

  it('a Check stopped by a section problem continues with --done check', () => {
    toCheck();
    report(
      'FIX-1',
      'check-1.md',
      'found more\n## Side issues\n\n- x is stale\n\n## Outside git\n\nNone\n\nRESULT: FIXED\n',
    );
    expect(run(['FIX-1', '--done', 'check']).status).toBe(1);

    report('FIX-1', 'check-1.md', `found more\n${SECTIONS}RESULT: FIXED\n`);
    const resumed = run(['FIX-1', '--done', 'check']);

    expect(resumed.status).toBe(0);
    expect(resumed.stdout).toMatch(/check #1 FIXED → check #2 started/);
  });

  it('refuses --done from an earlier session of the same phase', () => {
    toCheck();
    expect(failCheck('FIX-1', 1).status).toBe(0);
    report('FIX-1', 'check-2.md', `found more\n${SECTIONS}RESULT: FIXED\n`);
    const before = launches().length;

    const result = run(['FIX-1', '--done', 'check'], {
      CLAUDE_CODE_SESSION_ID: sid('a0000001'),
    });

    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe(
      'FIX-1 · this session is check #1, but the run is at check #2; nothing done',
    );
    expect(launches()).toHaveLength(before);
    expect(state('FIX-1')).toMatchObject({ attempt: 2, status: 'running' });
  });

  it('names the --done route in a stop caused by the report', () => {
    toCheck();
    report(
      'FIX-1',
      'check-1.md',
      `stuck\n${SECTIONS}the emulator did not boot\nRESULT: BLOCKED\n`,
    );

    expect(run(['FIX-1', '--done', 'check']).stdout).toContain(
      'check #1 blocked: the emulator did not boot. Continue: fix check-1.md and run node scripts/task-next.mjs FIX-1 --done check again in that session (claude attach a0000001), or start a new one with node scripts/task-next.mjs FIX-1 --from check',
    );
  });
});

describe('task-next defects', () => {
  it('stops a PASSED Check that leaves a defect open, and sets verifiedHash on a PASSED one', () => {
    toCheck();
    record('FIX-1', ['defect', 'off by one', '--evidence', 'a.txt:1'], OWNER);
    expect(run(['FIX-1', '--unchanged']).status).toBe(0);
    report('FIX-1', 'check-1.md', `clean\n${SECTIONS}RESULT: PASSED\n`);

    const stopped = run(['FIX-1', '--done', 'check']);

    expect(stopped.status).toBe(1);
    expect(stopped.stdout).toContain(
      'check #1 passed with D1 open: fix it and answer fixed, or ask the owner and answer not-a-defect. Continue: fix check-1.md and run node scripts/task-next.mjs FIX-1 --done check again in that session (claude attach a0000001)',
    );
    expect(state('FIX-1').verifiedHash).toBeUndefined();

    expect(
      answer('FIX-1', ['D1', 'not-a-defect', 'yours: keep it'], sid('a0000001'))
        .status,
    ).toBe(0);
    const passed = run(['FIX-1', '--done', 'check']);

    expect(passed.stdout).toMatch(/check #1 PASSED → look started/);
    expect(state('FIX-1').verifiedHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hands a Check that fixed a defect after its PASSED stop to a new Check', () => {
    toCheck();
    record('FIX-1', ['defect', 'off by one', '--evidence', 'a.txt:1'], OWNER);
    expect(run(['FIX-1', '--unchanged']).status).toBe(0);
    report('FIX-1', 'check-1.md', `clean\n${SECTIONS}RESULT: PASSED\n`);
    expect(run(['FIX-1', '--done', 'check']).status).toBe(1);
    writeFileSync(join(repo, 'a.txt'), 'counts from 0\n');

    expect(
      answer('FIX-1', ['D1', 'fixed', 'counts from 0'], sid('a0000001')).status,
    ).toBe(0);
    const result = run(['FIX-1', '--done', 'check']);

    expect(result.stdout).toMatch(/check #1 FIXED → check #2 started/);
  });

  it('stops Close while a defect is open', () => {
    toClose();
    record('FIX-1', ['defect', 'off by one', '--evidence', 'a.txt:1'], OWNER);
    report('FIX-1', 'close.md', closeReport());

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'in-task defect D1 is open. Continue: node scripts/task-next.mjs FIX-1 --from check, so a Check fixes it',
    );
    expect(existsSync(taskFile('FIX-1', 'commit-message.txt'))).toBe(false);
  });

  it("a re-run look keeps the earlier look's defects and numbers itself look #2", () => {
    toLook();
    record(
      'FIX-1',
      ['defect', 'off by one', '--evidence', 'a.txt:1'],
      sid('a0000002'),
    );
    report(
      'FIX-1',
      'look.md',
      `## In-task defects\n\nRecorded\n\n${SECTIONS}the emulator did not boot\nRESULT: BLOCKED\n`,
    );
    expect(run(['FIX-1', '--done', 'look']).status).toBe(1);

    const rerun = run(['FIX-1', '--from', 'look']);

    expect(rerun.stdout).toMatch(/FIX-1 · look #2 started \(a0000003\)/);
    expect(launches().at(-1)?.[2]).toBe('FIX-1 · look');
    expect(state('FIX-1')).toMatchObject({ phase: 'look', attempt: 2 });
    expect(run(['FIX-1', '--findings']).stdout).toContain(
      '| D1 | look | off by one | a.txt:1 | — |',
    );
  });
});

describe('task-next --from guards', () => {
  it("--from close refuses until a Check passed over the current change, and accepts the stopped Close's own tree", () => {
    toClose();
    writeFileSync(join(repo, 'a.txt'), 'swept\n');
    report('FIX-1', 'close.md', 'A late finding.\nRESULT: BLOCKED\n');
    expect(run(['FIX-1', '--done', 'close']).status).toBe(1);
    writeFileSync(join(repo, 'a.txt'), 'edited after the stop\n');

    const refused = run(['FIX-1', '--from', 'close']);

    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain(
      "FIX-1 · the change isn't what the last passing Check verified; run node scripts/task-next.mjs FIX-1 --from check",
    );

    writeFileSync(join(repo, 'a.txt'), 'swept\n');
    expect(run(['FIX-1', '--from', 'close']).status).toBe(0);
    expect(launches().at(-1)?.[5]).toBe('/task-close FIX-1');
  });

  it('--from close accepts the tree the last passing Check verified', () => {
    toClose();
    report('FIX-1', 'close.md', 'A late finding.\nRESULT: BLOCKED\n');
    writeFileSync(join(repo, 'a.txt'), 'swept\n');
    expect(run(['FIX-1', '--done', 'close']).status).toBe(1);
    writeFileSync(join(repo, 'a.txt'), 'v1\n');

    expect(run(['FIX-1', '--from', 'close']).status).toBe(0);
  });

  it('--from close refuses while a defect is open', () => {
    toClose();
    report('FIX-1', 'close.md', 'A late finding.\nRESULT: BLOCKED\n');
    expect(run(['FIX-1', '--done', 'close']).status).toBe(1);
    record('FIX-1', ['defect', 'off by one', '--evidence', 'a.txt:1'], OWNER);

    const result = run(['FIX-1', '--from', 'close']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'FIX-1 · in-task defect D1 is open; run node scripts/task-next.mjs FIX-1 --from check',
    );
  });

  it('--from refuses a malformed section, naming it', () => {
    toCheck();
    report(
      'FIX-1',
      'check-1.md',
      'stuck\n## Side issues\n\n- x is stale\n\n## Outside git\n\nNone\n\nthe emulator did not boot\nRESULT: BLOCKED\n',
    );
    expect(run(['FIX-1', '--done', 'check']).status).toBe(1);
    const before = launches().length;

    const result = run(['FIX-1', '--from', 'check']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `FIX-1 · check-1.md's "## Side issues" must hold one line, Recorded or None: record each item with node scripts/task-next.mjs FIX-1 --record side-issue …, then write Recorded; fix the report, then run the same command again`,
    );
    expect(launches()).toHaveLength(before);
  });

  it('--from refuses while the current session is busy in a running run', () => {
    toCheck();

    const busy = run(['FIX-1', '--from', 'check']);

    expect(busy.status).toBe(1);
    expect(busy.stdout).toContain(
      'FIX-1 · check #1 is still running (claude attach a0000001); let it finish, or stop it with claude stop a0000001, then run the same command again',
    );
    expect(launches()).toHaveLength(1);

    setAgent('a0000001', { state: 'blocked', status: 'idle' });
    expect(run(['FIX-1', '--from', 'check']).status).toBe(0);
  });

  it('--done look and --from look stop a look that moved HEAD or changed git config', () => {
    toLook();
    report('FIX-1', 'look.md', `looked\n${LOOK_SECTIONS}RESULT: OK\n`);
    git('config', '--local', 'pet.look', 'yes');

    const config = run(['FIX-1', '--done', 'look']);
    git('config', '--local', '--unset', 'pet.look');
    git('commit', '-q', '--allow-empty', '-m', 'by the look');
    const head = run(['FIX-1', '--done', 'look']);
    const from = run(['FIX-1', '--from', 'look']);

    expect(config.stdout).toMatch(
      /the look changed git config; it must only report\. Continue: revert its edits and run node scripts\/task-next\.mjs FIX-1 --from look/,
    );
    expect(head.stdout).toMatch(/the look moved HEAD; it must only report\./);
    expect(from.status).toBe(1);
    expect(from.stdout).toContain(
      'FIX-1 · HEAD moved since the look started; revert its edits and run node scripts/task-next.mjs FIX-1 --from look',
    );
  });
});

describe('task-next ending a run', () => {
  const holdArchive = () => {
    const archive = join(repo, 'doc-temp', 'tasks', '_archive');
    mkdirSync(archive, { recursive: true });
    chmodSync(archive, 0o555);
    const held = openSync(taskFile('FIX-1', 'build.md'), 'r');
    return () => {
      closeSync(held);
      chmodSync(archive, 0o755);
    };
  };

  it('logs unanswered side issues as unreviewed once, even when the command runs twice', () => {
    toCheck();
    record('FIX-1', sideIssue());
    const release = holdArchive();

    const first = run(['FIX-1', '--discard']);
    release();
    const second = run(['FIX-1', '--discard']);

    expect(first.status).toBe(1);
    expect(first.stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: x is stale \(S1\)/,
    );
    expect(second.status).toBe(0);
    expect(second.stdout).not.toMatch(/logged/);
    expect(noted().match(/x is stale \(S1\)/g)).toHaveLength(1);
  });

  it('logs a malformed ## Side issues as one unreviewed row cut at 300 characters, and prints a malformed ## Outside git', () => {
    toCheck();
    report(
      'FIX-1',
      'build.md',
      `built\n## Side issues\n\n${'x'.repeat(400)}\n\n## Outside git\n\nAppended a line to memory/x.md; undo by deleting it.\n\nRESULT: OK\n`,
    );

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(0);
    expect(noted()).toContain(
      `| FIX-1 | build | unreviewed | build.md "## Side issues" held: ${'x'.repeat(300)}… (full text in build.md, archived with the run) | build.md, archived with the run |`,
    );
    expect(result.stdout).toContain(
      'FIX-1 · build.md "## Outside git" held: Appended a line to memory/x.md; undo by deleting it.',
    );
  });

  it('logs a report without ## Side issues as one row naming it', () => {
    toCheck();
    report('FIX-1', 'check-1.md', 'emulator down\nRESULT: BLOCKED\n');

    expect(run(['FIX-1', '--discard']).status).toBe(0);

    expect(noted()).toContain(
      '| FIX-1 | check #1 | unreviewed | check-1.md has no "## Side issues" section; read it for side issues | check-1.md, archived with the run |',
    );
  });

  it.each(['--discard', '--clean'])(
    '%s prints outside-git records with their undo, and open defects',
    option => {
      toCheck();
      record('FIX-1', [
        'outside-git',
        'pushed test.csv to /sdcard/Download',
        '--undo',
        'adb shell rm /sdcard/Download/test.csv',
      ]);
      record('FIX-1', ['defect', 'off by one', '--evidence', 'a.txt:1'], OWNER);

      const result = run(['FIX-1', option]);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'FIX-1 · build: pushed test.csv to /sdcard/Download (undo: adb shell rm /sdcard/Download/test.csv)',
      );
      expect(result.stdout).toContain(
        'FIX-1 · open in-task defect D1 (owner): off by one',
      );
    },
  );

  it("archives a folder without state under its oldest file's date", () => {
    report(
      'FIX-1',
      'requirement-analysis-report.md',
      '# Analysis\n\n## Side issues\n\nNone\n',
    );
    const old = new Date(2026, 0, 15, 12);
    utimesSync(taskFile('FIX-1', 'requirement-analysis-report.md'), old, old);

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1 · discarded; its reports are in doc-temp\/tasks\/_archive\/FIX-1-2026-01-15\//,
    );
    expect(
      JSON.parse(
        readFileSync(join(archived('FIX-1-2026-01-15'), 'state.json'), 'utf8'),
      ),
    ).toMatchObject({ abandoned: true, status: 'discarded' });
  });

  it("removes a session named for the task that the state doesn't list", () => {
    toCheck();
    setAgents([...agents(), leftover('FIX-1 · close')]);

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(0);
    expect(calls()).toContainEqual(['rm', 'b0000001']);
    expect(result.stdout).toMatch(/FIX-1 · removed check #1, close/);
  });

  it('exits 1 on a second --clean while a named session is still listed', () => {
    toCheck();

    const first = run(['FIX-1', '--clean'], { STUB_RM_FAIL: 'a0000001' });
    const second = run(['FIX-1', '--clean'], { STUB_RM_FAIL: 'a0000001' });

    expect(first.status).toBe(1);
    expect(second.status).toBe(1);
    expect(second.stdout).toMatch(/could not remove check #1 \(a0000001\)/);
    expect(second.stdout).toMatch(/FIX-1 · no task folder$/m);
  });

  it('exits 2 with nothing to clean, stopping no device', () => {
    for (const option of ['--clean', '--discard']) {
      const result = run(['FIX-2', option]);
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(
        'FIX-2 · nothing to clean: no doc-temp/tasks/FIX-2/ and no session named "FIX-2 · …"',
      );
    }
    expect(devicesCalls()).toEqual([]);
  });

  it('removes the named sessions of a task with no folder', () => {
    setAgents([leftover('FIX-2 · close')]);

    const result = run(['FIX-2', '--discard']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/FIX-2 · no task folder; removed close/);
    expect(devicesCalls()).toEqual([]);
  });

  it('leaves the devices running while another task is in progress', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);
    patchState('FIX-1', { status: 'awaiting commit' });
    expect(run(['FIX-2', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--clean']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1 · devices: left running for FIX-2 \(in progress\)/,
    );
    expect(devicesCalls()).toEqual([]);
  });

  it('refuses after removal when removing a session changed the tree', () => {
    toCheck();

    const result = run(['FIX-1', '--discard'], {
      STUB_RM_WRITE: join(repo, 'stray.txt'),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/the repo isn't back where the run started/);
    expect(result.stdout).toMatch(/uncommitted: stray\.txt/);
    expect(calls()).toContainEqual(['rm', 'a0000001']);
    expect(state('FIX-1').status).toBe('running');
  });

  it("--clean logs a run's unanswered records", () => {
    toCheck();
    record('FIX-1', sideIssue());

    const result = run(['FIX-1', '--clean']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: x is stale \(S1\)/,
    );
    expect(noted()).toContain(
      '| FIX-1 | build | unreviewed | x is stale (S1) | x.ts:1 |',
    );
  });

  it('--clean prints config drift, new ignored paths, a changed backlog, new refs, stash entries, hooks and memory changes', () => {
    const memory = join(stubDir, 'memory');
    mkdirSync(memory);
    writeFileSync(join(memory, 'a.md'), 'one\n');
    writeFileSync(join(memory, 'gone.md'), 'x\n');
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '/scratch/\n');
    toCheck();
    git('config', '--local', 'pet.drift', 'yes');
    mkdirSync(join(repo, 'scratch'));
    writeFileSync(join(repo, 'scratch', 'out.txt'), 'x');
    writeFileSync(
      join(repo, 'doc-temp', 'pet-task-backlog.md'),
      '### FIX-1 — one\n\n### FIX-2 — two\n\n### FIX-3 — filed\n',
    );
    git('branch', 'side');
    writeFileSync(join(repo, 'a.txt'), 'stashed\n');
    git('stash', 'push', '-q');
    writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
    writeFileSync(join(memory, 'a.md'), 'two\n');
    writeFileSync(join(memory, 'b.md'), 'new\n');
    rmSync(join(memory, 'gone.md'));

    const result = run(['FIX-1', '--clean']);

    expect(result.status).toBe(0);
    for (const line of [
      /git config: pet\.drift was added; undo: git config --local --unset-all pet\.drift/,
      /new ignored paths since the start: scratch\//,
      /the backlog changed since the run started \(0 side issues filed by this run\); compare with doc-temp\/tasks\/_archive\/FIX-1-[\d-]+\/backlog-at-start\.md/,
      /new refs since the start: refs\/heads\/side/,
      /stash entries since the start: 0 → 1/,
      /\.git\/hooks changed since the start: added pre-push/,
      /Claude Code memory changed since the start: added b\.md; changed a\.md; removed gone\.md \(in .+memory\)/,
    ]) {
      expect(result.stdout).toMatch(line);
    }
    expect(result.stdout).not.toMatch(/commits since the start/);
  });

  it('--discard refuses a skip-worktree or assume-unchanged file, and --clean prints it with its undo', () => {
    toCheck();
    writeFileSync(join(repo, 'a.txt'), 'v2\n');
    git('update-index', '--skip-worktree', 'a.txt');

    const discard = run(['FIX-1', '--discard']);
    git('update-index', '--no-skip-worktree', 'a.txt');
    git('update-index', '--assume-unchanged', 'a.txt');
    const clean = run(['FIX-1', '--clean']);

    expect(discard.status).toBe(1);
    expect(discard.stdout).toContain(
      'hidden from git status: a.txt (skip-worktree); undo: git update-index --no-skip-worktree a.txt',
    );
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain(
      'FIX-1 · hidden from git status: a.txt (assume-unchanged); undo: git update-index --no-assume-unchanged a.txt',
    );
  });

  it('an older state prints one "not recorded at the start" line', () => {
    toCheck();
    const { head, config, ignored, backlogHash, at } = baseline();
    patchState('FIX-1', {
      baseline: { head, config, ignored, backlogHash, at },
    });

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(0);
    expect(
      result.stdout.match(
        /not recorded at the start: refs, stash, hooks, memory/g,
      ),
    ).toHaveLength(1);
  });

  it("refuses when the noted log's header row is missing, before changing anything", () => {
    toCheck();
    record('FIX-1', sideIssue());
    writeFileSync(notedPath(), '# Noted side issues\n');

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'doc-temp/tasks/side-issues-noted.md has no "| date | task | phase | status | side issue | evidence |" row; restore it, then run the same command again',
    );
    expect(calls().filter(call => call[0] === 'rm')).toEqual([]);
    expect(state('FIX-1').status).toBe('running');
    expect(noted()).toBe('# Noted side issues\n');
  });
});

describe('task-next awaiting-commit summary', () => {
  it('counts side issues from the records, new ones, plan changes and outside-git changes', () => {
    toClose();
    for (const text of ['a', 'b', 'c', 'd']) {
      record('FIX-1', sideIssue(text));
    }
    record('FIX-1', ['outside-git', 'set x', '--undo', 'unset x']);
    answer('FIX-1', ['S2', 'covered', 'FIX-2']);
    answer('FIX-1', ['S3', 'fixed', 'the owner fixed it']);
    answer('FIX-1', ['S4', 'same', 'S1']);
    report(
      'FIX-1',
      'close.md',
      [
        CLOSE_HEAD,
        '## Decisions taken for you',
        '',
        '| phase | question | kind | choice | why |',
        '| --- | --- | --- | --- | --- |',
        '| check #1 | Plan change: split the parser? | routine | split | in scope |',
        '| build | Which seam? | routine | `a \\| b` | as before |',
        '| build | Add a changelog entry? | changelog entries | yours: no | tooling |',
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
    expect(state('FIX-1').summary).toEqual({
      decisions: 2,
      planChanges: 1,
      sideIssues: 2,
      newSideIssues: 1,
      outsideGit: 1,
    });
  });

  it('says no side issues found when there are none', () => {
    expect(closeAwaiting().stdout).toMatch(
      /Review the decisions in close\.md\. No side issues found\. Devices: /,
    );
  });

  it('says none new when every side issue is answered', () => {
    toClose();
    record('FIX-1', sideIssue('b'));
    record('FIX-1', sideIssue('c'));
    answer('FIX-1', ['S1', 'covered', 'FIX-2']);
    answer('FIX-1', ['S2', 'noted']);
    report('FIX-1', 'close.md', closeReport('A subject'));

    expect(run(['FIX-1', '--done', 'close']).stdout).toMatch(
      /2 side issues found, none new\. Devices: /,
    );
  });
});

describe('task-next starting point', () => {
  it('records the starting point at --begin and the starting commit at --lock, once', () => {
    begin();
    const begun = baseline();

    expect(run(['FIX-1', '--lock']).status).toBe(0);
    const locked = baseline();

    expect(begun.head).toBeUndefined();
    expect(locked).toEqual({ ...begun, head: git('rev-parse', 'HEAD').trim() });
    expect(begun.ignored).toContain('doc-temp/');
    expect(readFileSync(taskFile('FIX-1', 'backlog-at-start.md'), 'utf8')).toBe(
      readFileSync(join(repo, 'doc-temp', 'pet-task-backlog.md'), 'utf8'),
    );

    writeFileSync(
      join(repo, 'doc-temp', 'pet-task-backlog.md'),
      '### FIX-1 — one\n\n### FIX-2 — two\n\n### FIX-3 — three\n',
    );
    git('commit', '-q', '--allow-empty', '-m', 'later');
    expect(run(['FIX-1', '--lock']).status).toBe(0);
    expect(run(['FIX-1', '--begin']).status).toBe(0);
    expect(baseline()).toEqual(locked);
  });

  it("leaves VS Code's merge-base keys out of the config snapshot", () => {
    git('config', 'branch.main.vscode-merge-base', 'origin/main');

    begin();

    expect(baseline().config.join('\n')).not.toMatch(/vscode-merge-base/);
  });
});

describe('task-next --discard', () => {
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

  it('refuses while a side issue is unanswered after Close handed off, and prints every failing reason together', () => {
    toClose();
    record('FIX-1', sideIssue());
    report('FIX-1', 'close.md', closeReport());
    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);
    writeFileSync(join(repo, 'a.txt'), 'not reverted\n');

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'FIX-1 · 1 side issue unanswered after Close: S1 x is stale. Answer them in Close (claude attach a0000003), or with node scripts/task-next.mjs FIX-1 --answer S1 noted',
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

  it('checks only the working tree for a run with no starting commit', () => {
    expect(run(['FIX-1', '--start']).status).toBe(0);

    const result = run(['FIX-1', '--discard']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /FIX-1 · no starting commit recorded; checked the working tree only/,
    );
  });

  it('logs unanswered side-issue records as unreviewed when a run that stopped before Close is discarded', () => {
    toCheck();
    record('FIX-1', sideIssue());
    record('FIX-1', sideIssue('y leaks', 'y.ts:9'), sid('a0000001'));
    writeFileSync(join(repo, 'a.txt'), 'fixed\n');
    expect(
      answer('FIX-1', ['S1', 'fixed', 'x is fresh'], sid('a0000001')).status,
    ).toBe(0);
    writeFileSync(join(repo, 'a.txt'), 'v1\n');

    const result = run(['FIX-1', '--discard']);

    expect(result.stdout).toMatch(
      /logged 1 side issue as unreviewed in doc-temp\/tasks\/side-issues-noted\.md: y leaks \(S2\)/,
    );
    expect(noted()).toMatch(
      /^# Noted side issues\n\n.+\n\n\| date \| task \| phase \| status \| side issue \| evidence \|\n\| --- \| --- \| --- \| --- \| --- \| --- \|\n\| [\d-]+ \| FIX-1 \| check #1 \| unreviewed \| y leaks \(S2\) \| y\.ts:9 \|\n$/,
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

  it('refuses while a side issue is unanswered after Close handed off, even with --force', () => {
    toClose();
    record('FIX-1', sideIssue());
    report('FIX-1', 'close.md', closeReport());
    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);

    const result = run(['FIX-1', '--clean', '--force']);

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/1 side issue unanswered after Close: S1/);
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
    report('FIX-1', 'close.md', closeReport('A subject'));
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

describe('task-next --status', () => {
  it('lists a folder without state', () => {
    report('FIX-1', 'requirement-analysis-report.md', '# Analysis\n');

    expect(run(['--status']).stdout).toContain(
      'FIX-1  no state  holds requirement-analysis-report.md · end it with node scripts/task-next.mjs FIX-1 --discard',
    );
  });

  it('lists a session left with no folder', () => {
    setAgents([leftover('FIX-2 · close')]);

    expect(run(['--status']).stdout).toContain(
      'FIX-2  session left  b0000001 (close, blocked) · remove it with claude rm b0000001',
    );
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
      '## 1. Side issues found\n\nNone\n\n## 3. Outside git\n\nNone\n\n## 4. Decisions taken for you\n\nNone\n\n## 5. Commit check\n\n```\ncommit check: passed\n```\n\n## 6. Commit message\n\n```\nThe subject\n\nThe body.\n```\nRESULT: OK\n',
    );

    expect(run(['FIX-1', '--done', 'close']).status).toBe(0);

    expect(readFileSync(taskFile('FIX-1', 'commit-message.txt'), 'utf8')).toBe(
      'The subject\n\nThe body.\n',
    );
  });

  it('blocks a close.md whose ## Commit message holds no fenced block, ignoring fences elsewhere', () => {
    toClose();
    report(
      'FIX-1',
      'close.md',
      `${CLOSE_SECTIONS}## Sweep\n\n\`\`\`\nnot the message\n\`\`\`\n\n## Commit message\n\nA subject without a fence\n\nRESULT: OK\n`,
    );

    const result = run(['FIX-1', '--done', 'close']);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `close.md's "## Commit message" must hold one fenced block`,
    );
    expect(existsSync(taskFile('FIX-1', 'commit-message.txt'))).toBe(false);
  });
});
