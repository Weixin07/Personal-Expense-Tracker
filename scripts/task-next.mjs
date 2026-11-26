import { createHash, randomUUID } from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'fs';
import { homedir } from 'os';
import { delimiter, join, resolve } from 'path';
import { fileURLToPath } from 'url';

/**
 * The phases a task runs through, the results each may report, and the
 * sections its report must have. The last non-empty line of a phase's report
 * is `RESULT: <word>`; any other ending, or a word not listed for that phase,
 * counts as BLOCKED. Each section appears once. A GATED section holds exactly
 * `None` or `Recorded`, and `Recorded` needs a record of its kind from the
 * report's phase and attempt. close.md (`exact`) holds these sections in this
 * order and no other `#` or `##` heading. `--done` stops on any of these
 * problems (sectionProblems, closeShapeProblems), whatever the result word.
 * Skills under `.claude/skills/` are named after these entries.
 */
export const PHASES = {
  build: {
    skills: ['task-build', 'task-diagnose'],
    results: ['OK', 'BLOCKED'],
    sections: ['Side issues', 'Outside git'],
  },
  check: {
    skills: ['task-check'],
    results: ['PASSED', 'FIXED', 'BLOCKED'],
    sections: ['Side issues', 'Outside git'],
  },
  look: {
    skills: ['task-look'],
    results: ['OK', 'REOPEN', 'BLOCKED'],
    sections: ['In-task defects', 'Side issues', 'Outside git'],
  },
  close: {
    skills: ['task-close'],
    results: ['OK', 'BLOCKED'],
    sections: [
      'Side issues found',
      'Drafted backlog entries',
      'Outside git',
      'Decisions taken for you',
      'Sweep',
      'Commit check',
      'Commit message',
    ],
    exact: true,
  },
};

export const GATED = {
  'Side issues': 'side-issue',
  'Outside git': 'outside-git',
  'In-task defects': 'defect',
};

export const MAX_CHECKS = 5;

/**
 * Changed paths that can reach the app: everything Metro bundles or Gradle
 * builds. A task whose changes match none of them needs no emulator or Metro.
 */
export const DEVICE_PATHS = [
  /^src\/(?!(.*\/)?__tests__\/)/,
  /^(index\.js|app\.json|babel\.config\.js|metro\.config\.js|package\.json|pnpm-lock\.yaml)$/,
  /^patches\//,
  /^android\//,
];

const ROOT = process.cwd();
const TASKS = resolve(ROOT, process.env.TASK_DIR ?? 'doc-temp/tasks');
const BACKLOG = join(ROOT, 'doc-temp', 'pet-task-backlog.md');
const LOCK = join(TASKS, '.editing');
const ARCHIVE = join(TASKS, '_archive');
const NOTED_LOG = join(TASKS, 'side-issues-noted.md');
const NOTED_HEADER_ROW =
  '| date | task | phase | status | side issue | evidence |';
const NOTED_LOG_HEADER = `# Noted side issues

Side issues the owner chose not to file yet (\`noted\`), and side issues from runs that stopped before Close (\`unreviewed\`). Close searches this file before drafting.

${NOTED_HEADER_ROW}
| --- | --- | --- | --- | --- | --- |
`;
const MEMORY_DIR =
  process.env.TASK_MEMORY_DIR ||
  join(
    homedir(),
    '.claude',
    'projects',
    ROOT.replace(/[^A-Za-z0-9]/g, '-'),
    'memory',
  );
const CLAUDE_HOME = process.env.TASK_CLAUDE_HOME || join(homedir(), '.claude');
const CLAUDE_HOME_FILES = ['settings.json', 'CLAUDE.md'];
const DOC_TEMP = join(ROOT, 'doc-temp');

/**
 * The names a task folder may hold, letter case included: the script's own
 * files, then the reports. Anything else is an unknown file: nothing reads
 * it, so it stops the phase and is logged when the run ends.
 */
const SCRIPT_FILES = [
  /^state\.json(\.tmp)?$/,
  /^findings\.jsonl(\.lock)?$/,
  /^backlog-at-start\.md$/,
  /^commit-message\.txt$/,
];
const REPORT_FILES = [
  /^(requirement-analysis-report|diagnosis-report|requirement-imp-plan|diagnosis-imp-plan|build|look|close)\.md$/,
  /^(check|look)-\d+\.md$/,
];
const REQUIRED_AT_BUILD = {
  requirements: [
    ['requirement-analysis-report.md', 'analysis report'],
    ['requirement-imp-plan.md', 'plan'],
  ],
  diagnose: [
    ['diagnosis-report.md', 'analysis report'],
    ['diagnosis-imp-plan.md', 'plan'],
  ],
};
const FINISHED = ['cleaned', 'discarded'];
const KIND_NOUN = {
  'side-issue': 'side issue',
  'outside-git': 'change outside git',
  defect: 'in-task defect',
};
const KIND_PREFIX = { 'side-issue': 'S', 'outside-git': 'O', defect: 'D' };
const DECISION_HEADER = ['phase', 'question', 'kind', 'choice', 'why'];
const DEV_SERVICES =
  process.env.TASK_DEV_SERVICES ||
  fileURLToPath(new URL('dev-services.mjs', import.meta.url));
const SPAWN_FAILURES = new Set([
  'UNKNOWN',
  'ENOENT',
  'EBUSY',
  'EACCES',
  'EPERM',
]);

class Exit extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const say = line => {
  const time = new Date().toTimeString().slice(0, 5);
  console.log(`${time} ${line}`);
};

const git = (args, env = process.env) => {
  try {
    return execFileSync('git', args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
      env,
    });
  } catch (error) {
    throw new Exit(
      2,
      `git ${args[0]} failed: ${String(error.stderr || error.message).trim()}`,
    );
  }
};

const gitExit = args =>
  spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });

const gitHead = () => git(['rev-parse', 'HEAD']).trim();

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

const listOf = items =>
  items.length < 2
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

const localDate = iso => {
  const date = iso ? new Date(iso) : new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const readJson = path => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Exit(2, `${path} is unreadable: ${error.message}`);
  }
};

const oneLine = text =>
  typeof text === 'string' && text.trim() && !/[\r\n]/.test(text)
    ? text.trim()
    : null;

const changedPaths = () =>
  git(['status', '--porcelain'])
    .split('\n')
    .filter(Boolean)
    .map(line => line.slice(3));

/**
 * SHA-256 over the tracked diff against HEAD plus every untracked file's
 * path and contents. `git status` alone would not change when a file that is
 * already modified is edited again.
 */
const changeHash = () => {
  const hash = createHash('sha256').update(git(['diff', 'HEAD', '--binary']));
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter(Boolean)
    .sort();
  for (const path of untracked) {
    hash.update(`\0${path}\0`).update(readFileSync(join(ROOT, path)));
  }
  return hash.digest('hex');
};

/**
 * Every changed path, untracked files one by one, and both sides of a staged
 * rename, so a file moved out of a folder still counts as a change there.
 */
const changedFiles = () => {
  const entries = git([
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
  ]).split('\0');
  const paths = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) {
      continue;
    }
    paths.push(entry.slice(3));
    if (/^[RC]/.test(entry)) {
      i++;
      if (entry[0] === 'R') {
        paths.push(entries[i]);
      }
    }
  }
  return paths;
};

const devicePaths = () =>
  changedFiles().filter(path => DEVICE_PATHS.some(rule => rule.test(path)));

/** SHA-256 over what `changeHash` covers, limited to the given paths. */
const deviceHash = paths => {
  const hash = createHash('sha256');
  if (!paths.length) {
    return hash.digest('hex');
  }
  hash.update(git(['diff', 'HEAD', '--binary', '--', ...paths]));
  const untracked = git([
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    ...paths,
  ])
    .split('\0')
    .filter(Boolean)
    .sort();
  for (const path of untracked) {
    hash.update(`\0${path}\0`).update(readFileSync(join(ROOT, path)));
  }
  return hash.digest('hex');
};

/**
 * Finds the Claude Code binary without going through a shell: on Windows
 * `claude` on PATH is an npm `.cmd` shim, which `execFile` cannot run.
 * Order: TASK_CLAUDE_BIN (a `.mjs` stand-in runs through node), the running
 * session's CLAUDE_CODE_EXECPATH, then `claude.exe` beside a `claude.cmd` on
 * PATH.
 */
const claudeCommand = () => {
  const standIn = process.env.TASK_CLAUDE_BIN;
  if (standIn) {
    return standIn.endsWith('.mjs')
      ? [process.execPath, [standIn]]
      : [standIn, []];
  }
  const running = process.env.CLAUDE_CODE_EXECPATH;
  if (running && existsSync(running)) {
    return [running, []];
  }
  if (process.platform !== 'win32') {
    return ['claude', []];
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir || !existsSync(join(dir, 'claude.cmd'))) {
      continue;
    }
    const exe = join(
      dir,
      'node_modules',
      '@anthropic-ai',
      'claude-code',
      'bin',
      'claude.exe',
    );
    if (existsSync(exe)) {
      return [exe, []];
    }
  }
  throw new Exit(
    2,
    'no claude.exe found: looked at TASK_CLAUDE_BIN, CLAUDE_CODE_EXECPATH and beside claude.cmd on PATH',
  );
};

