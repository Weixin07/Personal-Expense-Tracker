import { execFileSync, spawnSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

const REPO_ROOT = join(__dirname, '..', '..');
const NOTIFIER = join(REPO_ROOT, 'scripts', 'notify.mjs');
const CHECK_SESSION = 'c0ffee01-0000-4000-8000-000000000000';
const BUILD_SESSION = 'b0000002-0000-4000-8000-000000000000';

let tasks: string;

beforeEach(() => {
  tasks = mkdtempSync(join(tmpdir(), 'notify-tasks-'));
  mkdirSync(join(tasks, 'FIX-30'));
  writeFileSync(
    join(tasks, 'FIX-30', 'state.json'),
    JSON.stringify({
      task: 'FIX-30',
      buildSession: { sessionId: BUILD_SESSION, pid: null, background: false },
      sessions: [
        { phase: 'build', attempt: 1, id: null, sessionId: BUILD_SESSION },
        {
          phase: 'check',
          attempt: 2,
          id: 'c0ffee01',
          sessionId: CHECK_SESSION,
        },
      ],
    }),
  );
});

afterEach(() => {
  rmSync(tasks, { recursive: true, force: true });
});

const hook = (input: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [NOTIFIER], {
    input,
    encoding: 'utf8',
    env: { ...process.env, TASK_DIR: tasks, NOTIFY_DRY_RUN: '1', ...env },
  });

const payload = (sessionId: string) =>
  JSON.stringify({
    session_id: sessionId,
    hook_event_name: 'Notification',
    message: 'Claude needs your permission',
    notification_type: 'permission_prompt',
  });

const toastText = (sessionId: string): { title: string; body: string } =>
  JSON.parse(
    execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import { taskForSession, toastText } from '${pathToFileURL(NOTIFIER).href}';
         const state = taskForSession(process.argv[2], process.argv[1]);
         console.log(JSON.stringify(toastText(state, process.argv[2], 'waiting')));`,
        tasks,
        sessionId,
      ],
      { encoding: 'utf8' },
    ),
  );

describe('notify hook', () => {
  it('names the task, phase and attach id for a check session', () => {
    const result = hook(payload(CHECK_SESSION));

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      'FIX-30 · check #2 is waiting for you\nclaude attach c0ffee01 · Claude needs your permission\n',
    );
  });

  it('names a build session from buildSession', () => {
    expect(toastText(BUILD_SESSION)).toEqual({
      title: 'FIX-30 · build is waiting for you',
      body: 'claude attach b0000002 · waiting',
    });
  });

  it('stays silent for a session no task knows', () => {
    const result = hook(payload('ffffffff-0000-4000-8000-000000000000'));

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('exits 0 on malformed input', () => {
    const result = hook('not json');

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  const onWindows = process.platform === 'win32' ? it : it.skip;

  onWindows('exits 0 when powershell cannot start', () => {
    const result = hook(payload(CHECK_SESSION), {
      NOTIFY_DRY_RUN: '',
      NOTIFY_POWERSHELL: join(tasks, 'no-such-powershell.exe'),
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  const slowToast = (sleepMs: number) => {
    const standIn = join(tasks, 'toast.mjs');
    const out = join(tasks, 'toast.out');
    writeFileSync(
      standIn,
      `import { writeFileSync } from 'fs';
       const parentAlive = () => {
         try {
           process.kill(process.ppid, 0);
           return true;
         } catch (error) {
           return error.code === 'EPERM';
         }
       };
       setTimeout(() => writeFileSync(${JSON.stringify(out)}, JSON.stringify({
         title: process.env.NOTIFY_TITLE,
         parentAlive: parentAlive(),
       })), ${sleepMs});`,
    );
    return { standIn, out };
  };

  onWindows('waits for the toast before exiting', () => {
    const { standIn, out } = slowToast(300);

    const result = hook(payload(CHECK_SESSION), {
      NOTIFY_DRY_RUN: '',
      NOTIFY_POWERSHELL: standIn,
    });

    expect(result.status).toBe(0);
    expect(existsSync(out)).toBe(true);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({
      title: 'FIX-30 · check #2 is waiting for you',
      parentAlive: true,
    });
  });

  onWindows('exits 0 when the toast times out', () => {
    const { standIn, out } = slowToast(5000);
    const started = Date.now();

    const result = hook(payload(CHECK_SESSION), {
      NOTIFY_DRY_RUN: '',
      NOTIFY_POWERSHELL: standIn,
      NOTIFY_TIMEOUT_MS: '300',
    });

    expect(result.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(existsSync(out)).toBe(false);
  });

  it('is the one Notification hook in the project settings', () => {
    const settings = JSON.parse(
      readFileSync(join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'),
    );
    const entries: { hooks: { command: string }[] }[] =
      settings.hooks.Notification ?? [];

    expect(entries).toHaveLength(1);
    expect(entries[0].hooks).toHaveLength(1);
    expect(entries[0].hooks[0].command).toMatch(
      /^node "\$CLAUDE_PROJECT_DIR\/scripts\/notify\.mjs"$/,
    );
  });
});

describe('notify hook, real waits only', () => {
  const CLOSE_SESSION = 'c1005e01-0000-4000-8000-000000000000';
  const writeState = (change: Record<string, unknown>) =>
    writeFileSync(
      join(tasks, 'FIX-30', 'state.json'),
      JSON.stringify({
        task: 'FIX-30',
        status: 'running',
        phase: 'check',
        attempt: 1,
        sessions: [
          {
            phase: 'build',
            attempt: 1,
            id: 'b0000002',
            sessionId: BUILD_SESSION,
            result: 'OK',
          },
          {
            phase: 'check',
            attempt: 1,
            id: 'c0ffee01',
            sessionId: CHECK_SESSION,
            result: null,
          },
        ],
        ...change,
      }),
    );
  const log = () =>
    readFileSync(join(tasks, 'FIX-30', 'notify.log'), 'utf8')
      .split('\n')
      .filter(Boolean);

  it('stays silent for a phase that has handed off', () => {
    writeState({});

    const result = hook(payload(BUILD_SESSION));

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('toasts for Close at awaiting commit', () => {
    writeState({
      status: 'awaiting commit',
      phase: 'close',
      sessions: [
        {
          phase: 'check',
          attempt: 1,
          id: 'c0ffee01',
          sessionId: CHECK_SESSION,
          result: 'PASSED',
        },
        {
          phase: 'close',
          attempt: 1,
          id: 'c1005e01',
          sessionId: CLOSE_SESSION,
          result: 'OK',
        },
      ],
    });

    expect(hook(payload(CLOSE_SESSION)).stdout).toMatch(
      /^FIX-30 · close is waiting for you\n/,
    );
    expect(hook(payload(CHECK_SESSION)).stdout).toBe('');
  });

  it('toasts for a phase that stopped BLOCKED', () => {
    writeState({
      status: 'stopped',
      sessions: [
        {
          phase: 'check',
          attempt: 1,
          id: 'c0ffee01',
          sessionId: CHECK_SESSION,
          result: 'BLOCKED',
        },
      ],
    });

    expect(hook(payload(CHECK_SESSION)).stdout).toMatch(
      /^FIX-30 · check #1 is waiting for you\n/,
    );
  });

  it('stays silent for a cleaned task', () => {
    writeState({ status: 'cleaned' });

    expect(hook(payload(CHECK_SESSION)).stdout).toBe('');
    expect(log()).toEqual([
      expect.stringMatching(/ check #1 silent \(cleaned\)$/),
    ]);
  });

  it('stays silent for a discarded task', () => {
    writeState({ status: 'discarded' });

    expect(hook(payload(CHECK_SESSION)).stdout).toBe('');
    expect(log()).toEqual([
      expect.stringMatching(/ check #1 silent \(discarded\)$/),
    ]);
  });

  const awaitingCommit = (summary?: Record<string, number>) =>
    writeState({
      status: 'awaiting commit',
      phase: 'close',
      summary,
      sessions: [
        {
          phase: 'close',
          attempt: 1,
          id: 'c1005e01',
          sessionId: CLOSE_SESSION,
          result: 'OK',
        },
      ],
    });

  it("adds the side-issue count to Close's toast at awaiting commit", () => {
    awaitingCommit({
      decisions: 1,
      planChanges: 0,
      sideIssues: 2,
      newSideIssues: 1,
      outsideGit: 0,
    });

    expect(hook(payload(CLOSE_SESSION)).stdout).toBe(
      'FIX-30 · close is waiting for you\nclaude attach c1005e01 · Claude needs your permission · 2 side issues (1 new)\n',
    );
  });

  it('says no side issues when there are none', () => {
    awaitingCommit({
      decisions: 0,
      planChanges: 0,
      sideIssues: 0,
      newSideIssues: 0,
      outsideGit: 0,
    });

    expect(hook(payload(CLOSE_SESSION)).stdout).toMatch(/ · no side issues\n$/);
  });

  it('leaves the toast unchanged for a state without counts', () => {
    awaitingCommit();

    expect(hook(payload(CLOSE_SESSION)).stdout).toBe(
      'FIX-30 · close is waiting for you\nclaude attach c1005e01 · Claude needs your permission\n',
    );
  });

  it('names the look phase', () => {
    writeState({
      phase: 'look',
      sessions: [
        {
          phase: 'look',
          attempt: 1,
          id: '100c0001',
          sessionId: '100c0001-0000-4000-8000-000000000000',
          result: null,
        },
      ],
    });

    expect(
      hook(payload('100c0001-0000-4000-8000-000000000000')).stdout,
    ).toMatch(/^FIX-30 · look is waiting for you\n/);
  });

  it('logs shown and silent calls to notify.log', () => {
    writeState({});

    hook(payload(CHECK_SESSION));
    hook(payload(BUILD_SESSION));

    expect(log()).toEqual([
      expect.stringMatching(/^\d\d:\d\d:\d\d check #1 shown$/),
      expect.stringMatching(/^\d\d:\d\d:\d\d build silent \(handed off\)$/),
    ]);
  });

  it("still exits 0 when notify.log can't be written", () => {
    writeState({});
    mkdirSync(join(tasks, 'FIX-30', 'notify.log'));

    const result = hook(payload(CHECK_SESSION));

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^FIX-30 · check #1 is waiting for you\n/);
  });

  const onWindows = process.platform === 'win32' ? it : it.skip;

  onWindows(
    "tags a toast with its session and task, so the session's next one replaces it",
    () => {
      const standIn = join(tasks, 'toast.mjs');
      const out = join(tasks, 'tag.out');
      writeFileSync(
        standIn,
        `import { writeFileSync } from 'fs';
         const { NOTIFY_TAG, NOTIFY_GROUP } = process.env;
         writeFileSync(${JSON.stringify(out)}, JSON.stringify([NOTIFY_TAG, NOTIFY_GROUP]));`,
      );
      writeState({});

      hook(payload(CHECK_SESSION), {
        NOTIFY_DRY_RUN: '',
        NOTIFY_POWERSHELL: standIn,
      });

      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual([
        'c0ffee01',
        'FIX-30',
      ]);
    },
  );

  onWindows(
    'uses the reminder style for a background session and the banner for a typed Build',
    () => {
      const standIn = join(tasks, 'toast.mjs');
      const out = join(tasks, 'reminder.out');
      writeFileSync(
        standIn,
        `import { appendFileSync } from 'fs';
         const { NOTIFY_REMINDER = '' } = process.env;
         appendFileSync(${JSON.stringify(out)}, JSON.stringify(NOTIFY_REMINDER) + '\\n');`,
      );
      writeState({
        phase: 'build',
        sessions: [
          {
            phase: 'build',
            attempt: 1,
            id: null,
            sessionId: BUILD_SESSION,
            result: null,
          },
        ],
      });
      const env = { NOTIFY_DRY_RUN: '', NOTIFY_POWERSHELL: standIn };

      hook(payload(BUILD_SESSION), env);
      writeState({});
      hook(payload(CHECK_SESSION), env);

      expect(readFileSync(out, 'utf8').split('\n').filter(Boolean)).toEqual([
        '""',
        '"1"',
      ]);
    },
  );
});