const claude = args => {
  const [file, prefix] = claudeCommand();
  try {
    return execFileSync(file, [...prefix, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (error) {
    if (error.status == null && SPAWN_FAILURES.has(error.code)) {
      throw new Exit(
        2,
        `Claude Code couldn't start (${error.code}): it may be updating; run the same command again in a minute`,
      );
    }
    throw error;
  }
};

const readAgents = () => {
  const listed = JSON.parse(claude(['agents', '--json', '--all']));
  return Array.isArray(listed)
    ? listed
    : (listed.agents ?? listed.sessions ?? []);
};

const readListing = () => {
  try {
    return { listed: readAgents(), error: null };
  } catch (error) {
    return {
      listed: null,
      error:
        error instanceof Exit
          ? error.message
          : String(error.stderr || error.message).trim(),
    };
  }
};

const listAgents = () => readListing().listed;

const agents = () => listAgents() ?? [];

const strictAgents = () => {
  try {
    return readAgents();
  } catch (error) {
    throw new Exit(
      2,
      error instanceof Exit
        ? error.message
        : `claude agents failed: ${String(error.stderr || error.message).trim()}`,
    );
  }
};

const taskIds = () =>
  existsSync(TASKS)
    ? readdirSync(TASKS)
        .filter(d => /^FIX-\d+$/.test(d))
        .sort()
    : [];

const taskDir = id => join(TASKS, id);
const statePath = id => join(taskDir(id), 'state.json');

const loadState = id =>
  existsSync(statePath(id)) ? readJson(statePath(id)) : null;

const saveState = state => {
  mkdirSync(taskDir(state.task), { recursive: true });
  const temp = `${statePath(state.task)}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, statePath(state.task));
};

const folderWithoutState = id =>
  !existsSync(statePath(id)) &&
  existsSync(taskDir(id)) &&
  readdirSync(taskDir(id)).length > 0;

const newState = (id, build) => ({
  task: id,
  run: randomUUID(),
  build,
  status: 'running',
  phase: 'build',
  attempt: 1,
  stopReason: null,
  changeHashAtLaunch: null,
  sessions: [],
});

const current = state =>
  state.sessions.findLast(
    s => s.phase === state.phase && s.attempt === state.attempt,
  );

const label = ({ phase, attempt }) =>
  phase === 'check' || (['look', 'close'].includes(phase) && attempt > 1)
    ? `${phase} #${attempt}`
    : phase;

const nextAttempt = (state, phase) =>
  state.sessions.filter(s => s.phase === phase).length + 1;

const finishedRun = (id, state) =>
  `${id} · doc-temp/tasks/${id}/ holds a finished run (${state.status}); run node scripts/task-next.mjs ${id} --${state.status === 'cleaned' ? 'clean' : 'discard'} again to archive it`;

/**
 * The session of `state` running this command, matched on
 * CLAUDE_CODE_SESSION_ID, or null for the owner: the variable is unset, or
 * the caller is an interactive session or one `claude agents` doesn't list.
 * Sessions launched without a known session id are first filled in from the
 * listing, and the state is saved. A background session that isn't one of
 * the run's is refused (exit 1), and a listing that fails when it's needed is
 * exit 2, so a command is never guessed to be the owner's. This attributes a
 * command to a phase; it doesn't authenticate the caller.
 */
const callerSession = state => {
  const caller = process.env.CLAUDE_CODE_SESSION_ID;
  if (!caller) {
    return null;
  }
  const match = () =>
    state.sessions.findLast(s => s.sessionId === caller) ?? null;
  if (match()) {
    return match();
  }
  const { listed, error } = readListing();
  if (!listed) {
    throw new Exit(
      2,
      `${state.task} · couldn't tell which session runs this: claude agents failed (${error}); run the same command again, or from a terminal outside Claude Code`,
    );
  }
  if (state.sessions.some(s => s.id && !s.sessionId)) {
    for (const session of state.sessions) {
      if (session.id && !session.sessionId) {
        session.sessionId =
          listed.find(a => a.id === session.id)?.sessionId ?? null;
      }
    }
    saveState(state);
    if (match()) {
      return match();
    }
  }
  const agent = listed.find(a => a.sessionId === caller);
  if (agent?.kind === 'background') {
    throw new Exit(
      1,
      `${state.task} · this is a background session (${agent.name ?? agent.id}) that isn't one of this run's; nothing recorded`,
    );
  }
  return null;
};

const stampOf = session =>
  session
    ? { phase: session.phase, attempt: session.attempt, by: 'session' }
    : { phase: 'owner', attempt: null, by: 'owner' };

const recordStamp = (session, state) =>
  !session && state.status === 'stopped'
    ? { phase: state.phase, attempt: state.attempt, by: 'owner' }
    : stampOf(session);

const who = line => (line.by === 'owner' ? 'owner' : label(line));

const stampedFor = (record, stamp) =>
  record.phase === stamp.phase && record.attempt === stamp.attempt;

const findingsPath = id => join(taskDir(id), 'findings.jsonl');

/**
 * The lines of the run's findings.jsonl. When the state holds a run id, the
 * file must exist and open with that run's `run` line; a missing file is an
 * Exit 2 marked `missingRecords`, so ending a run can log it instead. Every
 * line must parse as a JSON object, or it's exit 2 naming the line: a last
 * line with no line end after it is named as cut off, with its repair.
 */
const readFindings = id => {
  const file = findingsPath(id);
  const run = loadState(id)?.run;
  if (!existsSync(file)) {
    if (run) {
      const error = new Exit(
        2,
        `doc-temp/tasks/${id}/findings.jsonl is missing; this run's records are lost. Restore it, or end the run with node scripts/task-next.mjs ${id} --discard (or --clean once committed), which logs its reports as unreviewed`,
      );
      error.missingRecords = true;
      throw error;
    }
    return [];
  }
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const last = lines.findLastIndex(line => line.trim());
  const parsed = lines.flatMap((line, i) => {
    if (!line.trim()) {
      return [];
    }
    let value;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new Exit(
        2,
        i === last && !text.endsWith('\n')
          ? `doc-temp/tasks/${id}/findings.jsonl line ${i + 1} is cut off, a write that was interrupted: delete that line and run the same command again (it held: ${line.slice(0, 120)})`
          : `doc-temp/tasks/${id}/findings.jsonl line ${i + 1} is unreadable: ${error.message}`,
      );
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Exit(
        2,
        `doc-temp/tasks/${id}/findings.jsonl line ${i + 1} is unreadable: not a JSON object`,
      );
    }
    return [value];
  });
  if (run && (parsed[0]?.type !== 'run' || parsed[0].run !== run)) {
    throw new Exit(
      2,
      `doc-temp/tasks/${id}/findings.jsonl belongs to another run (${parsed[0]?.type === 'run' ? parsed[0].run : 'no run line'}); restore this run's file`,
    );
  }
  return parsed;
};

const foldFindings = lines => {
  const answers = new Map();
  for (const line of lines) {
    if (line.type === 'answer') {
      answers.set(line.id, line);
    }
  }
  return {
    records: lines.filter(line => line.type === 'record'),
    answers,
    logged: lines.filter(line => line.type === 'logged'),
    audits: lines.filter(line => line.type === 'audit'),
  };
};

const findingsOf = id => foldFindings(readFindings(id));

const isOpen = (findings, record) => {
  const value = findings.answers.get(record.id)?.value;
  return !value || value === 'reopened';
};

const unansweredOf = (findings, kind) =>
  findings.records.filter(r => r.kind === kind && isOpen(findings, r));

/**
 * Records whose last answer is a session's `fixed`: fixes no later Check has
 * confirmed yet. A PASSED Check, Close and `--from close` stop while any is
 * left. The owner's `fixed` is final, so it never counts here.
 */
const provisionalFixes = findings =>
  findings.records.filter(record => {
    const given = findings.answers.get(record.id);
    return given?.value === 'fixed' && given.by === 'session';
  });

const sleep = ms =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const withFindingsLock = (id, work) => {
  const lock = `${findingsPath(id)}.lock`;
  mkdirSync(taskDir(id), { recursive: true });
  for (let tries = 1; ; tries++) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
      if (tries >= 50) {
        throw new Exit(
          2,
          `doc-temp/tasks/${id}/findings.jsonl.lock is held; if no task-next.mjs command is running, delete it and run the same command again`,
        );
      }
      sleep(20);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
};

const appendFindings = (id, lines) =>
  appendFileSync(
    findingsPath(id),
    lines.map(line => `${JSON.stringify(line)}\n`).join(''),
  );

const writeRunLine = state =>
  withFindingsLock(state.task, () =>
    appendFindings(state.task, [
      {
        type: 'run',
        run: state.run,
        task: state.task,
        at: new Date().toISOString(),
      },
    ]),
  );

const lastArchive = id => {
  const pattern = new RegExp(`^${id}-\\d{4}-\\d{2}-\\d{2}(-\\d+)?$`);
  const runs = (existsSync(ARCHIVE) ? readdirSync(ARCHIVE) : [])
    .filter(
      name =>
        pattern.test(name) && existsSync(join(ARCHIVE, name, 'state.json')),
    )
    .map(name => ({
      name,
      at: statSync(join(ARCHIVE, name, 'state.json')).mtimeMs,
    }))
    .sort((a, b) => b.at - a.at);
  if (!runs.length) {
    return null;
  }
  let status = 'ended';
  try {
    status =
      JSON.parse(
        readFileSync(join(ARCHIVE, runs[0].name, 'state.json'), 'utf8'),
      ).status ?? status;
  } catch {
    // An unreadable archived state still names the archive.
  }
  return { name: runs[0].name, status };
};

const liveState = id => {
  const state = loadState(id);
  if (!state) {
    const ended = lastArchive(id);
    throw new Exit(
      1,
      ended
        ? `${id} · the run ended (${ended.status}, archived to doc-temp/tasks/_archive/${ended.name}/): file a later side issue in the backlog, or add it to doc-temp/tasks/side-issues-noted.md`
        : `${id} · no run: a Build runs node scripts/task-next.mjs ${id} --begin first`,
    );
  }
  if (FINISHED.includes(state.status)) {
    throw new Exit(1, finishedRun(id, state));
  }
  return state;
};

/**
 * `--record <kind> "<text>" --evidence|--undo "<…>"`: appends a side issue, an
 * in-task defect (`defect`) or a change outside git to the run's
 * findings.jsonl, stamped with the caller's phase and attempt (`owner` when
 * no session matches) and numbered per kind (S1, D1, O1). Side issues and
 * defects need `--evidence`, outside-git changes `--undo`; every text is one
 * non-empty line. An exact repeat of a record writes nothing and names it.
 */
const recordCommand = (id, args) => {
  const [kind, text, ...flags] = args;
  if (!KIND_NOUN[kind] || flags.length % 2) {
    throw new Exit(2, USAGE);
  }
  const wanted = kind === 'outside-git' ? '--undo' : '--evidence';
  const options = new Map();
  for (let i = 0; i < flags.length; i += 2) {
    if (flags[i] !== wanted || options.has(flags[i])) {
      throw new Exit(2, USAGE);
    }
    options.set(flags[i], flags[i + 1]);
  }
  const line = oneLine(text);
  if (!line) {
    throw new Exit(2, 'the text must be one non-empty line');
  }
  const detail = oneLine(options.get(wanted));
  if (!detail) {
    throw new Exit(2, `--record ${kind} needs ${wanted} "<…>"`);
  }
  const state = liveState(id);
  const stamp = recordStamp(callerSession(state), state);
  const evidence = kind === 'outside-git' ? null : detail;
  const undo = kind === 'outside-git' ? detail : null;
  const result = withFindingsLock(id, () => {
    const { records } = findingsOf(id);
    const repeat = records.find(
      r =>
        r.kind === kind &&
        r.text === line &&
        r.evidence === evidence &&
        r.undo === undo,
    );
    if (repeat) {
      return { recordId: repeat.id, repeat: true };
    }
    const recordId = `${KIND_PREFIX[kind]}${records.filter(r => r.kind === kind).length + 1}`;
    appendFindings(id, [
      {
        type: 'record',
        id: recordId,
        kind,
        text: line,
        evidence,
        undo,
        ...stamp,
        at: new Date().toISOString(),
      },
    ]);
    return { recordId, repeat: false };
  });
  say(
    result.repeat
      ? `${id} · already recorded as ${result.recordId}`
      : `${id} · recorded ${result.recordId} (${KIND_NOUN[kind]}, ${who(stamp)})`,
  );
};

const ANSWERS = {
  covered: { kinds: ['side-issue'], by: 'close', arg: 'fix' },
  closed: { kinds: ['side-issue'], by: 'close', arg: 'fix' },
  filed: { kinds: ['side-issue'], by: 'close', arg: 'fix' },
  cites: { kinds: ['side-issue'], by: 'close', arg: 'fix' },
  noted: { kinds: ['side-issue'], by: 'close', arg: null },
  same: { kinds: ['side-issue', 'defect'], by: 'close', arg: 'record' },
  fixed: { kinds: ['side-issue', 'defect'], by: 'check', arg: 'note' },
  confirmed: {
    kinds: ['side-issue', 'defect'],
    by: 'later-check',
    arg: 'note',
  },
  reopened: { kinds: ['side-issue', 'defect'], by: 'later-check', arg: 'note' },
  'not-a-defect': { kinds: ['defect'], by: 'check', arg: 'note' },
};

const backlogHeadings = (file = BACKLOG) => {
  const headings = new Map();
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  for (const line of text.split(/\r?\n/)) {
    const id = /^### (FIX-\d+) /.exec(line)?.[1];
    if (id && !headings.has(id)) {
      headings.set(id, line);
    }
  }
  return headings;
};

/**
 * Why answering `<value> FIX-<n>` doesn't match the backlog, or null. Every
 * value needs the `### FIX-<n> ` heading. `covered` needs an entry marked
 * neither `✅ DONE` (a problem back after one stays unanswered) nor
 * `✅ CLOSED`; `closed` needs a `✅ CLOSED` one.
 */
const entryMismatch = (value, fix, recordId, headings) => {
  const heading = headings.get(fix);
  if (!heading) {
    return `no ${fix} in the backlog`;
  }
  if (value === 'covered' && heading.includes('✅ DONE')) {
    return `${fix} is ✅ DONE, so the problem is back: leave ${recordId} unanswered`;
  }
  if (value === 'covered' && heading.includes('✅ CLOSED')) {
    return `${fix} is ✅ CLOSED: answer closed ${fix}`;
  }
  if (value === 'closed' && !heading.includes('✅ CLOSED')) {
    return `${fix} isn't ✅ CLOSED: answer covered ${fix}`;
  }
  return null;
};

const notedHeaderProblem = () =>
  existsSync(NOTED_LOG) &&
  !readFileSync(NOTED_LOG, 'utf8')
    .split(/\r?\n/)
    .some(line => line.trim() === NOTED_HEADER_ROW)
    ? `doc-temp/tasks/side-issues-noted.md has no "${NOTED_HEADER_ROW}" row; restore it, then run the same command again`
    : null;

const escapeCell = text => String(text ?? '').replace(/\|/g, '\\|');

const appendNoted = cells => {
  mkdirSync(TASKS, { recursive: true });
  if (!existsSync(NOTED_LOG)) {
    writeFileSync(NOTED_LOG, NOTED_LOG_HEADER);
  }
  const text = readFileSync(NOTED_LOG, 'utf8');
  appendFileSync(
    NOTED_LOG,
    `${text.endsWith('\n') ? '' : '\n'}| ${cells.map(escapeCell).join(' | ')} |\n`,
  );
};

/**
 * `--answer <id> <value> [FIX-<n> | <id> | "<note>"]`: answers a record. A
 * side issue is answered covered, closed, filed or cites FIX-<n>, noted, or
 * same <id>, by Close or the owner; fixed, by the running Check once it has
 * changed a file, or the owner. A defect is answered same, fixed, or
 * not-a-defect (from a Check, with a `yours: ` note). A session's fixed is
 * provisional until a later Check, or the owner, answers confirmed or
 * reopened. Outside-git records take no answer. Each answer is checked
 * against the record, the caller and the backlog before it is appended; the
 * last answer to a record wins. noted also appends the noted-log row, once.
 */
const answerCommand = (id, args) => {
  const [recordId, value, arg, ...rest] = args;
  const rule = ANSWERS[value];
  if (
    !/^[SOD]\d+$/.test(recordId ?? '') ||
    !rule ||
    rest.length ||
    (rule.arg === null) !== (arg === undefined)
  ) {
    throw new Exit(2, USAGE);
  }
  let fix = null;
  let note = null;
  if (rule.arg === 'fix' || rule.arg === 'record') {
    const pattern = rule.arg === 'fix' ? /^FIX-\d+$/i : /^[SOD]\d+$/;
    if (!pattern.test(arg)) {
      throw new Exit(2, USAGE);
    }
    fix = rule.arg === 'fix' ? arg.toUpperCase() : arg;
  }
  if (rule.arg === 'note') {
    note = oneLine(arg);
    if (!note) {
      throw new Exit(2, 'the note must be one non-empty line');
    }
  }
  const state = liveState(id);
  const session = callerSession(state);
  const refuse = reason =>
    new Exit(1, `${id} · ${recordId}: ${reason}; nothing recorded`);
  const logged = withFindingsLock(id, () => {
    const findings = findingsOf(id);
    const record = findings.records.find(r => r.id === recordId);
    if (!record) {
      throw refuse(`no record ${recordId}`);
    }
    if (record.kind === 'outside-git') {
      throw refuse('outside-git records take no answer');
    }
    if (!rule.kinds.includes(record.kind)) {
      throw refuse(
        `${value} answers ${rule.kinds[0] === 'defect' ? 'an in-task defect' : 'a side issue'}`,
      );
    }
    if (session && rule.by === 'close' && session.phase !== 'close') {
      throw refuse(`only Close or you can answer ${value}`);
    }
    if (session && rule.by === 'check') {
      if (
        session.phase !== 'check' ||
        state.phase !== 'check' ||
        !['running', 'stopped'].includes(state.status) ||
        session !== current(state)
      ) {
        throw refuse(`only the running Check or you can answer ${value}`);
      }
      if (value === 'fixed' && changeHash() === state.changeHashAtLaunch) {
        throw refuse(
          'fixed needs a change: this Check has changed no file since it started',
        );
      }
      if (value === 'not-a-defect' && !note.startsWith('yours: ')) {
        throw refuse(
          `a Check's not-a-defect note starts "yours: " with the owner's answer`,
        );
      }
    }
    if (rule.by === 'later-check') {
      if (
        session &&
        (session.phase !== 'check' ||
          state.phase !== 'check' ||
          !['running', 'stopped'].includes(state.status) ||
          session !== current(state))
      ) {
        throw refuse(`only a later Check or you can answer ${value}`);
      }
      const given = findings.answers.get(recordId);
      if (given?.value !== 'fixed') {
        throw refuse(`${recordId} isn't answered fixed`);
      }
      if (
        session &&
        given.phase === 'check' &&
        given.attempt === session.attempt
      ) {
        throw refuse(
          `${recordId} was fixed by this Check: the next Check confirms it`,
        );
      }
    }
    if (rule.arg === 'fix') {
      const mismatch = entryMismatch(value, fix, recordId, backlogHeadings());
      if (mismatch) {
        throw refuse(mismatch);
      }
      if (fix === id && value !== 'filed') {
        throw refuse(
          `${fix} is this run's own entry: a Check fixes a side issue inside its Deliverable (answer fixed); otherwise it isn't covered`,
        );
      }
      const atStart = join(taskDir(id), 'backlog-at-start.md');
      if (
        value === 'filed' &&
        existsSync(atStart) &&
        backlogHeadings(atStart).has(fix)
      ) {
        throw refuse(
          `${fix} was in the backlog when the run began (backlog-at-start.md): answer covered ${fix} if it covers ${recordId}, or file a new entry`,
        );
      }
    }
    if (value === 'same') {
      const other = findings.records.find(r => r.id === fix);
      if (!other || other.kind !== record.kind || other.id === record.id) {
        throw refuse('same needs another record of the same kind');
      }
      const third = findings.answers.get(other.id);
      if (third?.value === 'same') {
        throw refuse(
          `${other.id} is answered same ${third.fix}: answer same ${third.fix}`,
        );
      }
      if (['fixed', 'confirmed'].includes(third?.value)) {
        throw refuse(
          `${other.id} is answered ${third.value}: a problem fixed in this run isn't a side issue to record`,
        );
      }
    }
    const at = new Date().toISOString();
    const answer = {
      type: 'answer',
      id: recordId,
      value,
      fix,
      note,
      ...stampOf(session),
      at,
    };
    const log =
      value === 'noted' &&
      !findings.logged.some(l => l.id === recordId && l.status === 'noted');
    if (log) {
      const problem = notedHeaderProblem();
      if (problem) {
        throw new Exit(1, problem);
      }
      appendNoted([
        localDate(),
        id,
        who(record),
        'noted',
        `${record.text} (${record.id})`,
        record.evidence,
      ]);
    }
    appendFindings(id, [
      answer,
      ...(log
        ? [{ type: 'logged', id: recordId, section: null, status: 'noted', at }]
        : []),
    ]);
    return log;
  });
  if (value === 'fixed' && session) {
    session.unchangedPassed = false;
    saveState(state);
  }
  say(`${id} · ${recordId}: ${value}${fix ? ` ${fix}` : ''}`);
  if (logged) {
    say(`${id} · logged ${recordId} to doc-temp/tasks/side-issues-noted.md`);
  }
};

/**
 * `--findings`: prints the run's records and their answers, a summary line
 * then one Markdown table per kind that has records, without the time prefix
 * so Close can paste it into close.md. It reads only findings.jsonl, and
 * `--done close` compares close.md's `## Side issues found` with these lines.
 */
const findingsCommand = id => console.log(findingsLines(findingsOf(id), id));

const findingsLines = (findings, id) => {
  if (!findings.records.length) {
    return `${id} · no records`;
  }
  const of = kind => findings.records.filter(r => r.kind === kind);
  const [issues, changes, defects] = [
    of('side-issue'),
    of('outside-git'),
    of('defect'),
  ];
  const answer = record => {
    const given = findings.answers.get(record.id);
    return given
      ? `${given.value}${given.fix ? ` ${given.fix}` : ''}${given.note ? `: ${given.note}` : ''} (${who(given)})`
      : '—';
  };
  const table = (head, rows) =>
    rows.length
      ? [
          '',
          `| ${head.join(' | ')} |`,
          `| ${head.map(() => '---').join(' | ')} |`,
          ...rows.map(row => `| ${row.map(escapeCell).join(' | ')} |`),
        ]
      : [];
  return [
    `${id} · ${plural(findings.records.length, 'record')}: ${plural(issues.length, 'side issue')} (${unansweredOf(findings, 'side-issue').length} unanswered), ${plural(changes.length, 'change')} outside git, ${plural(defects.length, 'in-task defect')} (${unansweredOf(findings, 'defect').length} open)`,
    ...table(
      ['id', 'phase', 'side issue', 'evidence', 'answer'],
      issues.map(r => [r.id, who(r), r.text, r.evidence, answer(r)]),
    ),
    ...table(
      ['id', 'phase', 'change outside git', 'undo'],
      changes.map(r => [r.id, who(r), r.text, r.undo]),
    ),
    ...table(
      ['id', 'phase', 'in-task defect', 'evidence', 'answer'],
      defects.map(r => [r.id, who(r), r.text, r.evidence, answer(r)]),
    ),
  ].join('\n');
};

/**
 * `--audited <file>`: records that the calling session read a report in the
 * task folder, as an `audit` line holding the file's SHA-256 now. A session
 * can't audit a report its own phase and attempt wrote. The same session
 * auditing the same content again writes nothing. `--done` checks these
 * lines (auditProblems), and the end of a run logs a report none covers.
 */
const auditCommand = (id, file) => {
  const state = liveState(id);
  const report = reportFiles(id, state).find(r => r.file === file);
  if (!report) {
    throw new Exit(
      1,
      `${id} · ${file} isn't a report in doc-temp/tasks/${id}/; nothing recorded`,
    );
  }
  const session = callerSession(state);
  if (session && stampedFor(session, report.stamp)) {
    throw new Exit(
      1,
      `${id} · ${file} is ${label(session)}'s own report; a later session audits it; nothing recorded`,
    );
  }
  const stamp = stampOf(session);
  const repeat = withFindingsLock(id, () => {
    const { audits } = findingsOf(id);
    if (
      audits.some(
        a =>
          a.sha256 === report.sha256 &&
          a.by === stamp.by &&
          stampedFor(a, stamp),
      )
    ) {
      return true;
    }
    appendFindings(id, [
      {
        type: 'audit',
        file,
        sha256: report.sha256,
        ...stamp,
        at: new Date().toISOString(),
      },
    ]);
    return false;
  });
  say(
    repeat
      ? `${id} · already audited ${file} as it stands`
      : `${id} · audited ${file} (${who(stamp)}, ${report.sha256.slice(0, 8)})`,
  );
};

/**
 * A `## <name>` heading, also when numbered (`## 3. <name>`): reports often
 * number their sections after the skill's steps.
 */
const headingPattern = name =>
  new RegExp(
    `^##\\s+(?:\\d+(?:\\.\\d+)*[.)]?\\s+)?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`,
    'im',
  );

const withoutResult = text => {
  const lines = text.split(/\r?\n/);
  const lastLine = () => {
    let end = lines.length;
    while (end > 0 && !lines[end - 1].trim()) {
      end--;
    }
    return end - 1;
  };
  const at = lastLine();
  const word = /^RESULT: (\w+)$/.exec(lines[at]?.trim() ?? '')?.[1];
  if (!word) {
    return lines;
  }
  lines.length = at;
  if (word === 'BLOCKED') {
    lines.length = Math.max(0, lastLine());
  }
  return lines;
};

const sectionBodies = (text, name) => {
  const lines = withoutResult(text);
  const pattern = headingPattern(name);
  return lines.flatMap((line, start) => {
    if (!pattern.test(line)) {
      return [];
    }
    const end = lines.findIndex(
      (next, i) => i > start && /^#{1,2}\s/.test(next),
    );
    return [lines.slice(start + 1, end < 0 ? undefined : end)];
  });
};

const trimmed = lines => lines.map(line => line.trim()).filter(Boolean);

const cells = line =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map(cell => cell.trim().replace(/\\\|/g, '|').replace(/`/g, ''));

const plain = cell => cell.replace(/[*_]/g, '').trim().toLowerCase();

const decisionRows = body => {
  if (body.length === 1 && body[0] === 'None') {
    return [];
  }
  const [header, separator, ...rows] = body;
  if (
    !header ||
    cells(header).map(plain).join('|') !== DECISION_HEADER.join('|') ||
    !separator ||
    cells(separator).length !== DECISION_HEADER.length ||
    !cells(separator).every(cell => /^:?-+:?$/.test(cell))
  ) {
    return null;
  }
  const parsed = rows.map(cells);
  return parsed.every(row => row.length === DECISION_HEADER.length)
    ? parsed
    : null;
};

const commitMessage = lines => {
  const fences = lines.flatMap((line, i) => (/^\s*```/.test(line) ? [i] : []));
  if (fences.length !== 2) {
    return null;
  }
  const message = lines.slice(fences[0] + 1, fences[1]).join('\n');
  return message.trim() ? message : null;
};

const reportFiles = (id, state) => {
  const dir = taskDir(id);
  const names = existsSync(dir) ? readdirSync(dir) : [];
  const sessions = phase =>
    Math.max(1, state?.sessions?.filter(s => s.phase === phase).length ?? 0);
  const numbered = phase =>
    names
      .map(name => new RegExp(`^${phase}-(\\d+)\\.md$`).exec(name))
      .filter(Boolean)
      .sort((a, b) => Number(a[1]) - Number(b[1]))
      .map(([file, n]) => ({ file, phase, attempt: Number(n) }));
  const analysis = { phase: 'build', attempt: 1, sections: ['Side issues'] };
  const plan = { phase: 'build', attempt: 1, sections: [], label: 'plan' };
  return [
    { file: 'requirement-analysis-report.md', ...analysis, label: 'analysis' },
    { file: 'diagnosis-report.md', ...analysis, label: 'analysis' },
    { file: 'requirement-imp-plan.md', ...plan },
    { file: 'diagnosis-imp-plan.md', ...plan },
    { file: 'build.md', phase: 'build', attempt: 1 },
    ...numbered('check'),
    ...numbered('look'),
    { file: 'look.md', phase: 'look', attempt: sessions('look') },
    { file: 'close.md', phase: 'close', attempt: sessions('close') },
  ]
    .filter(report => names.includes(report.file))
    .map(({ file, phase, attempt, ...rest }) => {
      const bytes = readFileSync(join(dir, file));
      return {
        file,
        stamp: { phase, attempt },
        label: rest.label ?? label({ phase, attempt }),
        sections: rest.sections ?? PHASES[phase].sections,
        text: bytes.toString('utf8'),
        sha256: sha256(bytes),
      };
    });
};

const unknownFiles = id =>
  existsSync(taskDir(id))
    ? readdirSync(taskDir(id)).filter(
        name => ![...SCRIPT_FILES, ...REPORT_FILES].some(p => p.test(name)),
      )
    : [];

const headingTripwire = (id, report) =>
  report.text.split(/\r?\n/).flatMap(line => {
    if (
      !/^#{1,3}\s/.test(line) ||
      !/side issue/i.test(line) ||
      /^###\s+FIX-/.test(line) ||
      headingPattern('Side issues').test(line) ||
      (report.file === 'close.md' &&
        headingPattern('Side issues found').test(line))
    ) {
      return [];
    }
    return [
      {
        name: null,
        missing: false,
        text: `${report.file} has a heading "${line.trim()}" that reads like a side-issues section: record its items with node scripts/task-next.mjs ${id} --record side-issue …, then remove the heading`,
        body: [],
      },
    ];
  });

/**
 * What breaks a report's section rules, as { name, missing, text, body }: a
 * section that is absent (missing), repeated, or whose body breaks its rule.
 * A GATED section holds exactly `None` or `Recorded`, and `Recorded` needs a
 * session record of its kind under the report's stamp (the owner's records
 * don't count). close.md's `## Decisions taken for you` holds `None` or one
 * table headed phase | question | kind | choice | why, and its
 * `## Commit message` one fenced block. Any heading that reads like another
 * side-issues section is a problem too (headingTripwire).
 */
const sectionProblems = (id, report, findings) => [
  ...report.sections.flatMap(name => {
    const bodies = sectionBodies(report.text, name);
    const body = trimmed(bodies.flat());
    const problem = text => [{ name, missing: false, text, body }];
    if (!bodies.length) {
      return [
        {
          name,
          missing: true,
          text: `no "## ${name}" section in ${report.file}`,
          body,
        },
      ];
    }
    if (bodies.length > 1) {
      return problem(
        `"## ${name}" appears ${bodies.length} times in ${report.file}`,
      );
    }
    const kind = GATED[name];
    if (
      kind &&
      (body.length !== 1 || !['None', 'Recorded'].includes(body[0]))
    ) {
      return problem(
        `${report.file}'s "## ${name}" must hold one line, Recorded or None: record each item with node scripts/task-next.mjs ${id} --record ${kind} …, then write Recorded`,
      );
    }
    if (
      kind &&
      body[0] === 'Recorded' &&
      !findings.records.some(
        r => r.kind === kind && stampedFor(r, report.stamp),
      )
    ) {
      return problem(
        `${report.file}'s "## ${name}" says Recorded, but ${label(report.stamp)} recorded no ${KIND_NOUN[kind]}`,
      );
    }
    if (name === 'Decisions taken for you' && !decisionRows(body)) {
      return problem(
        `close.md's "## Decisions taken for you" must hold None or one table with the header ${DECISION_HEADER.join(' | ')}`,
      );
    }
    if (name === 'Commit message' && !commitMessage(bodies[0])) {
      return problem(
        `close.md's "## Commit message" must hold one fenced block`,
      );
    }
    return [];
  }),
  ...headingTripwire(id, report),
];

const reportName = state =>
  state.phase === 'check' ? `check-${state.attempt}.md` : `${state.phase}.md`;

const unfenced = lines =>
  lines.length >= 2 && /^```/.test(lines[0]) && /^```\s*$/.test(lines.at(-1))
    ? lines.slice(1, -1)
    : lines;

/**
 * What breaks close.md's fixed shape at `--done close`: its `#` and `##`
 * headings are exactly PHASES.close's sections, in order; `## Side issues
 * found` is what `--findings` prints now; `## Drafted backlog entries` holds
 * None, or one `Draft for S<n>:` block per open side issue and none for
 * anything else; `## Sweep` isn't empty; `## Commit check` holds one line,
 * which for an OK result starts `commit check: passed (`.
 */
const closeShapeProblems = (id, report, findings, word) => {
  const names = PHASES.close.sections;
  const headings = withoutResult(report.text).filter(line =>
    /^#{1,2}\s/.test(line),
  );
  const problems = [];
  const at = names.findIndex(
    (name, i) => !headings[i] || !headingPattern(name).test(headings[i]),
  );
  if (at >= 0 || headings.length > names.length) {
    const difference =
      at >= 0
        ? `${headings[at] ? `"${headings[at].trim()}"` : 'nothing'} where "## ${names[at]}" belongs`
        : `"${headings[names.length].trim()}" after "## ${names.at(-1)}"`;
    problems.push(
      `close.md's headings must be exactly ${names.map(name => `## ${name}`).join(', ')}, in that order: ${difference}`,
    );
  }
  const body = name => {
    const bodies = sectionBodies(report.text, name);
    return bodies.length ? trimmed(bodies[0]) : null;
  };
  const view = body('Side issues found');
  if (
    view &&
    unfenced(view).join('\n') !==
      trimmed(findingsLines(findings, id).split('\n')).join('\n')
  ) {
    problems.push(
      `close.md's "## Side issues found" isn't what --findings prints now: record any side issue it adds with node scripts/task-next.mjs ${id} --record side-issue …, then paste --findings' output again`,
    );
  }
  const drafts = body('Drafted backlog entries');
  if (drafts) {
    const open = unansweredOf(findings, 'side-issue').map(r => r.id);
    const none = drafts.length === 1 && drafts[0] === 'None';
    const ids = none
      ? []
      : drafts.flatMap(line => /^Draft for ([SOD]\d+):$/.exec(line)?.[1] ?? []);
    if (!none && !/^Draft for [SOD]\d+:$/.test(drafts[0] ?? '')) {
      problems.push(
        `close.md's "## Drafted backlog entries" must hold None, or one "Draft for S<n>:" block per unanswered side issue`,
      );
    }
    const extra = [
      ...new Set(
        ids.filter((x, i) => !open.includes(x) || ids.indexOf(x) !== i),
      ),
    ];
    const missing = open.filter(x => !ids.includes(x));
    if (extra.length) {
      problems.push(
        `close.md drafts an entry for ${extra.join(', ')}, which ${extra.length === 1 ? "isn't" : "aren't"} an unanswered side issue`,
      );
    }
    if (missing.length) {
      problems.push(`close.md has no draft for ${missing.join(', ')}`);
    }
  }
  const sweep = body('Sweep');
  if (sweep && !sweep.length) {
    problems.push(`close.md's "## Sweep" is empty`);
  }
  const check = body('Commit check');
  if (
    check &&
    (check.length !== 1 ||
      (word === 'OK' && !check[0].startsWith('commit check: passed (')))
  ) {
    problems.push(
      `close.md's "## Commit check" must hold the commit check's one line`,
    );
  }
  return problems;
};

/**
 * Whether an audit covers `report` as it now stands: one holding the
 * report's SHA-256, made by a session after the report's writer in
 * `state.sessions` (any session when the writer has none). With `owner`, the
 * owner's audits count too.
 */
const coveredBy = (report, findings, state, owner = false) => {
  const index = stamp =>
    (state?.sessions ?? []).findIndex(s => stampedFor(s, stamp));
  const writer = index(report.stamp);
  return findings.audits.some(
    a =>
      a.sha256 === report.sha256 &&
      (a.by === 'session' ? writer < 0 || index(a) > writer : owner),
  );
};

/**
 * The reads `--done` requires of the current session, each of a report as it
 * now stands: check #1 audits the Build's reports (the analysis report, the
 * plan, build.md), a later Check the previous Check's report, and Close the
 * look's reports and the last Check's. At Close every other report but
 * close.md must also be covered by a later session's audit (coveredBy).
 */
const auditProblems = (state, reports, findings) => {
  const id = state.task;
  const step = label(state);
  const checks = reports.filter(r => r.stamp.phase === 'check');
  const required =
    state.phase === 'check'
      ? state.attempt === 1
        ? reports.filter(r => r.stamp.phase === 'build')
        : checks.filter(r => r.stamp.attempt < state.attempt).slice(-1)
      : [...reports.filter(r => r.stamp.phase === 'look'), ...checks.slice(-1)];
  const mine = findings.audits.filter(
    a => a.by === 'session' && stampedFor(a, state),
  );
  const problems = required.flatMap(report => {
    if (mine.some(a => a.sha256 === report.sha256)) {
      return [];
    }
    return [
      {
        file: report.file,
        text: mine.some(a => a.file === report.file)
          ? `${report.file} changed after ${step} audited it: read it again, then run node scripts/task-next.mjs ${id} --audited ${report.file}`
          : `${report.file} hasn't been read by ${step}: read it for side issues, record each with node scripts/task-next.mjs ${id} --record side-issue …, then run node scripts/task-next.mjs ${id} --audited ${report.file}`,
      },
    ];
  });
  if (state.phase === 'close') {
    for (const report of reports) {
      if (
        report.file !== 'close.md' &&
        !required.includes(report) &&
        !coveredBy(report, findings, state)
      ) {
        problems.push({
          file: report.file,
          text: `${report.file} was never read by a later session: read it, then run node scripts/task-next.mjs ${id} --audited ${report.file}`,
        });
      }
    }
  }
  return problems;
};

const requiredProblems = (state, reports) =>
  (REQUIRED_AT_BUILD[state.build] ?? [])
    .filter(([file]) => !reports.some(r => r.file === file))
    .map(([file, what]) => ({
      file,
      text: `no ${file} in doc-temp/tasks/${state.task}/: the Build saves its ${what} under that name`,
    }));

const readResult = (state, findings) => {
  const file = reportName(state);
  const id = state.task;
  const reports = reportFiles(id, state);
  const own = reports.find(report => report.file === file);
  const unknown = unknownFiles(id).map(name => ({
    file: name,
    text: `doc-temp/tasks/${id}/${name} isn't a file this workflow reads: put what it holds in ${file} and delete it`,
  }));
  if (!own) {
    return {
      word: 'BLOCKED',
      reason: [`no ${file}`, unknown.map(u => u.text).join('; ')]
        .filter(Boolean)
        .join('; also '),
      files: [file, ...unknown.map(u => u.file)],
    };
  }
  const { text } = own;
  const lines = trimmed(text.split(/\r?\n/));
  const match = /^RESULT: (\w+)$/.exec(lines.at(-1) ?? '');
  let word = match?.[1];
  let reason = null;
  if (!match) {
    word = 'BLOCKED';
    reason = `no result line in ${file}`;
  } else if (!PHASES[state.phase].results.includes(word)) {
    reason = `${word} is not a ${state.phase} result`;
    word = 'BLOCKED';
  } else if (word === 'BLOCKED') {
    reason = lines.at(-2) ?? null;
  }
  const stamp = { phase: state.phase, attempt: state.attempt };
  const checked =
    state.phase === 'build'
      ? reports.filter(report => report.stamp.phase === 'build')
      : [{ ...own, stamp, sections: PHASES[state.phase].sections }];
  const withFile = report => problem => ({ ...problem, file: report.file });
  const problems = [
    ...checked.flatMap(report =>
      sectionProblems(id, report, findings).map(withFile(report)),
    ),
    ...(state.phase === 'build' ? requiredProblems(state, reports) : []),
    ...(state.phase === 'close'
      ? [
          ...closeShapeProblems(id, own, findings, word).map(problem => ({
            file,
            text: problem,
          })),
          ...reports
            .filter(report => report.file !== file)
            .flatMap(report =>
              sectionProblems(id, report, findings)
                .filter(problem => !problem.missing)
                .map(withFile(report)),
            ),
        ]
      : []),
    ...(['check', 'close'].includes(state.phase)
      ? auditProblems(state, reports, findings)
      : []),
    ...unknown,
  ];
  if (
    word === 'REOPEN' &&
    !findings.records.some(r => r.kind === 'defect' && stampedFor(r, stamp))
  ) {
    problems.push({
      file,
      text: `look.md ends REOPEN, but no in-task defect is recorded: record each with node scripts/task-next.mjs ${state.task} --record defect …`,
    });
  }
  if (!problems.length) {
    return { word, reason, files: [file] };
  }
  const found = problems.map(problem => problem.text).join('; ');
  const files = [
    ...new Set([
      ...(word === 'BLOCKED' ? [file] : []),
      ...problems.map(problem => problem.file),
    ]),
  ];
  return word === 'BLOCKED'
    ? {
        word,
        reason: `${(reason ?? 'see its report').replace(/\.$/, '')}; also ${found}`,
        files,
      }
    : { word: 'BLOCKED', reason: found, files };
};

const sessionName = (id, phase, attempt) =>
  phase === 'check' ? `${id} · check #${attempt}` : `${id} · ${phase}`;

const launch = (
  state,
  phase,
  attempt,
  skill = `task-${phase}`,
  onNoId = null,
) => {
  const name = sessionName(state.task, phase, attempt);
  const baseline = phase === 'check' || phase === 'look' ? changeHash() : null;
  const lookStart =
    phase === 'look'
      ? {
          head: gitHead(),
          config: localConfig(),
          docTemp: docTempHashes(),
          ignored: ignoredPaths(),
          memory: memoryHashes(),
        }
      : null;
  const output = claude([
    '--bg',
    '--name',
    name,
    '--permission-mode',
    'auto',
    `/${skill} ${state.task}`,
  ]);
  const shortId = /backgrounded · ([0-9a-f]+)/.exec(output)?.[1];
  if (!shortId) {
    const reason = `no session id from claude --bg: ${output.trim()}`;
    onNoId?.(reason);
    stop(
      state,
      reason,
      `node scripts/task-next.mjs ${state.task} --from ${phase}`,
    );
  }
  const listed = agents();
  state.phase = phase;
  state.attempt = attempt;
  state.status = 'running';
  state.changeHashAtLaunch = baseline;
  if (lookStart) {
    state.lookStart = lookStart;
  }
  state.sessions.push({
    phase,
    attempt,
    id: shortId,
    sessionId: listed.find(a => a.id === shortId)?.sessionId ?? null,
    startedAt: new Date().toISOString(),
    result: null,
  });
  const stopped = stopFinished(state, listed, shortId);
  saveState(state);
  return { id: shortId, stopped };
};

const started = ({ id, stopped }) =>
  `started (${id})${stopped.length ? `; stopped ${stopped.join(', ')}` : ''}`;

const tryStop = id => {
  try {
    claude(['stop', id]);
    return null;
  } catch (error) {
    return String(error.stderr || error.message).trim();
  }
};

/**
 * Stops the task's earlier background sessions that have handed off (their
 * `--done` recorded a result), so an idle phase doesn't hold its process until
 * `--clean`. The CLI's `state` isn't read, because it can list a finished turn
 * as `blocked` or `working`. A session that is mid-reply (`status: "busy"`),
 * the session running this command, and Close are never stopped.
 */
const stopFinished = (state, listed, keepId) => {
  const caller = process.env.CLAUDE_CODE_SESSION_ID;
  const stopped = [];
  for (const session of state.sessions) {
    if (
      !session.id ||
      !session.result ||
      session.id === keepId ||
      session.phase === 'close' ||
      session.stoppedAt ||
      (caller && session.sessionId === caller)
    ) {
      continue;
    }
    const agent = listed.find(
      a => a.id === session.id && a.kind === 'background',
    );
    if (!agent || agent.state === 'stopped' || agent.status === 'busy') {
      continue;
    }
    const failure = tryStop(session.id);
    if (failure) {
      say(
        `${state.task} · could not stop ${label(session)} (${session.id}): ${failure}`,
      );
      continue;
    }
    session.stoppedAt = new Date().toISOString();
    stopped.push(label(session));
  }
  return stopped;
};

const stop = (state, reason, hint = continueHint(state)) => {
  state.status = 'stopped';
  state.stopReason = reason;
  saveState(state);
  throw new Exit(
    1,
    `${state.task} · stopped: ${reason.replace(/\.$/, '')}. Continue: ${hint}`,
  );
};

const attach = session => (session?.id ? ` (claude attach ${session.id})` : '');

const continueHint = state =>
  state.phase === 'build'
    ? `run node scripts/task-next.mjs ${state.task} --done build again in the Build session${attach(current(state))}`
    : `node scripts/task-next.mjs ${state.task} --from ${state.phase}`;

const reportHint = (state, files) => {
  const fix = `fix ${files.join(' and ')} and run node scripts/task-next.mjs ${state.task} --done ${state.phase} again`;
  return state.phase === 'build'
    ? `${fix} in the Build session${attach(current(state))}`
    : `${fix} in that session${attach(current(state))}, or start a new one with node scripts/task-next.mjs ${state.task} --from ${state.phase}`;
};

const readLock = () => (existsSync(LOCK) ? readJson(LOCK) : null);

const takeLock = id => {
  mkdirSync(TASKS, { recursive: true });
  try {
    const fd = openSync(LOCK, 'wx');
    writeSync(
      fd,
      JSON.stringify({ task: id, startedAt: new Date().toISOString() }),
    );
    closeSync(fd);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') {
      return false;
    }
    throw error;
  }
};

const staleReason = lock => {
  const holder = loadState(lock.task);
  if (!holder) {
    return existsSync(taskDir(lock.task))
      ? `${lock.task} has no state.json`
      : `${lock.task} has no task folder`;
  }
  return holder.status === 'awaiting commit' && changedPaths().length === 0
    ? `${lock.task} is awaiting commit and the tree is clean`
    : null;
};

/**
 * Frees a lock whose holder no longer needs it: the holder is "awaiting commit"
 * and the tree is clean (committed or reverted), or its task folder is gone.
 * Every command runs this first, so a finished task never blocks the next one.
 */
const freeStaleLock = () => {
  const lock = readLock();
  const freedBecause = lock && staleReason(lock);
  if (freedBecause) {
    unlinkSync(LOCK);
    say(`${lock.task} · edit lock freed (${freedBecause})`);
  }
};

const summaryOf = (findings, text) => {
  const routine = (
    decisionRows(
      trimmed(sectionBodies(text, 'Decisions taken for you').flat()),
    ) ?? []
  ).filter(row => plain(row[2]) === 'routine');
  const sideIssues = findings.records.filter(
    r =>
      r.kind === 'side-issue' && findings.answers.get(r.id)?.value !== 'same',
  );
  const settled = r => {
    const given = findings.answers.get(r.id);
    return (
      given?.value === 'confirmed' ||
      (given?.value === 'fixed' && given.by === 'owner')
    );
  };
  return {
    decisions: routine.length,
    planChanges: routine.filter(row => plain(row[1]).startsWith('plan change:'))
      .length,
    sideIssues: sideIssues.length,
    newSideIssues: sideIssues.filter(r => isOpen(findings, r)).length,
    fixedSideIssues: sideIssues.filter(settled).length,
    outsideGit: findings.records.filter(r => r.kind === 'outside-git').length,
  };
};

const reviewLine = summary => {
  const {
    decisions,
    planChanges,
    sideIssues,
    newSideIssues,
    fixedSideIssues,
    outsideGit,
  } = summary;
  const parts = [
    decisions
      ? `Review the ${plural(decisions, 'decision')} taken for you${planChanges ? ` (${plural(planChanges, 'plan change')})` : ''} in close.md.`
      : 'Review the decisions in close.md.',
    !sideIssues
      ? 'No side issues found.'
      : newSideIssues
        ? `${plural(sideIssues, 'side issue')} found (${newSideIssues} new); Close asks you where to record the new ones.`
        : `${plural(sideIssues, 'side issue')} found, none new.`,
  ];
  if (fixedSideIssues) {
    parts.push(`${fixedSideIssues} fixed and confirmed in this run.`);
  }
  if (outsideGit) {
    parts.push(
      `${plural(outsideGit, 'change')} outside git listed in close.md.`,
    );
  }
  return parts.join(' ');
};

/**
 * Stops the emulator and Metro that Task Scheduler started, through
 * `dev-services.mjs stop`, and sums up what it printed. A failure is reported,
 * never thrown: a task's devices are housekeeping, not part of its result.
 */
const stopDevices = () => {
  const result = spawnSync(process.execPath, [DEV_SERVICES, 'stop'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  const lines = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    .split(/\r?\n/)
    .map(line => line.replace(/^\d\d:\d\d /, '').trim())
    .filter(Boolean);
  if (result.status !== 0) {
    return `couldn't stop (${lines.at(-1) ?? result.error?.code ?? `exit ${result.status}`})`;
  }
  return lines.every(line => line.endsWith(': not running'))
    ? 'none running'
    : lines.map(line => line.replace(': ', ' ')).join(', ');
};

const lookEditRoutes = id =>
  `revert its edits and run node scripts/task-next.mjs ${id} --from look, or keep them and run node scripts/task-next.mjs ${id} --from check so a Check verifies them`;

const lookChanges = state => {
  const start = state.lookStart;
  const changes = [];
  if (state.changeHashAtLaunch && changeHash() !== state.changeHashAtLaunch) {
    changes.push({ key: 'files' });
  }
  if (start && gitHead() !== start.head) {
    changes.push({ key: 'head' });
  }
  if (start && localConfig().join('\n') !== start.config.join('\n')) {
    changes.push({ key: 'config' });
  }
  const docTemp = start?.docTemp && hashChanges(start.docTemp, docTempHashes());
  if (docTemp) {
    changes.push({ key: 'docTemp', detail: docTemp });
  }
  const ignored = start?.ignored
    ? ignoredPaths().filter(
        path => !start.ignored.includes(path) && !REGENERATED.test(path),
      )
    : [];
  if (ignored.length) {
    changes.push({ key: 'ignored', detail: ignored.join(', ') });
  }
  const memory =
    start && 'memory' in start && hashChanges(start.memory, memoryHashes());
  if (memory) {
    changes.push({ key: 'memory', detail: memory });
  }
  return changes;
};

const done = (id, phase) => {
  const state = loadState(id);
  if (!state) {
    throw new Exit(
      2,
      phase === 'build'
        ? `${id} has no state; a Build runs node scripts/task-next.mjs ${id} --begin first`
        : `${id} has no state; start it with /task-build ${id}`,
    );
  }
  if (FINISHED.includes(state.status)) {
    throw new Exit(
      1,
      phase === 'build'
        ? `${finishedRun(id, state)}, then type /task-build ${id} again`
        : finishedRun(id, state),
    );
  }
  if (state.phase !== phase || !['running', 'stopped'].includes(state.status)) {
    throw new Exit(
      2,
      `${id} is at ${state.phase} (${state.status}), not ${phase}`,
    );
  }
  const caller = callerSession(state);
  const session = current(state);
  if (caller && caller !== session && (caller.id || caller.phase === phase)) {
    throw new Exit(
      2,
      `${id} · this session is ${label(caller)}, but the run is at ${label(state)}; nothing done`,
    );
  }
  state.status = 'running';
  state.stopReason = null;
  const findings = findingsOf(id);
  const result = readResult(state, findings);
  let { word } = result;
  if (word === 'PASSED' && !session?.unchangedPassed) {
    word = 'FIXED';
  }
  if (session) {
    session.result = word;
  }
  const step = label(state);
  const halt = (reason, hint) => {
    if (phase === 'close') {
      state.closeStoppedHash = changeHash();
    }
    stop(state, reason, hint);
  };
  if (phase === 'look') {
    const changes = lookChanges(state);
    if (changes.length) {
      const what = {
        files: () => 'changed files',
        head: () => 'moved HEAD',
        config: () => 'changed git config',
        docTemp: detail => `wrote under doc-temp (${detail})`,
        ignored: detail => `added ignored paths (${detail})`,
        memory: detail => `changed Claude Code memory (${detail})`,
      };
      const blocked =
        word === 'BLOCKED'
          ? ` (it also reported BLOCKED: ${(result.reason ?? 'see its report').replace(/\.$/, '')})`
          : '';
      halt(
        `the look ${listOf(changes.map(({ key, detail }) => what[key](detail)))}; it must only report${blocked}`,
        lookEditRoutes(id),
      );
    }
  }
  if (word === 'BLOCKED') {
    if (session) {
      session.blockedReason = result.reason ?? 'see its report';
    }
    halt(
      `${step} blocked: ${result.reason ?? 'see its report'}`,
      reportHint(state, result.files),
    );
  }
  const open = unansweredOf(findings, 'defect');
  const openIds = open.map(r => r.id).join(', ');
  const isAre = open.length === 1 ? 'is' : 'are';
  const provisional = provisionalFixes(findings);
  const provisionalIds = provisional.map(r => r.id).join(', ');
  if (phase === 'build') {
    const next = launch(state, 'check', nextAttempt(state, 'check'));
    say(`${id} · build OK → check #${state.attempt} ${started(next)}`);
  } else if (phase === 'check' && word === 'PASSED') {
    if (open.length) {
      halt(
        `${step} passed with ${openIds} open: fix it and answer fixed, or ask the owner and answer not-a-defect`,
        reportHint(state, [reportName(state)]),
      );
    }
    if (provisional.length) {
      const fixers = [
        ...new Set(provisional.map(r => label(findings.answers.get(r.id)))),
      ];
      halt(
        `${step} passed with ${provisionalIds} fixed by ${listOf(fixers)} and not confirmed: check each fix and answer confirmed "<how you verified it>", or reopened "<what is still wrong>" and fix it`,
        reportHint(state, [reportName(state)]),
      );
    }
    state.verifiedHash = changeHash();
    const nextPhase = state.sessions.some(s => s.phase === 'look')
      ? 'close'
      : 'look';
    const next = launch(state, nextPhase, nextAttempt(state, nextPhase));
    say(`${id} · ${step} PASSED → ${label(state)} ${started(next)}`);
  } else if (phase === 'check') {
    const attempt = nextAttempt(state, 'check');
    if (attempt > MAX_CHECKS) {
      halt(`${MAX_CHECKS} checks without a PASSED`);
    }
    const next = launch(state, 'check', attempt);
    say(`${id} · ${step} FIXED → check #${attempt} ${started(next)}`);
  } else if (phase === 'look') {
    if (word === 'OK' && !open.length) {
      const next = launch(state, 'close', nextAttempt(state, 'close'));
      say(`${id} · ${step} OK → ${label(state)} ${started(next)}`);
    } else {
      const attempt = nextAttempt(state, 'check');
      if (session) {
        session.result = 'REOPEN';
      }
      if (attempt > MAX_CHECKS) {
        halt(
          `the look reopened after ${MAX_CHECKS} checks`,
          `node scripts/task-next.mjs ${id} --from check, so a Check fixes the look's in-task defects`,
        );
      }
      const next = launch(state, 'check', attempt);
      const why =
        word === 'OK'
          ? `${step} OK, but ${openIds} ${isAre} open`
          : `${step} REOPEN`;
      say(`${id} · ${why} → check #${attempt} ${started(next)}`);
    }
  } else {
    if (open.length) {
      halt(
        `in-task defect${open.length === 1 ? '' : 's'} ${openIds} ${isAre} open`,
        `node scripts/task-next.mjs ${id} --from check, so a Check fixes ${open.length === 1 ? 'it' : 'them'}`,
      );
    }
    if (provisional.length) {
      halt(
        `${provisionalIds} ${provisional.length === 1 ? 'is' : 'are'} fixed but not confirmed`,
        `node scripts/task-next.mjs ${id} --from check, so a Check confirms ${provisional.length === 1 ? 'it' : 'them'}`,
      );
    }
    const closeReport = readFileSync(join(taskDir(id), 'close.md'), 'utf8');
    const message = commitMessage(
      sectionBodies(closeReport, 'Commit message')[0],
    );
    const [subject, ...body] = message.split('\n');
    if (body.length && body[0].trim() !== '') {
      body.unshift('');
      say(`${id} · commit message: added the blank line after the subject`);
    }
    writeFileSync(
      join(taskDir(id), 'commit-message.txt'),
      `${[subject, ...body].join('\n')}\n`,
    );
    state.status = 'awaiting commit';
    state.summary = summaryOf(findings, closeReport);
    const stopped = stopFinished(state, agents(), session?.id);
    saveState(state);
    const devices = stopDevices();
    const tail = stopped.length ? `; stopped ${stopped.join(', ')}` : '';
    say(
      `${id}: awaiting commit. ${reviewLine(state.summary)} Devices: ${devices}. Attach: claude attach ${session?.id ?? '?'}. Message: doc-temp/tasks/${id}/commit-message.txt. After committing: node scripts/task-next.mjs ${id} --clean${tail}`,
    );
  }
};

const localConfig = () =>
  git(['config', '--local', '--list'])
    .split(/\r?\n/)
    .filter(line => line && !/^branch\.[^=]*\.vscode-merge-base=/.test(line))
    .sort();

const ignoredPaths = () =>
  git([
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
    '-z',
  ])
    .split('\0')
    .filter(Boolean)
    .sort();

const sha256 = data => createHash('sha256').update(data).digest('hex');

const refList = () =>
  git(['for-each-ref', '--format=%(refname)'])
    .split(/\r?\n/)
    .filter(ref => ref && ref !== 'refs/stash')
    .sort();

const globalConfig = () => {
  const result = gitExit(['config', '--global', '--list']);
  return result.status === 0
    ? result.stdout.split(/\r?\n/).filter(Boolean).sort()
    : [];
};

const worktreeList = () =>
  git(['worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length))
    .sort();

const stashCount = () =>
  git(['stash', 'list']).split(/\r?\n/).filter(Boolean).length;

const hooksDir = () =>
  join(resolve(ROOT, git(['rev-parse', '--git-dir']).trim()), 'hooks');

const dirHashes = (dir, keep) =>
  Object.fromEntries(
    (existsSync(dir) ? readdirSync(dir) : [])
      .filter(name => keep(name) && statSync(join(dir, name)).isFile())
      .sort()
      .map(name => [name, sha256(readFileSync(join(dir, name)))]),
  );

const treeHashes = (dir, keep, skip = () => false, prefix = '') => {
  const hashes = {};
  for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
    const path = join(dir, name);
    if (skip(path)) {
      continue;
    }
    const key = prefix ? `${prefix}/${name}` : name;
    const info = statSync(path);
    if (info.isDirectory()) {
      Object.assign(hashes, treeHashes(path, keep, skip, key));
    } else if (info.isFile() && keep(name)) {
      hashes[key] = sha256(readFileSync(path));
    }
  }
  return hashes;
};

const memoryHashes = () =>
  existsSync(MEMORY_DIR)
    ? treeHashes(MEMORY_DIR, name => name.endsWith('.md'))
    : null;

const docTempHashes = () =>
  treeHashes(
    DOC_TEMP,
    () => true,
    path => [resolve(TASKS), resolve(BACKLOG)].includes(resolve(path)),
  );

const claudeHomeHashes = () =>
  dirHashes(CLAUDE_HOME, name => CLAUDE_HOME_FILES.includes(name));

const startingPoint = id => {
  mkdirSync(taskDir(id), { recursive: true });
  copyFileSync(BACKLOG, join(taskDir(id), 'backlog-at-start.md'));
  return {
    beginHead: gitHead(),
    config: localConfig(),
    ignored: ignoredPaths(),
    backlogHash: sha256(readFileSync(BACKLOG)),
    refs: refList(),
    stash: stashCount(),
    hooks: dirHashes(hooksDir(), name => !name.endsWith('.sample')),
    memory: memoryHashes(),
    hidden: hiddenFiles(),
    docTemp: docTempHashes(),
    globalConfig: globalConfig(),
    claudeHome: claudeHomeHashes(),
    worktrees: worktreeList(),
    at: new Date().toISOString(),
  };
};

const lockCommand = id => {
  const state = loadState(id);
  if (!state) {
    throw new Exit(
      1,
      `${id} · no run begun: run node scripts/task-next.mjs ${id} --begin first`,
    );
  }
  if (FINISHED.includes(state.status)) {
    throw new Exit(
      1,
      `${finishedRun(id, state)}, then type /task-build ${id} again`,
    );
  }
  if (state.phase !== 'build') {
    const resume =
      state.status === 'awaiting commit'
        ? ''
        : `continue it with node scripts/task-next.mjs ${id} --from ${state.phase}, or `;
    throw new Exit(
      1,
      `${id} · doc-temp/tasks/${id}/ holds a run at ${label(state)} (${state.status}); ${resume}end it with node scripts/task-next.mjs ${id} --clean once its change is committed or --discard once it is reverted, then type /task-build ${id} again`,
    );
  }
  const held = readLock();
  if (held?.task !== id && !takeLock(id)) {
    throw new Exit(1, inProgress(readLock()?.task ?? held?.task, id));
  }
  const dirty = changedPaths();
  if (dirty.length) {
    if (held?.task !== id) {
      unlinkSync(LOCK);
    }
    throw new Exit(
      1,
      `${id} · the tree has changes no task holds: ${dirty.join(', ')}`,
    );
  }
  state.status = 'running';
  state.baseline ??= startingPoint(id);
  state.baseline.head ??= gitHead();
  saveState(state);
  say(`${id} · edit lock taken`);
  const { beginHead, head } = state.baseline;
  const commits =
    beginHead && head !== beginHead
      ? git(['log', '--oneline', `${beginHead}..${head}`]).trim()
      : '';
  if (commits) {
    say(
      `${id} · commits since --begin: ${commits.split(/\r?\n/).join('; ')}; --discard compares with the commit at --begin`,
    );
  }
};

const inProgress = (holder, id) => {
  const holding = holder ? loadState(holder) : null;
  const where = holding
    ? `${label(holding)}, ${holding.status}`
    : 'no task folder';
  return `${holder} is in progress (${where}); finish or clean it before ${id}`;
};

/**
 * Another task that still holds the edit lock, or whose phase is running or
 * stopped. A cleaned task, or one awaiting commit on a clean tree (its lock
 * already freed by freeStaleLock), is finished.
 */
const otherInProgress = id => {
  const holder = readLock()?.task;
  if (holder && holder !== id) {
    return holder;
  }
  return (
    taskIds().find(
      other =>
        other !== id &&
        ['running', 'stopped'].includes(loadState(other)?.status),
    ) ?? null
  );
};

const needsDeviceCommand = id => {
  const paths = devicePaths();
  if (!paths.length) {
    console.log('device: no');
    return;
  }
  const record = id ? loadState(id)?.device : null;
  if (record && record.hash === deviceHash(paths)) {
    console.log(`device: no (unchanged since ${record.by}'s device run)`);
    return;
  }
  console.log(`device: yes (${paths[0]})`);
};

const devicePassedCommand = id => {
  const state = loadState(id);
  if (!state) {
    throw new Exit(2, `${id} has no state; start it with /task-build ${id}`);
  }
  const by = label(state);
  state.device = {
    hash: deviceHash(devicePaths()),
    by,
    at: new Date().toISOString(),
  };
  saveState(state);
  say(`${id} · device run recorded (${by})`);
};

/**
 * The PATH a program started from the Start menu gets, which VS Code and the
 * git hooks it runs inherit: the registry's machine PATH, then the user's. A
 * shell's own PATH can put another Node first, such as a version manager's.
 */
const commitPath = () => {
  if (process.env.TASK_COMMIT_PATH) {
    return process.env.TASK_COMMIT_PATH;
  }
  if (process.platform !== 'win32') {
    return process.env.PATH ?? '';
  }
  try {
    return execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')",
      ],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true },
    ).trim();
  } catch (error) {
    throw new Exit(
      2,
      `commit check couldn't read the PATH your commits use (${error.code ?? `exit ${error.status}`})`,
    );
  }
};

const fileHashes = () =>
  new Map(
    changedFiles().map(path => [
      path,
      existsSync(join(ROOT, path))
        ? createHash('sha256')
            .update(readFileSync(join(ROOT, path)))
            .digest('hex')
        : null,
    ]),
  );

const outputTail = result =>
  `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    .split(/\r?\n/)
    .filter(line => line.trim())
    .slice(-20)
    .join('\n');

/**
 * Runs the pre-commit hook over the whole change, as the owner's commit will:
 * every changed and untracked file goes into a copy of the index, the hook
 * runs against that copy under commitPath(), and `git write-tree` follows, as
 * in `git commit`. The owner's own index, staging and stash are left alone.
 * TASK_GIT_HOOK replaces `git hook run pre-commit` (a `.mjs` runs through node).
 */
const commitCheckCommand = () => {
  const started = Date.now();
  const before = changeHash();
  const files = fileHashes();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^path$/i.test(key)),
  );
  env[process.platform === 'win32' ? 'Path' : 'PATH'] = commitPath();
  const temp = resolve(
    ROOT,
    git(['rev-parse', '--git-path', 'task-commit-check.index']).trim(),
  );
  env.GIT_INDEX_FILE = temp;
  env.FORCE_COLOR = '0';
  env.NO_COLOR = '1';
  const probe = spawnSync(
    'node',
    ['-p', 'process.execPath + " " + process.version'],
    { env, encoding: 'utf8', windowsHide: true },
  );
  const nodeUsed = probe.stdout?.trim() || 'node not found';
  const hookStandIn = process.env.TASK_GIT_HOOK;
  const [file, args] = !hookStandIn
    ? ['git', ['hook', 'run', 'pre-commit']]
    : hookStandIn.endsWith('.mjs')
      ? [process.execPath, [hookStandIn]]
      : [hookStandIn, []];
  try {
    const index = resolve(
      ROOT,
      git(['rev-parse', '--git-path', 'index']).trim(),
    );
    try {
      copyFileSync(index, temp);
    } catch (error) {
      throw new Exit(2, `commit check couldn't copy the index (${error.code})`);
    }
    git(['add', '-A'], env);
    const hook = spawnSync(file, args, {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (hook.error) {
      throw new Exit(
        2,
        `commit check couldn't run the hook (${hook.error.code})`,
      );
    }
    if (hook.status !== 0) {
      throw new Exit(
        1,
        `commit check: the hook failed (exit ${hook.status}) under ${nodeUsed}\n${outputTail(hook)}`,
      );
    }
    const tree = spawnSync('git', ['write-tree'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (tree.status !== 0) {
      throw new Exit(
        1,
        `commit check: git write-tree failed after the hook: ${outputTail(tree)}`,
      );
    }
  } finally {
    rmSync(temp, { force: true });
  }
  if (changeHash() !== before) {
    const after = fileHashes();
    const rewritten = [...new Set([...files.keys(), ...after.keys()])].filter(
      path => files.get(path) !== after.get(path),
    );
    throw new Exit(
      1,
      `commit check: the hook rewrote ${rewritten.join(', ')}; the rewrite is kept`,
    );
  }
  say(
    `commit check: passed (${nodeUsed}, ${Math.round((Date.now() - started) / 1000)} s)`,
  );
};

const unchangedCommand = id => {
  const state = loadState(id);
  if (!state || state.phase !== 'check') {
    throw new Exit(2, `${id} is not in a check`);
  }
  const same = changeHash() === state.changeHashAtLaunch;
  const session = current(state);
  if (session) {
    session.unchangedPassed = same;
  }
  saveState(state);
  console.log(
    same
      ? 'unchanged since this check started'
      : 'changed since this check started',
  );
  if (!same) {
    throw new Exit(1, '');
  }
};

/**
 * The run's sessions to remove: each session of `state` with an id, and each
 * listed session named `<ID> · …` that the state doesn't hold, labelled by its
 * name after the prefix. A session whose removal failed in an earlier run is
 * found only by its name, since no state lists it any more.
 */
const taskSessions = (id, state, listed) => {
  const own = (state?.sessions ?? [])
    .filter(session => session.id)
    .map(session => ({
      id: session.id,
      sessionId: session.sessionId,
      label: label(session),
    }));
  const prefix = `${id} · `;
  const named = (listed ?? [])
    .filter(
      agent =>
        agent.id &&
        agent.name?.startsWith(prefix) &&
        !own.some(session => session.id === agent.id),
    )
    .map(agent => ({
      id: agent.id,
      sessionId: agent.sessionId,
      label: agent.name.slice(prefix.length),
    }));
  return [...own, ...named];
};

const warnLeftSessions = id => {
  for (const session of taskSessions(id, null, listAgents())) {
    say(
      `${id} · session left from an earlier run: ${session.id} (${session.label}); remove it with claude rm ${session.id}`,
    );
  }
};

/**
 * Removes the given background sessions and returns the labels it removed and
 * the ids still listed afterwards. A session no longer listed is already
 * gone, and a running one is stopped first. The session running this command
 * is never removed: it can't remove itself, so it is reported and counted as
 * left.
 */
const removeSessions = (id, sessions, before) => {
  const caller = process.env.CLAUDE_CODE_SESSION_ID;
  const failures = new Map();
  const attempted = [];
  const left = [];
  for (const session of sessions) {
    if (caller && session.sessionId === caller) {
      say(
        `${id} · this session (${session.id}) stays: /exit it, or run claude rm ${session.id} from another terminal`,
      );
      left.push(session.id);
      continue;
    }
    const agent = before?.find(a => a.id === session.id);
    if (before && !agent) {
      continue;
    }
    const stopFailure = agent?.pid ? tryStop(session.id) : null;
    try {
      claude(['rm', session.id]);
    } catch (error) {
      failures.set(session.id, String(error.stderr || error.message).trim());
    }
    if (stopFailure && !failures.has(session.id)) {
      failures.set(session.id, stopFailure);
    }
    attempted.push(session);
  }
  const after = listAgents();
  const removed = [];
  for (const session of attempted) {
    if (after && !after.some(a => a.id === session.id)) {
      removed.push(session.label);
      continue;
    }
    const reason =
      failures.get(session.id) ??
      (after ? 'still listed' : "couldn't list sessions to confirm");
    say(
      `${id} · could not remove ${session.label} (${session.id}): ${reason.replace(/\.$/, '')}. Remove it with: claude rm ${session.id}`,
    );
    left.push(session.id);
  }
  return { removed, left };
};

const removeRunSessions = (id, state) => {
  const listed = listAgents();
  const { removed, left } = removeSessions(
    id,
    taskSessions(id, state, listed),
    listed,
  );
  if (removed.length) {
    say(`${id} · removed ${removed.join(', ')}`);
  }
  return left;
};

const oldestFile = dir =>
  new Date(
    Math.min(
      ...readdirSync(dir).map(name => statSync(join(dir, name)).mtimeMs),
    ),
  ).toISOString();

/**
 * Moves the task folder to `_archive/<ID>-<date the run started>`, adding
 * `-2`, `-3`… while that name is taken; a folder without state is dated by
 * its oldest file. Returns the name, or the failure message when Windows
 * refuses the move (a file open in the folder). Callers save the state first,
 * so the same command run again only moves the folder.
 */
const archiveRun = state => {
  const base = `${state.task}-${localDate(state.sessions?.[0]?.startedAt ?? state.baseline?.at ?? oldestFile(taskDir(state.task)))}`;
  let name = base;
  for (let n = 2; existsSync(join(ARCHIVE, name)); n++) {
    name = `${base}-${n}`;
  }
  mkdirSync(ARCHIVE, { recursive: true });
  try {
    renameSync(taskDir(state.task), join(ARCHIVE, name));
    return { name, failure: null };
  } catch (error) {
    if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
      throw error;
    }
    return {
      name: null,
      failure: `${state.task} · couldn't move doc-temp/tasks/${state.task}/ (${error.code}): close any file open in it and run the same command again`,
    };
  }
};

const hiddenFiles = () =>
  git(['ls-files', '-v', '-z'])
    .split('\0')
    .filter(entry => /^[a-zS] /.test(entry))
    .map(entry => ({
      path: entry.slice(2),
      flag: /^[sS]/.test(entry) ? 'skip-worktree' : 'assume-unchanged',
    }));

const hiddenLine = ({ path, flag }) =>
  `hidden from git status: ${path} (${flag}); undo: git update-index --no-${flag} ${path}`;

const startCommit = state =>
  state?.baseline?.beginHead ?? state?.baseline?.head;

const hiddenSinceStart = state => {
  const before = state?.baseline?.hidden;
  return hiddenFiles().filter(
    file =>
      !before?.some(old => old.path === file.path && old.flag === file.flag),
  );
};

const notBackAtStart = (id, state) => {
  const head = startCommit(state);
  const problems = [];
  if (head) {
    if (gitExit(['cat-file', '-e', `${head}^{commit}`]).status !== 0) {
      throw new Exit(
        2,
        `${id} · the run's starting commit ${head} no longer exists`,
      );
    }
    const diff = gitExit(['diff', '--quiet', head, 'HEAD']);
    if (diff.status === 1) {
      problems.push(
        'changed since the start:',
        git(['diff', '--stat', head, 'HEAD']).trimEnd(),
      );
    } else if (diff.status !== 0) {
      throw new Exit(
        2,
        `git diff failed: ${String(diff.stderr || diff.error?.message).trim()}`,
      );
    }
  }
  const dirty = changedPaths();
  if (dirty.length) {
    problems.push(`uncommitted: ${dirty.join(', ')}`);
  }
  problems.push(...hiddenSinceStart(state).map(hiddenLine));
  return problems.length
    ? [
        `${id} · the repo isn't back where the run started${head ? ` (${head.slice(0, 7)})` : ''}:`,
        ...problems,
        `Revert them, then run --discard again. If a commit isn't this run's, end the run with node scripts/task-next.mjs ${id} --clean instead.`,
      ]
    : [];
};

/**
 * Ignored paths any run may add (doc-temp/ and build outputs the project's own
 * commands regenerate); listing them would bury the changes that matter.
 */
const REGENERATED =
  /^(doc-temp|coverage|android\/(.+\/)?build|android\/\.gradle|android\/\.kotlin|android\/app\/\.cxx)(\/|$)/;

const configChanges = (before, after, scope = 'local') => {
  const what = scope === 'local' ? 'git config' : 'global git config';
  const group = lines => {
    const keys = new Map();
    for (const line of lines) {
      const at = line.indexOf('=');
      const key = at < 0 ? line : line.slice(0, at);
      keys.set(key, [
        ...(keys.get(key) ?? []),
        at < 0 ? '' : line.slice(at + 1),
      ]);
    }
    return keys;
  };
  const was = group(before);
  const now = group(after);
  const quote = value => (/\s/.test(value) ? `"${value}"` : value);
  return [...new Set([...was.keys(), ...now.keys()])].sort().flatMap(key => {
    const old = was.get(key) ?? [];
    if (old.join('\0') === (now.get(key) ?? []).join('\0')) {
      return [];
    }
    if (!old.length) {
      return [
        `${what}: ${key} was added; undo: git config --${scope} --unset-all ${key}`,
      ];
    }
    const removed = scope === 'global' && !(now.get(key) ?? []).length;
    return old.length === 1
      ? [
          `${what}: ${key} ${removed ? 'was removed' : 'changed'}; undo: git config --${scope} ${key} ${quote(old[0])}`,
        ]
      : [
          `${what}: ${key} changed; edit ${scope === 'local' ? '.git/config' : 'the global git config'}: ${key} was ${old.join(', ')}`,
        ];
  });
};

const hashChanges = (before, after) => {
  const was = before ?? {};
  const now = after ?? {};
  const parts = [
    ['added', Object.keys(now).filter(name => !(name in was))],
    [
      'changed',
      Object.keys(now).filter(name => name in was && was[name] !== now[name]),
    ],
    ['removed', Object.keys(was).filter(name => !(name in now))],
  ].filter(([, names]) => names.length);
  return parts.map(([what, names]) => `${what} ${names.join(', ')}`).join('; ');
};

/**
 * What changed outside git since the run's starting point, for the owner to
 * undo: commits since the start (--discard only), local git config, new
 * ignored paths, the backlog, refs, stash entries, `.git/hooks`, Claude Code
 * memory, `doc-temp/`, global git config, `~/.claude` settings, worktrees,
 * files an index flag set during the run hides (--clean only; --discard
 * refuses them), then each outside-git record. A starting point recorded
 * before some of these gets one "not recorded" line naming them.
 */
const driftLines = (state, mode, findings, folder) => {
  const lines = [];
  const base = state.baseline;
  if (base) {
    const start = startCommit(state);
    if (mode === 'discard' && start) {
      const commits = git(['log', '--oneline', `${start}..HEAD`]).trim();
      if (commits) {
        lines.push(
          `commits since the start (no net change): ${commits.split(/\r?\n/).join('; ')}`,
        );
      }
    }
    lines.push(...configChanges(base.config, localConfig()));
    const ignored = ignoredPaths().filter(
      path => !base.ignored.includes(path) && !REGENERATED.test(path),
    );
    if (ignored.length) {
      lines.push(`new ignored paths since the start: ${ignored.join(', ')}`);
    }
    if (
      existsSync(BACKLOG) &&
      sha256(readFileSync(BACKLOG)) !== base.backlogHash
    ) {
      const filed = findings.records.filter(
        r => findings.answers.get(r.id)?.value === 'filed',
      ).length;
      lines.push(
        `the backlog changed since the run started (${plural(filed, 'side issue')} filed by this run); compare with ${folder}/backlog-at-start.md`,
      );
    }
    if (base.refs) {
      const refs = refList();
      const added = refs.filter(ref => !base.refs.includes(ref));
      const gone = base.refs.filter(ref => !refs.includes(ref));
      if (added.length) {
        lines.push(`new refs since the start: ${added.join(', ')}`);
      }
      if (gone.length) {
        lines.push(`refs gone since the start: ${gone.join(', ')}`);
      }
      const stash = stashCount();
      if (stash !== base.stash) {
        lines.push(`stash entries since the start: ${base.stash} → ${stash}`);
      }
      const hooks = hashChanges(
        base.hooks,
        dirHashes(hooksDir(), name => !name.endsWith('.sample')),
      );
      if (hooks) {
        lines.push(`.git/hooks changed since the start: ${hooks}`);
      }
      const memory = hashChanges(base.memory, memoryHashes());
      if (memory) {
        lines.push(
          `Claude Code memory changed since the start: ${memory} (in ${MEMORY_DIR})`,
        );
      }
    }
    if (base.docTemp) {
      const docTemp = hashChanges(base.docTemp, docTempHashes());
      if (docTemp) {
        lines.push(`doc-temp changed since the start: ${docTemp}`);
      }
      lines.push(...configChanges(base.globalConfig, globalConfig(), 'global'));
      const home = claudeHomeHashes();
      for (const name of [
        ...new Set([...Object.keys(base.claudeHome), ...Object.keys(home)]),
      ].sort()) {
        if (base.claudeHome[name] !== home[name]) {
          lines.push(`~/.claude/${name} changed since the start`);
        }
      }
      const worktrees = worktreeList();
      const added = worktrees.filter(path => !base.worktrees.includes(path));
      const gone = base.worktrees.filter(path => !worktrees.includes(path));
      if (added.length) {
        lines.push(`new worktrees since the start: ${added.join(', ')}`);
      }
      if (gone.length) {
        lines.push(`worktrees gone since the start: ${gone.join(', ')}`);
      }
    }
    const unrecorded = [
      ...(base.refs ? [] : ['refs', 'stash', 'hooks', 'memory']),
      ...(base.docTemp
        ? []
        : ['doc-temp', 'global git config', '~/.claude', 'worktrees']),
    ];
    if (unrecorded.length) {
      lines.push(`not recorded at the start: ${unrecorded.join(', ')}`);
    }
  }
  if (mode === 'clean') {
    lines.push(...hiddenSinceStart(state).map(hiddenLine));
  }
  lines.push(...outsideGitLines(findings));
  return lines;
};

const outsideGitLines = findings =>
  findings.records
    .filter(record => record.kind === 'outside-git')
    .map(record => `${who(record)}: ${record.text} (undo: ${record.undo})`);

const cut = (text, file) =>
  text.length > 300
    ? `${text.slice(0, 300)}… (full text in ${file}, archived with the run)`
    : text;

const findingsAtEnd = id => {
  try {
    return { findings: findingsOf(id), missing: false };
  } catch (error) {
    if (!error.missingRecords) {
      throw error;
    }
    return { findings: foldFindings([]), missing: true };
  }
};

const endPlan = (id, state) => {
  const { findings, missing } = findingsAtEnd(id);
  const handedOff =
    state?.sessions?.some(s => s.phase === 'close' && s.result) ?? false;
  const logged = (key, status) =>
    findings.logged.some(
      line => (line.id ?? line.section) === key && line.status === status,
    );
  const date = localDate();
  const rows = handedOff
    ? []
    : unansweredOf(findings, 'side-issue')
        .filter(record => !logged(record.id, 'unreviewed'))
        .map(record => ({
          id: record.id,
          section: null,
          text: `${record.text} (${record.id})`,
          cells: [
            date,
            id,
            who(record),
            'unreviewed',
            `${record.text} (${record.id})`,
            record.evidence,
          ],
        }));
  const held = [];
  const reports = reportFiles(id, state);
  for (const report of reports) {
    for (const problem of sectionProblems(id, report, findings)) {
      if (problem.name === 'Side issues') {
        const section = `${report.file}#Side issues`;
        if (logged(section, 'unreviewed')) {
          continue;
        }
        const text = problem.missing
          ? `${report.file} has no "## Side issues" section; read it for side issues`
          : `${report.file} "## Side issues" held: ${cut(problem.body.join(' / '), report.file)}`;
        rows.push({
          id: null,
          section,
          text,
          cells: [
            date,
            id,
            report.label,
            'unreviewed',
            text,
            `${report.file}, archived with the run`,
          ],
        });
      } else if (
        !problem.missing &&
        ['Outside git', 'In-task defects'].includes(problem.name)
      ) {
        held.push(
          `${report.file} "## ${problem.name}" held: ${problem.body.join(' / ')}`,
        );
      }
    }
  }
  const unread = (section, text, label, evidence) => {
    if (!logged(section, 'unreviewed')) {
      rows.push({
        id: null,
        section,
        text,
        cells: [date, id, label, 'unreviewed', text, evidence],
      });
    }
  };
  const awaited =
    state?.status === 'awaiting commit' ||
    (state?.sessions ?? []).some(s => s.phase === 'close' && s.result === 'OK');
  for (const report of reports) {
    if (
      !(report.file === 'close.md' && awaited) &&
      !coveredBy(report, findings, state, true)
    ) {
      unread(
        `${report.file}#audit`,
        `${report.file} was never read by a later session; read it for side issues`,
        report.label,
        `${report.file}, archived with the run`,
      );
    }
  }
  for (const name of unknownFiles(id)) {
    unread(
      `${name}#unknown`,
      `${name} isn't a file this workflow reads; read it for side issues`,
      '—',
      `${name}, archived with the run`,
    );
  }
  if (missing) {
    unread(
      'findings.jsonl#missing',
      'findings.jsonl was missing when the run ended; read the archived reports for side issues',
      '—',
      "the run's folder, archived",
    );
  }
  return {
    findings,
    rows,
    held,
    open: unansweredOf(findings, 'defect'),
    blocked: (state?.sessions ?? [])
      .filter(s => s.blockedReason)
      .map(s => `${label(s)} blocked: ${s.blockedReason}`),
    missing,
  };
};

const headerRefusals = (id, state) => {
  const problem = endPlan(id, state).rows.length ? notedHeaderProblem() : null;
  return problem ? [problem] : [];
};

const unansweredAfterClose = (id, state) => {
  if (!state?.sessions?.some(s => s.phase === 'close' && s.result)) {
    return [];
  }
  const open = unansweredOf(findingsAtEnd(id).findings, 'side-issue');
  if (!open.length) {
    return [];
  }
  const close = state.sessions.findLast(s => s.phase === 'close')?.id ?? '?';
  return [
    `${id} · ${plural(open.length, 'side issue')} unanswered after Close: ${open.map(r => `${r.id} ${r.text}`).join('; ')}. Answer them in Close (claude attach ${close}), or with node scripts/task-next.mjs ${id} --answer ${open.length === 1 ? open[0].id : '<id>'} noted`,
  ];
};

/**
 * Ends a run: --clean and --discard (mode `clean`, `discard`) once their
 * refusals pass and the sessions are removed, and --begin or --start over a
 * folder without state (mode `begin`). Logs to the noted log, as
 * `unreviewed` and once per item, each side issue still unanswered (unless
 * Close handed off), each report's missing or malformed `## Side issues`,
 * each report no later session read, each unknown file and a missing records
 * file; saves the state as finished (a minimal `abandoned` one for a folder
 * without state) and archives the folder; then prints the devices, the drift
 * and what else is left. Returns the archive failure, or null.
 */
const endOfRun = (id, state, mode, left = []) => {
  const plan = endPlan(id, state);
  if (plan.missing && plan.rows.length && state?.run) {
    writeRunLine(state);
  }
  if (plan.rows.length) {
    for (const row of plan.rows) {
      appendNoted(row.cells);
      withFindingsLock(id, () =>
        appendFindings(id, [
          {
            type: 'logged',
            id: row.id,
            section: row.section,
            status: 'unreviewed',
            at: new Date().toISOString(),
          },
        ]),
      );
    }
    say(
      `${id} · logged ${plural(plan.rows.length, 'side issue')} as unreviewed in doc-temp/tasks/side-issues-noted.md: ${plan.rows.map(row => row.text).join('; ')}`,
    );
  }
  const ended = state ?? { task: id, abandoned: true, sessions: [] };
  ended.status = mode === 'clean' ? 'cleaned' : 'discarded';
  ended[mode === 'clean' ? 'cleanedAt' : 'discardedAt'] =
    new Date().toISOString();
  if (left.length) {
    ended.survivors = left;
  }
  saveState(ended);
  const { name, failure } = archiveRun(ended);
  const folder = name
    ? `doc-temp/tasks/_archive/${name}`
    : `doc-temp/tasks/${id}`;
  const leftLines = [
    ...plan.held,
    ...plan.open.map(
      record =>
        `open in-task defect ${record.id} (${who(record)}): ${record.text}`,
    ),
    ...plan.blocked,
  ];
  if (mode === 'begin') {
    if (name) {
      say(
        `${id} · archived files an earlier run left without state to ${folder}/`,
      );
    }
    for (const line of [...outsideGitLines(plan.findings), ...leftLines]) {
      say(`${id} · ${line}`);
    }
    return failure;
  }
  if (mode === 'discard') {
    say(`${id} · discarded; its reports are in ${folder}/`);
  } else {
    say(
      left.length
        ? `${id} · cleaned, but ${plural(left.length, 'session')} ${left.length === 1 ? 'is' : 'are'} left`
        : `${id} · cleaned`,
    );
    if (name) {
      say(`${id} · archived to ${folder}/`);
    }
  }
  const other = otherInProgress(id);
  say(
    `${id} · devices: ${other ? `left running for ${other} (in progress)` : stopDevices()}`,
  );
  for (const line of [
    ...driftLines(ended, mode, plan.findings, folder),
    ...leftLines,
  ]) {
    say(`${id} · ${line}`);
  }
  return failure;
};

const noFolder = id => {
  const listed = strictAgents();
  const named = taskSessions(id, null, listed);
  if (!named.length) {
    throw new Exit(
      2,
      `${id} · nothing to clean: no doc-temp/tasks/${id}/ and no session named "${id} · …"`,
    );
  }
  const { removed, left } = removeSessions(id, named, listed);
  say(
    `${id} · no task folder${removed.length ? `; removed ${removed.join(', ')}` : ''}`,
  );
  if (left.length) {
    throw new Exit(1, '');
  }
};

const clearFolder = (id, finished) => {
  if (finished) {
    const { name, failure } = archiveRun(finished);
    if (failure) {
      throw new Exit(1, failure);
    }
    say(
      `${id} · archived the previous run to doc-temp/tasks/_archive/${name}/`,
    );
  } else if (folderWithoutState(id)) {
    const refusals = headerRefusals(id, null);
    if (refusals.length) {
      throw new Exit(1, refusals.join('\n'));
    }
    const failure = endOfRun(id, null, 'begin');
    if (failure) {
      throw new Exit(1, failure);
    }
  }
};

/**
 * `--begin [--diagnose]`, a Build's first step: records the run for the
 * calling session, with the starting point minus HEAD, which `--lock` adds on
 * the clean tree it checks. Run again from the same Build it does nothing, and
 * a `--start`ed Build whose session id is unknown adopts the caller. It
 * refuses a run another session began and, like `--start`, a second task while
 * one is in progress; a finished run, or a folder without state, is archived
 * first.
 */
const beginCommand = (id, diagnose) => {
  const caller = process.env.CLAUDE_CODE_SESSION_ID;
  if (!caller) {
    throw new Exit(
      2,
      "--begin runs in the Build's Claude Code session (CLAUDE_CODE_SESSION_ID is unset)",
    );
  }
  const existing = loadState(id);
  if (existing && !FINISHED.includes(existing.status)) {
    const build = existing.phase === 'build' ? current(existing) : null;
    if (build && callerSession(existing) === build) {
      say(`${id} · already begun by this session`);
      return;
    }
    if (build && !build.sessionId) {
      build.sessionId = caller;
      saveState(existing);
      say(`${id} · already begun; this session is now its Build`);
      return;
    }
    throw new Exit(
      1,
      `${id} · doc-temp/tasks/${id}/ holds a run at ${label(existing)} (${existing.status}) that another session began; continue it there, or end it with node scripts/task-next.mjs ${id} --clean once its change is committed or --discard once it is reverted`,
    );
  }
  const other = otherInProgress(id);
  if (other) {
    throw new Exit(1, inProgress(other, id));
  }
  clearFolder(id, existing);
  warnLeftSessions(id);
  const state = newState(id, diagnose ? 'diagnose' : 'requirements');
  state.sessions.push({
    phase: 'build',
    attempt: 1,
    id: null,
    sessionId: caller,
    startedAt: new Date().toISOString(),
    result: null,
  });
  state.baseline = startingPoint(id);
  saveState(state);
  writeRunLine(state);
  say(`${id} · run begun by this session`);
};

/**
 * `--start [--diagnose]`: launches the Build as a background session. The
 * state, the records file and the starting point are written before the
 * launch, and all three are removed again when the launch fails, so a failed
 * `--start` leaves nothing to continue or clean.
 */
const startCommand = (id, diagnose) => {
  const existing = loadState(id);
  if (existing && !FINISHED.includes(existing.status)) {
    throw new Exit(
      2,
      `${id} already has a task folder; use --from or --status`,
    );
  }
  const other = otherInProgress(id);
  if (other) {
    throw new Exit(1, inProgress(other, id));
  }
  clearFolder(id, existing);
  warnLeftSessions(id);
  const state = newState(id, diagnose ? 'diagnose' : 'requirements');
  state.baseline = startingPoint(id);
  saveState(state);
  writeRunLine(state);
  let next;
  try {
    next = launch(
      state,
      'build',
      1,
      diagnose ? 'task-diagnose' : 'task-build',
      reason => {
        throw new Exit(
          1,
          `${id} · ${reason}; nothing started; run node scripts/task-next.mjs ${id} --start again`,
        );
      },
    );
  } catch (error) {
    for (const name of [
      'state.json',
      'findings.jsonl',
      'backlog-at-start.md',
    ]) {
      rmSync(join(taskDir(id), name), { force: true });
    }
    if (existsSync(taskDir(id)) && !readdirSync(taskDir(id)).length) {
      rmSync(taskDir(id), { recursive: true, force: true });
    }
    throw error;
  }
  say(`${id} · build ${started(next)}`);
};

const fromCommand = (id, phase) => {
  const state = loadState(id);
  if (!state) {
    throw new Exit(2, `${id} has no state`);
  }
  if (FINISHED.includes(state.status)) {
    throw new Exit(1, finishedRun(id, state));
  }
  const session = current(state);
  if (state.status === 'running' && session?.id) {
    const agent = strictAgents().find(a => a.id === session.id);
    if (agent?.status === 'busy') {
      throw new Exit(
        1,
        `${id} · ${label(state)} is still running (claude attach ${session.id}); let it finish, or stop it with claude stop ${session.id}, then run the same command again`,
      );
    }
  }
  if (phase === 'look' && state.phase === 'look') {
    const what = {
      files: () => 'the tree changed',
      head: () => 'HEAD moved',
      config: () => 'git config changed',
      docTemp: detail => `doc-temp changed (${detail})`,
      ignored: detail => `ignored paths were added (${detail})`,
      memory: detail => `Claude Code memory changed (${detail})`,
    };
    const changes = lookChanges(state);
    if (changes.length) {
      throw new Exit(
        1,
        `${id} · ${listOf(changes.map(({ key, detail }) => what[key](detail)))} since the look started; ${lookEditRoutes(id)}`,
      );
    }
  }
  const findings = findingsOf(id);
  const malformed = [
    ...reportFiles(id, state).flatMap(report =>
      sectionProblems(id, report, findings).filter(problem => !problem.missing),
    ),
    ...unknownFiles(id).map(name => ({
      text: `doc-temp/tasks/${id}/${name} isn't a file this workflow reads: put what it holds in a report and delete it`,
    })),
  ];
  const refusals = malformed.length
    ? [
        `${id} · ${malformed.map(problem => problem.text).join('; ')}; fix the report, then run the same command again, or, if that session is gone, record its items yourself with --record, then write Recorded`,
      ]
    : [];
  if (phase === 'close') {
    const hash = changeHash();
    if (hash !== state.verifiedHash && hash !== state.closeStoppedHash) {
      refusals.push(
        `${id} · the change isn't what the last passing Check verified; run node scripts/task-next.mjs ${id} --from check`,
      );
    }
    const open = unansweredOf(findings, 'defect');
    if (open.length) {
      refusals.push(
        `${id} · in-task defect${open.length === 1 ? '' : 's'} ${open.map(r => r.id).join(', ')} ${open.length === 1 ? 'is' : 'are'} open; run node scripts/task-next.mjs ${id} --from check`,
      );
    }
    const provisional = provisionalFixes(findings);
    if (provisional.length) {
      refusals.push(
        `${id} · ${provisional.map(r => r.id).join(', ')} ${provisional.length === 1 ? 'is' : 'are'} fixed but not confirmed; run node scripts/task-next.mjs ${id} --from check`,
      );
    }
  }
  if (refusals.length) {
    throw new Exit(1, refusals.join('\n'));
  }
  const lookReport = join(taskDir(id), 'look.md');
  if (phase === 'look' && existsSync(lookReport)) {
    let k = Math.max(1, state.sessions.filter(s => s.phase === 'look').length);
    while (existsSync(join(taskDir(id), `look-${k}.md`))) {
      k++;
    }
    renameSync(lookReport, join(taskDir(id), `look-${k}.md`));
    say(`${id} · kept the previous look's report as look-${k}.md`);
  }
  const attempt = nextAttempt(state, phase);
  state.stopReason = null;
  const next = launch(state, phase, attempt);
  say(`${id} · ${label({ phase, attempt })} ${started(next)}`);
};

/**
 * Throws a run away once its change is reverted. It refuses, changing nothing,
 * while a side issue is unanswered after Close handed off, while HEAD's tree,
 * the working tree or a file an index flag hides differs from where the run
 * started, or while the noted log's header is broken and there is something to
 * log. Then it removes the run's sessions, checks the tree again and ends the
 * run (endOfRun). It never undoes anything outside git: it prints those
 * changes for the owner to undo.
 */
const discardCommand = id => {
  const state = loadState(id);
  if (!state && !folderWithoutState(id)) {
    return noFolder(id);
  }
  if (!startCommit(state)) {
    say(`${id} · no starting commit recorded; checked the working tree only`);
  }
  const refusals = [
    ...unansweredAfterClose(id, state),
    ...notBackAtStart(id, state),
    ...headerRefusals(id, state),
  ];
  if (refusals.length) {
    throw new Exit(1, refusals.join('\n'));
  }
  const left = removeRunSessions(id, state);
  const after = notBackAtStart(id, state);
  if (after.length) {
    throw new Exit(1, after.join('\n'));
  }
  if (readLock()?.task === id) {
    unlinkSync(LOCK);
  }
  const failure = endOfRun(id, state, 'discard', left);
  if (left.length || failure) {
    throw new Exit(1, failure ?? '');
  }
};

const cleanCommand = (id, force) => {
  const state = loadState(id);
  if (!state && !folderWithoutState(id)) {
    return noFolder(id);
  }
  const refusals = unansweredAfterClose(id, state);
  if (changedPaths().length && !force) {
    refusals.push(
      `${id} · the tree still has changes; commit or revert first (or --force)`,
    );
  }
  refusals.push(...headerRefusals(id, state));
  if (refusals.length) {
    throw new Exit(1, refusals.join('\n'));
  }
  const left = removeRunSessions(id, state);
  if (readLock()?.task === id) {
    unlinkSync(LOCK);
  }
  const failure = endOfRun(id, state, 'clean', left);
  if (left.length || failure) {
    throw new Exit(1, failure ?? '');
  }
};

const statusCommand = () => {
  const listing = readListing();
  const listed = listing.listed ?? [];
  const states = [];
  if (!existsSync(TASKS)) {
    console.log('no tasks');
  }
  const holder = readLock()?.task;
  for (const id of taskIds()) {
    const state = loadState(id);
    if (!state) {
      const files = readdirSync(taskDir(id));
      if (files.length) {
        console.log(
          `${id}  no state  holds ${files.join(', ')} · end it with node scripts/task-next.mjs ${id} --discard`,
        );
      }
      continue;
    }
    states.push(state);
    if (FINISHED.includes(state.status)) {
      continue;
    }
    const parts = [`${id}  ${label(state)}  ${state.status}`];
    if (holder === id) {
      parts.push('holds the edit lock');
    }
    if (state.stopReason) {
      parts.push(state.stopReason);
    }
    for (const session of state.sessions) {
      if (!session.id || session.stoppedAt) {
        continue;
      }
      const agent = listed.find(
        a => a.id === session.id && a.kind === 'background',
      );
      if (agent?.state !== 'blocked') {
        continue;
      }
      parts.push(
        agent.pid
          ? `waiting on you: claude attach ${agent.id}`
          : `not running; claude attach ${agent.id} reopens it`,
      );
    }
    console.log(parts.join(' · '));
  }
  for (const agent of listed) {
    const [, task, name] = /^(FIX-\d+) · (.+)$/.exec(agent.name ?? '') ?? [];
    if (
      !task ||
      !agent.id ||
      states.some(
        state =>
          state.task === task && state.sessions.some(s => s.id === agent.id),
      )
    ) {
      continue;
    }
    console.log(
      `${task}  session left  ${agent.id} (${name}, ${agent.state}) · remove it with claude rm ${agent.id}`,
    );
  }
  if (!listing.listed) {
    throw new Exit(
      2,
      `couldn't list sessions (claude agents failed: ${listing.error}); sessions waiting on you aren't shown`,
    );
  }
};

const USAGE = [
  'usage: node scripts/task-next.mjs <FIX-ID> --begin [--diagnose] | --done <phase> | --lock | --unchanged | --start [--diagnose] | --from check|look|close | --clean [--force] | --discard | --needs-device | --device-passed | --commit-check | --findings | --audited <file>',
  '       node scripts/task-next.mjs <FIX-ID> --record side-issue|defect "<text>" --evidence "<evidence>" | --record outside-git "<change>" --undo "<undo>"',
  '       node scripts/task-next.mjs <FIX-ID> --answer <id> covered|closed|filed|cites FIX-<n> | noted | same <id> | fixed|confirmed|reopened|not-a-defect "<note>"',
  '       node scripts/task-next.mjs --status | --needs-device | --commit-check',
].join('\n');

const checkId = id => {
  if (!/^FIX-\d+$/.test(id ?? '')) {
    throw new Exit(2, USAGE);
  }
  const backlog = existsSync(BACKLOG) ? readFileSync(BACKLOG, 'utf8') : '';
  if (!backlog.split(/\r?\n/).some(line => line.startsWith(`### ${id} `))) {
    throw new Exit(
      2,
      `${id} has no "### ${id} " heading in doc-temp/pet-task-backlog.md`,
    );
  }
};

const main = args => {
  if (args[0] === '--status') {
    freeStaleLock();
    statusCommand();
    return;
  }
  if (args[0] === '--needs-device') {
    needsDeviceCommand(null);
    return;
  }
  if (args[0] === '--commit-check') {
    commitCheckCommand();
    return;
  }
  const [id, option, value] = args;
  checkId(id);
  if (option === '--findings') {
    return findingsCommand(id);
  }
  freeStaleLock();
  switch (option) {
    case '--begin':
      return beginCommand(id, value === '--diagnose');
    case '--record':
      return recordCommand(id, args.slice(2));
    case '--answer':
      return answerCommand(id, args.slice(2));
    case '--audited':
      if (!value || args.length !== 3) {
        throw new Exit(2, USAGE);
      }
      return auditCommand(id, value);
    case '--done':
      if (!PHASES[value]) {
        throw new Exit(2, USAGE);
      }
      return done(id, value);
    case '--lock':
      return lockCommand(id);
    case '--unchanged':
      return unchangedCommand(id);
    case '--start':
      return startCommand(id, value === '--diagnose');
    case '--from':
      if (!['check', 'look', 'close'].includes(value)) {
        throw new Exit(2, USAGE);
      }
      return fromCommand(id, value);
    case '--needs-device':
      return needsDeviceCommand(id);
    case '--device-passed':
      return devicePassedCommand(id);
    case '--commit-check':
      return commitCheckCommand();
    case '--clean':
      return cleanCommand(id, value === '--force');
    case '--discard':
      return discardCommand(id);
    default:
      throw new Exit(2, USAGE);
  }
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof Exit)) {
      throw error;
    }
    if (error.message) {
      (error.code === 1 ? console.log : console.error)(
        error.code === 1
          ? `${new Date().toTimeString().slice(0, 5)} ${error.message}`
          : error.message,
      );
    }
    process.exitCode = error.code;
  }
}
