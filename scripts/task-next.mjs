import { createHash } from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'fs';
import { delimiter, join, resolve } from 'path';
import { fileURLToPath } from 'url';

/**
 * The phases a task runs through, the results each may report, and the
 * sections its report must have. The last non-empty line of a phase's report
 * is `RESULT: <word>`; any other ending, a word not listed for that phase, or
 * a missing section in a report that isn't BLOCKED counts as BLOCKED. Skills
 * under `.claude/skills/` are named after these entries.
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
    sections: ['Side issues found', 'Outside git'],
  },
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
const NOTED_LOG_HEADER = `# Noted side issues

Side issues the owner chose not to file yet (\`noted\`), and side issues from runs that stopped before Close (\`unreviewed\`). Close searches this file before drafting.

| date | task | phase | status | side issue | evidence |
| --- | --- | --- | --- | --- | --- |
`;
const FINISHED = ['cleaned', 'discarded'];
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

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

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

const listAgents = () => {
  try {
    const listed = JSON.parse(claude(['agents', '--json', '--all']));
    return Array.isArray(listed)
      ? listed
      : (listed.agents ?? listed.sessions ?? []);
  } catch {
    return null;
  }
};

const agents = () => listAgents() ?? [];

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

const newState = (id, build) => ({
  task: id,
  build,
  status: 'running',
  phase: 'build',
  attempt: 1,
  stopReason: null,
  changeHashAtLaunch: null,
  sessions: [],
});

const flowOf = id =>
  existsSync(join(taskDir(id), 'diagnosis-imp-plan.md')) ||
  existsSync(join(taskDir(id), 'diagnosis-report.md'))
    ? 'diagnose'
    : 'requirements';

const current = state =>
  state.sessions.findLast(
    s => s.phase === state.phase && s.attempt === state.attempt,
  );

const finishedRun = (id, state) =>
  `${id} · doc-temp/tasks/${id}/ holds a finished run (${state.status}); run node scripts/task-next.mjs ${id} --${state.status === 'cleaned' ? 'clean' : 'discard'} again to archive it`;

const ensureBuildState = id => {
  let state = loadState(id);
  if (state && FINISHED.includes(state.status)) {
    throw new Exit(
      1,
      `${finishedRun(id, state)}, then type /task-build ${id} again`,
    );
  }
  if (!state) {
    state = newState(id, flowOf(id));
  }
  if (!current(state) && state.phase === 'build') {
    state.sessions.push({
      phase: 'build',
      attempt: 1,
      id: null,
      sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null,
      startedAt: new Date().toISOString(),
      result: null,
    });
  }
  return state;
};

const reportName = state =>
  state.phase === 'check' ? `check-${state.attempt}.md` : `${state.phase}.md`;

const readResult = state => {
  const file = join(taskDir(state.task), reportName(state));
  if (!existsSync(file)) {
    return { word: 'BLOCKED', reason: `no ${reportName(state)}` };
  }
  const text = readFileSync(file, 'utf8');
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const match = /^RESULT: (\w+)$/.exec(lines.at(-1) ?? '');
  if (!match) {
    return {
      word: 'BLOCKED',
      reason: `no result line in ${reportName(state)}`,
    };
  }
  if (!PHASES[state.phase].results.includes(match[1])) {
    return {
      word: 'BLOCKED',
      reason: `${match[1]} is not a ${state.phase} result`,
    };
  }
  if (match[1] === 'BLOCKED') {
    return { word: 'BLOCKED', reason: lines.at(-2) ?? null };
  }
  const missing = PHASES[state.phase].sections.find(
    name => !headingPattern(name).test(text),
  );
  if (missing) {
    return {
      word: 'BLOCKED',
      reason: `no "## ${missing}" section in ${reportName(state)}`,
    };
  }
  const left = state.phase === 'close' ? uncollected(state.task, text) : [];
  if (left.length) {
    return {
      word: 'BLOCKED',
      reason: `close.md's side issues leave out ${left.join(', ')}; copy them under ## Side issues found`,
    };
  }
  return { word: match[1], reason: null };
};

const sessionName = (id, phase, attempt) =>
  phase === 'check' ? `${id} · check #${attempt}` : `${id} · ${phase}`;

const launch = (state, phase, attempt, skill = `task-${phase}`) => {
  const name = sessionName(state.task, phase, attempt);
  const baseline = phase === 'check' || phase === 'look' ? changeHash() : null;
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
    stop(state, `no session id from claude --bg: ${output.trim()}`);
  }
  const listed = agents();
  state.phase = phase;
  state.attempt = attempt;
  state.status = 'running';
  state.changeHashAtLaunch = baseline;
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

const label = session =>
  session.phase === 'check' ? `check #${session.attempt}` : session.phase;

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

const continueHint = state => {
  if (state.phase !== 'build') {
    return `node scripts/task-next.mjs ${state.task} --from ${state.phase}`;
  }
  const id = current(state)?.id;
  return `reopen the build session${id ? ` (claude attach ${id})` : ''}, or clean the task and start it again`;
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
    return `${lock.task} has no task folder`;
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

/**
 * A `## <name>` heading, also when numbered (`## 3. <name>`): reports often
 * number their sections after the skill's steps.
 */
const headingPattern = name =>
  new RegExp(
    `^##\\s+(?:\\d+(?:\\.\\d+)*[.)]?\\s+)?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`,
    'im',
  );

const cells = line =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map(cell => cell.trim().replace(/\\\|/g, '|').replace(/`/g, ''));

const placeholder = cell => /^[\W_]*(none|n\/a)?[\W_]*$/i.test(cell);

const parseTable = lines => {
  const [header = [], ...rows] = lines
    .filter(line => /^\s*\|/.test(line) && !/^\s*\|[\s:|-]+\|\s*$/.test(line))
    .map(cells);
  const names = header.map(cell => cell.toLowerCase());
  return {
    header: names,
    rows: rows.filter(
      row =>
        !row.every(
          (cell, i) =>
            ['phase', 'backlog'].includes(names[i]) || placeholder(cell),
        ),
    ),
  };
};

const LISTED = new Set([
  'Side issues',
  'Outside git',
  'In-task defects',
  'Side issues found',
]);

const listItem = line => /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)/.exec(line)?.[1];

const sectionRows = (section, heading) => {
  const table = parseTable(section);
  const opening = section.find(line => line.trim()) ?? '';
  if (!LISTED.has(heading) || /^[\W_]*none(?![a-z])/i.test(opening)) {
    return table;
  }
  const items = section
    .map(listItem)
    .filter(Boolean)
    .map(item => [item.replace(/`/g, '')]);
  return { header: table.header, rows: [...table.rows, ...items] };
};

/**
 * The tables in every `## <heading>` section of a report, as the first table's
 * lower-cased header names and all their rows, so a report that repeats the
 * heading loses no row. A `\|` inside a cell is text, not a column break.
 * Under a heading in LISTED, each list item is a one-cell row too, unless its
 * section opens with `None`: the items under it list what was checked. A
 * missing section, or one holding `None`, has no header and no rows, and a
 * table row holding only `None`, `N/A` or dashes besides its `phase` and
 * `backlog` cells is no row.
 */
const tableRows = (text, heading) => {
  const lines = text.split(/\r?\n/);
  const pattern = headingPattern(heading);
  const sections = lines.flatMap((line, start) => {
    if (!pattern.test(line)) {
      return [];
    }
    const end = lines.findIndex(
      (next, i) => i > start && /^#{1,2}\s/.test(next),
    );
    return [
      sectionRows(lines.slice(start + 1, end < 0 ? undefined : end), heading),
    ];
  });
  return {
    header: sections.find(table => table.header.length)?.header ?? [],
    rows: sections.flatMap(table => table.rows),
  };
};

const cellOf = (table, row, name) => row[table.header.indexOf(name)] ?? '';

/**
 * A cell by its header name, or by its position when the table names that
 * column differently, so a row is never read as empty for its header alone.
 */
const columnOf = (table, row, name, position) =>
  table.header.includes(name)
    ? cellOf(table, row, name)
    : (row[position] ?? '');

const plain = cell => cell.replace(/[*_]/g, '').trim().toLowerCase();

/**
 * The decisions taken for the owner: the rows of close.md's table whose kind
 * is `routine`, or every row of a table without a kind column.
 */
const decisionRows = text => {
  const table = tableRows(text, 'Decisions taken for you');
  const rows = table.header.includes('kind')
    ? table.rows.filter(row => plain(cellOf(table, row, 'kind')) === 'routine')
    : table.rows;
  return { table, rows };
};

const BACKLOG_VALUES =
  /^(new|noted|fix-\d+|fix-\d+ \(closed\)|fixed in .+|filed fix-\d+|cites fix-\d+)$/;

const backlogValue = (table, row) => plain(cellOf(table, row, 'backlog'));

const backlogHeadings = () => {
  const headings = new Map();
  const text = existsSync(BACKLOG) ? readFileSync(BACKLOG, 'utf8') : '';
  for (const line of text.split(/\r?\n/)) {
    const id = /^### (FIX-\d+) /.exec(line)?.[1].toLowerCase();
    if (id && !headings.has(id)) {
      headings.set(id, line);
    }
  }
  return headings;
};

/**
 * Why a `FIX-<n>` or `FIX-<n> (closed)` backlog value doesn't match the entry
 * it names, or null. `FIX-<n>` must name an entry marked neither `✅ DONE` (a
 * problem back after one is `new`) nor `✅ CLOSED`; `FIX-<n> (closed)` must
 * name a `✅ CLOSED` one.
 */
const entryMismatch = (value, headings) => {
  const [, id, closed] = /^(fix-\d+)( \(closed\))?$/.exec(value) ?? [];
  if (!id) {
    return null;
  }
  const name = id.toUpperCase();
  const heading = headings.get(id);
  if (!heading) {
    return `no ${name} in the backlog`;
  }
  if (closed) {
    return heading.includes('✅ CLOSED') ? null : `${name} isn't ✅ CLOSED`;
  }
  if (heading.includes('✅ DONE')) {
    return `${name} is ✅ DONE, so the problem is back and the cell is new`;
  }
  return heading.includes('✅ CLOSED')
    ? `${name} is ✅ CLOSED; write ${name} (closed)`
    : null;
};

/**
 * Whether a backlog value still needs the owner: `new`, any value outside the
 * list Close may write, or one whose entry doesn't match it (entryMismatch),
 * so a malformed cell holds `--clean` and `--discard` back instead of passing
 * as filed.
 */
const unanswered = (value, headings) =>
  value === 'new' ||
  !BACKLOG_VALUES.test(value) ||
  entryMismatch(value, headings) !== null;

const summaryOf = text => {
  const decisions = decisionRows(text);
  const issues = tableRows(text, 'Side issues found');
  const headings = backlogHeadings();
  const open = issues.rows.filter(
    row => !backlogValue(issues, row).startsWith('fixed in '),
  );
  return {
    decisions: decisions.rows.length,
    planChanges: decisions.rows.filter(row =>
      plain(cellOf(decisions.table, row, 'question')).startsWith(
        'plan change:',
      ),
    ).length,
    sideIssues: open.length,
    newSideIssues: open.filter(row =>
      unanswered(backlogValue(issues, row), headings),
    ).length,
    outsideGit: tableRows(text, 'Outside git').rows.length,
  };
};

const reviewLine = summary => {
  const { decisions, planChanges, sideIssues, newSideIssues, outsideGit } =
    summary;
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

const fencedBlock = text => {
  const fence = /```[^\n]*\n([\s\S]*?)\n```/;
  const heading = headingPattern('Commit message').exec(text);
  return (
    (heading && fence.exec(text.slice(heading.index))?.[1]) ??
    fence.exec(text)?.[1] ??
    null
  );
};

const nextCheck = state =>
  state.sessions.filter(s => s.phase === 'check').length + 1;

const lookEditRoutes = id =>
  `revert its edits and run node scripts/task-next.mjs ${id} --from look, or keep them and run node scripts/task-next.mjs ${id} --from check so a Check verifies them`;

const done = (id, phase) => {
  const state = phase === 'build' ? ensureBuildState(id) : loadState(id);
  if (!state) {
    throw new Exit(2, `${id} has no state; start it with /task-build ${id}`);
  }
  if (state.phase !== phase || state.status !== 'running') {
    throw new Exit(
      2,
      `${id} is at ${state.phase} (${state.status}), not ${phase}`,
    );
  }
  let { word, reason } = readResult(state);
  const session = current(state);
  if (word === 'PASSED' && !session?.unchangedPassed) {
    word = 'FIXED';
  }
  if (session) {
    session.result = word;
  }
  const step = phase === 'check' ? `check #${state.attempt}` : phase;
  if (phase === 'look' && changeHash() !== state.changeHashAtLaunch) {
    const blocked =
      word === 'BLOCKED'
        ? ` (it also reported BLOCKED: ${(reason ?? 'see its report').replace(/\.$/, '')})`
        : '';
    stop(
      state,
      `the look changed files; it must only report${blocked}`,
      lookEditRoutes(id),
    );
  }
  if (word === 'BLOCKED') {
    stop(state, `${step} blocked: ${reason ?? 'see its report'}`);
  }
  if (phase === 'build') {
    const next = launch(state, 'check', 1);
    say(`${id} · build OK → check #1 ${started(next)}`);
  } else if (phase === 'check' && word === 'PASSED') {
    const nextPhase = state.sessions.some(s => s.phase === 'look')
      ? 'close'
      : 'look';
    const next = launch(state, nextPhase, 1);
    say(`${id} · ${step} PASSED → ${nextPhase} ${started(next)}`);
  } else if (phase === 'check') {
    const attempt = nextCheck(state);
    if (attempt > MAX_CHECKS) {
      stop(state, `${MAX_CHECKS} checks without a PASSED`);
    }
    const next = launch(state, 'check', attempt);
    say(`${id} · ${step} FIXED → check #${attempt} ${started(next)}`);
  } else if (phase === 'look') {
    const listing = runReports(id)
      .filter(([, , name]) => /^look(-\d+)?\.md$/.test(name))
      .map(([, report, name]) => ({
        name,
        defects: tableRows(report, 'In-task defects').rows.length,
      }))
      .filter(report => report.defects);
    const defects = listing.reduce((sum, report) => sum + report.defects, 0);
    if (word === 'OK' && !defects) {
      const next = launch(state, 'close', 1);
      say(`${id} · look OK → close ${started(next)}`);
    } else {
      const attempt = nextCheck(state);
      if (session) {
        session.result = 'REOPEN';
      }
      if (attempt > MAX_CHECKS) {
        stop(
          state,
          `the look reopened after ${MAX_CHECKS} checks`,
          `node scripts/task-next.mjs ${id} --from check, so a Check fixes the look's in-task defects`,
        );
      }
      const next = launch(state, 'check', attempt);
      const why =
        word === 'OK'
          ? `look OK, but ${listing.map(report => report.name).join(' and ')} list${listing.length === 1 ? 's' : ''} ${plural(defects, 'in-task defect')}`
          : 'look REOPEN';
      say(`${id} · ${why} → check #${attempt} ${started(next)}`);
    }
  } else {
    const closeReport = readFileSync(join(taskDir(id), 'close.md'), 'utf8');
    const message = fencedBlock(closeReport);
    if (!message) {
      stop(state, 'close.md has no fenced commit message');
    }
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
    state.summary = summaryOf(closeReport);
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

const startingPoint = id => {
  mkdirSync(taskDir(id), { recursive: true });
  copyFileSync(BACKLOG, join(taskDir(id), 'backlog-at-start.md'));
  return {
    head: git(['rev-parse', 'HEAD']).trim(),
    config: localConfig(),
    ignored: ignoredPaths(),
    backlogHash: sha256(readFileSync(BACKLOG)),
    at: new Date().toISOString(),
  };
};

const lockCommand = id => {
  const state = ensureBuildState(id);
  if (state.phase !== 'build') {
    const step =
      state.phase === 'check' ? `check #${state.attempt}` : state.phase;
    const resume =
      state.status === 'awaiting commit'
        ? ''
        : `continue it with node scripts/task-next.mjs ${id} --from ${state.phase}, or `;
    throw new Exit(
      1,
      `${id} · doc-temp/tasks/${id}/ holds a run at ${step} (${state.status}); ${resume}end it with node scripts/task-next.mjs ${id} --clean once its change is committed or --discard once it is reverted, then type /task-build ${id} again`,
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
    saveState(state);
    throw new Exit(
      1,
      `${id} · the tree has changes no task holds: ${dirty.join(', ')}`,
    );
  }
  state.status = 'running';
  state.baseline ??= startingPoint(id);
  saveState(state);
  say(`${id} · edit lock taken`);
};

const inProgress = (holder, id) => {
  const holding = holder ? loadState(holder) : null;
  const where = holding
    ? `${holding.phase === 'check' ? `check #${holding.attempt}` : holding.phase}, ${holding.status}`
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
  const by = state.phase === 'check' ? `check #${state.attempt}` : state.phase;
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
        `commit check: the hook failed (exit ${hook.status})\n${outputTail(hook)}`,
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
  const node = spawnSync(
    'node',
    ['-p', 'process.execPath + " " + process.version'],
    { env, encoding: 'utf8', windowsHide: true },
  );
  say(
    `commit check: passed (${node.stdout?.trim() || 'node not found'}, ${Math.round((Date.now() - started) / 1000)} s)`,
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
  if (existing) {
    const { name, failure } = archiveRun(existing);
    if (failure) {
      throw new Exit(1, failure);
    }
    say(
      `${id} · archived the previous run to doc-temp/tasks/_archive/${name}/`,
    );
  }
  const state = newState(id, diagnose ? 'diagnose' : 'requirements');
  const next = launch(
    state,
    'build',
    1,
    diagnose ? 'task-diagnose' : 'task-build',
  );
  saveState(state);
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
  if (
    phase === 'look' &&
    state.phase === 'look' &&
    state.changeHashAtLaunch &&
    changeHash() !== state.changeHashAtLaunch
  ) {
    throw new Exit(
      1,
      `${id} · the tree changed since the look started; ${lookEditRoutes(id)}`,
    );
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
  const attempt = phase === 'check' ? nextCheck(state) : 1;
  state.stopReason = null;
  const next = launch(state, phase, attempt);
  say(
    `${id} · ${sessionName(id, phase, attempt).split(' · ')[1]} ${started(next)}`,
  );
};

/**
 * Removes the task's background sessions and returns the ids still listed
 * afterwards. A session no longer listed is already gone, and a running one
 * is stopped first. The session running this command is never removed: it
 * can't remove itself, so it is reported and counted as left.
 */
const removeSessions = state => {
  const caller = process.env.CLAUDE_CODE_SESSION_ID;
  const before = listAgents();
  const failures = new Map();
  const attempted = [];
  const left = [];
  for (const session of state.sessions) {
    if (!session.id) {
      continue;
    }
    if (caller && session.sessionId === caller) {
      say(
        `${state.task} · this session (${session.id}) stays: /exit it, or run claude rm ${session.id} from another terminal`,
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
      removed.push(label(session));
      continue;
    }
    const reason =
      failures.get(session.id) ??
      (after ? 'still listed' : "couldn't list sessions to confirm");
    say(
      `${state.task} · could not remove ${label(session)} (${session.id}): ${reason.replace(/\.$/, '')}. Remove it with: claude rm ${session.id}`,
    );
    left.push(session.id);
  }
  if (removed.length) {
    say(`${state.task} · removed ${removed.join(', ')}`);
  }
  return left;
};

/**
 * Moves the task folder to `_archive/<ID>-<date the run started>`, adding
 * `-2`, `-3`… while that name is taken. Returns the name, or the failure
 * message when Windows refuses the move (a file open in the folder). Callers
 * save the state first, so the same command run again only moves the folder.
 */
const archiveRun = state => {
  const base = `${state.task}-${localDate(state.sessions[0]?.startedAt ?? state.baseline?.at)}`;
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

/**
 * A run's reports as [phase, text, file name]: the analysis or diagnosis
 * report, build.md, each check-<n>.md, each look-<k>.md that `--from look`
 * kept from an earlier look (phase `look #<k>`), then look.md.
 */
const runReports = id => {
  const dir = taskDir(id);
  const names = existsSync(dir) ? readdirSync(dir) : [];
  const numbered = prefix =>
    names
      .map(name => new RegExp(`^${prefix}-(\\d+)\\.md$`).exec(name))
      .filter(Boolean)
      .sort((a, b) => Number(a[1]) - Number(b[1]))
      .map(([name, n]) => [`${prefix} #${n}`, name]);
  return [
    ['analysis', 'requirement-analysis-report.md'],
    ['analysis', 'diagnosis-report.md'],
    ['build', 'build.md'],
    ...numbered('check'),
    ...numbered('look'),
    ['look', 'look.md'],
  ]
    .filter(([, name]) => existsSync(join(dir, name)))
    .map(([phase, name]) => [
      phase,
      readFileSync(join(dir, name), 'utf8'),
      name,
    ]);
};

const FIXED_HERE =
  /^(.*) \(from [^)]*\): inside the deliverable, fixed here\.?$/i;

/**
 * The side issues the reports in runReports leave for Close: every row of
 * their `## Side issues` tables except one a later phase found inside the
 * Deliverable and fixed, and its own `fixed here` row.
 */
const openReportRows = id => {
  const found = runReports(id).flatMap(([phase, report, name]) => {
    const table = tableRows(report, 'Side issues');
    return table.rows.map(row => ({
      phase,
      name,
      issue: columnOf(table, row, 'side issue', 0),
      evidence: columnOf(table, row, 'evidence', 1),
    }));
  });
  const fixed = new Set(
    found.map(row => FIXED_HERE.exec(row.issue)?.[1].trim()).filter(Boolean),
  );
  return found.filter(
    row => !FIXED_HERE.test(row.issue) && !fixed.has(row.issue.trim()),
  );
};

const phaseKey = phase =>
  phase
    .toLowerCase()
    .replace(/\.md$/, '')
    .replace(/[#_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The count Close appends to a side issue the noted log already holds. */
const NOTED_BEFORE = /\s*\(noted \d+\s*[×x]\s*before:[^)]*\)\s*$/i;

const issueKey = cell =>
  plain(cell.replace(NOTED_BEFORE, '')).replace(/\s+/g, ' ');

/**
 * The reports close.md's table collects too few side issues from: fewer of its
 * rows name the report's phase than the report lists (a merged row counts for
 * every phase it names). Each comes with its counts and `missing`, the report
 * rows whose side-issue text no close.md row holds.
 */
const shortReports = (id, closeReport) => {
  const table = tableRows(closeReport, 'Side issues found');
  const named = new Map();
  for (const row of table.rows) {
    const phases = columnOf(table, row, 'phase', 0)
      .split(/[,;/&+]|\band\b/)
      .map(phaseKey);
    for (const phase of new Set(phases)) {
      named.set(phase, (named.get(phase) ?? 0) + 1);
    }
  }
  const held = table.rows.map(row =>
    issueKey(columnOf(table, row, 'side issue', 1)),
  );
  const byPhase = new Map();
  for (const row of openReportRows(id)) {
    byPhase.set(row.phase, [...(byPhase.get(row.phase) ?? []), row]);
  }
  return [...byPhase].flatMap(([phase, rows]) => {
    const collected = named.get(phaseKey(phase)) ?? 0;
    if (collected >= rows.length) {
      return [];
    }
    const missing = rows.filter(
      row => !held.some(cell => cell.includes(issueKey(row.issue))),
    );
    return [
      { phase, name: rows[0].name, listed: rows.length, collected, missing },
    ];
  });
};

const leftOutRows = (id, closeReport) =>
  shortReports(id, closeReport).flatMap(report => report.missing);

const uncollected = (id, closeReport) =>
  shortReports(id, closeReport).map(
    ({ phase, name, listed, collected }) =>
      `${phase} (${listed} in ${name}${collected ? `, ${collected} collected` : ''})`,
  );

const closeText = id => {
  const file = join(taskDir(id), 'close.md');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};

const unansweredLines = state => {
  const table = tableRows(closeText(state.task), 'Side issues found');
  const headings = backlogHeadings();
  const open = table.rows
    .filter(row => unanswered(backlogValue(table, row), headings))
    .map(row => {
      const value = backlogValue(table, row);
      const issue = columnOf(table, row, 'side issue', 1) || row.join(' | ');
      const mismatch = entryMismatch(value, headings);
      return value === 'new'
        ? issue
        : `${issue} (backlog cell "${cellOf(table, row, 'backlog')}"${mismatch ? `: ${mismatch}` : ''})`;
    });
  if (!open.length) {
    return [];
  }
  const close = state.sessions.findLast(s => s.phase === 'close')?.id ?? '?';
  return [
    `${state.task} · ${plural(open.length, 'side issue')} in close.md still unanswered: ${open.join('; ')}. Answer them in Close (claude attach ${close}), or set their backlog cell to noted yourself.`,
  ];
};

/**
 * Appends to the noted log the side issues no Close session recorded there:
 * the `missing` rows of shortReports, all of them when the run stopped before
 * Close (`unreviewed`), and close.md rows marked `noted` by hand
 * (`noted`). A side issue the log already holds for this task, compared
 * without a NOTED_BEFORE count, is not added again.
 */
const logSideIssues = state => {
  const text = closeText(state.task);
  const table = tableRows(text, 'Side issues found');
  const rows = [
    ...table.rows
      .filter(row => backlogValue(table, row) === 'noted')
      .map(row => ({
        phase: columnOf(table, row, 'phase', 0),
        issue: columnOf(table, row, 'side issue', 1).replace(NOTED_BEFORE, ''),
        evidence: columnOf(table, row, 'evidence', 2),
        status: 'noted',
      })),
    ...leftOutRows(state.task, text).map(row => ({
      ...row,
      status: 'unreviewed',
    })),
  ];
  const log = existsSync(NOTED_LOG)
    ? readFileSync(NOTED_LOG, 'utf8')
    : NOTED_LOG_HEADER;
  const logged = parseTable(log.split(/\r?\n/));
  const known = new Set(
    logged.rows.map(
      row =>
        `${cellOf(logged, row, 'task')}\0${cellOf(logged, row, 'side issue').replace(NOTED_BEFORE, '').trim()}`,
    ),
  );
  const added = new Map();
  for (const row of rows) {
    const key = `${state.task}\0${row.issue.trim()}`;
    if (row.issue.trim() && !known.has(key) && !added.has(key)) {
      added.set(key, row);
    }
  }
  if (!added.size) {
    return;
  }
  const date = localDate();
  const lines = [...added.values()].map(
    row =>
      `| ${[date, state.task, row.phase, row.status, row.issue, row.evidence]
        .map(cell => cell.replace(/\|/g, '\\|'))
        .join(' | ')} |`,
  );
  mkdirSync(TASKS, { recursive: true });
  writeFileSync(NOTED_LOG, `${log.replace(/\n*$/, '\n')}${lines.join('\n')}\n`);
  const noted = [...added.values()].filter(row => row.status === 'noted');
  const unreviewed = [...added.values()].filter(
    row => row.status === 'unreviewed',
  );
  if (noted.length) {
    say(
      `${state.task} · logged ${plural(noted.length, 'side issue')} you noted in close.md to doc-temp/tasks/side-issues-noted.md`,
    );
  }
  if (unreviewed.length) {
    say(
      `${state.task} · logged ${plural(unreviewed.length, 'side issue')} as unreviewed in doc-temp/tasks/side-issues-noted.md: ${unreviewed.map(row => row.issue).join('; ')}`,
    );
  }
};

const notBackAtStart = state => {
  const head = state.baseline?.head;
  const problems = [];
  if (head) {
    if (gitExit(['cat-file', '-e', `${head}^{commit}`]).status !== 0) {
      throw new Exit(
        2,
        `${state.task} · the run's starting commit ${head} no longer exists`,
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
  return problems.length
    ? [
        `${state.task} · the repo isn't back where the run started${head ? ` (${head.slice(0, 7)})` : ''}:`,
        ...problems,
        'Revert them, then run --discard again.',
      ]
    : [];
};

/**
 * Ignored paths any run may add (doc-temp/ and build outputs the project's own
 * commands regenerate); listing them would bury the changes that matter.
 */
const REGENERATED =
  /^(doc-temp|coverage|android\/(.+\/)?build|android\/\.gradle|android\/\.kotlin|android\/app\/\.cxx)(\/|$)/;

const configChanges = (before, after) => {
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
        `git config: ${key} was added; undo: git config --local --unset-all ${key}`,
      ];
    }
    return old.length === 1
      ? [
          `git config: ${key} changed; undo: git config --local ${key} ${quote(old[0])}`,
        ]
      : [
          `git config: ${key} changed; edit .git/config: ${key} was ${old.join(', ')}`,
        ];
  });
};

const outsideGit = (state, reports, filed, folder) => {
  const lines = [];
  const base = state.baseline;
  if (base) {
    const commits = git(['log', '--oneline', `${base.head}..HEAD`]).trim();
    if (commits) {
      lines.push(
        `commits since the start (no net change): ${commits.split(/\r?\n/).join('; ')}`,
      );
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
      lines.push(
        `the backlog changed since the run started (${plural(filed, 'side issue')} filed by this run); compare with ${folder}/backlog-at-start.md`,
      );
    }
  }
  for (const [phase, report] of reports) {
    const table = tableRows(report, 'Outside git');
    for (const row of table.rows) {
      const undo = columnOf(table, row, 'undo', 1);
      lines.push(
        `${phase}: ${columnOf(table, row, 'change', 0)}${undo ? ` (undo: ${undo})` : ''}`,
      );
    }
  }
  return lines;
};

/**
 * Throws a run away once its change is reverted. It refuses, changing nothing,
 * while a side issue in close.md is unanswered or HEAD's tree or the working
 * tree differs from where the run started; then it removes the sessions, logs
 * the side issues, archives the folder and stops the devices. It never undoes
 * anything outside git: it prints those changes for the owner to undo.
 */
const discardCommand = id => {
  const state = loadState(id);
  if (!state) {
    throw new Exit(2, `${id} has no task folder`);
  }
  if (!state.baseline) {
    say(`${id} · no starting point recorded; checked the working tree only`);
  }
  const refusals = [...unansweredLines(state), ...notBackAtStart(state)];
  if (refusals.length) {
    throw new Exit(1, refusals.join('\n'));
  }
  const left = removeSessions(state);
  const after = notBackAtStart(state);
  if (after.length) {
    throw new Exit(1, after.join('\n'));
  }
  if (readLock()?.task === id) {
    unlinkSync(LOCK);
  }
  logSideIssues(state);
  const reports = runReports(id);
  const collected = tableRows(closeText(id), 'Side issues found');
  const filed = collected.rows.filter(row =>
    backlogValue(collected, row).startsWith('filed fix-'),
  ).length;
  state.status = 'discarded';
  state.discardedAt = new Date().toISOString();
  if (left.length) {
    state.survivors = left;
  }
  saveState(state);
  const { name, failure } = archiveRun(state);
  const folder = name
    ? `doc-temp/tasks/_archive/${name}`
    : `doc-temp/tasks/${id}`;
  say(`${id} · discarded; its reports are in ${folder}/`);
  say(`${id} · devices: ${stopDevices()}`);
  for (const line of outsideGit(state, reports, filed, folder)) {
    say(`${id} · ${line}`);
  }
  if (left.length || failure) {
    throw new Exit(1, failure ?? '');
  }
};

const cleanCommand = (id, force) => {
  const state = loadState(id);
  const refusals = state ? unansweredLines(state) : [];
  if (changedPaths().length && !force) {
    refusals.push(
      `${id} · the tree still has changes; commit or revert first (or --force)`,
    );
  }
  if (refusals.length) {
    throw new Exit(1, refusals.join('\n'));
  }
  const left = state ? removeSessions(state) : [];
  if (readLock()?.task === id) {
    unlinkSync(LOCK);
  }
  let archived = { name: null, failure: null };
  if (state) {
    logSideIssues(state);
    state.status = 'cleaned';
    state.cleanedAt = new Date().toISOString();
    if (left.length) {
      state.survivors = left;
    }
    saveState(state);
    archived = archiveRun(state);
  }
  say(
    left.length
      ? `${id} · cleaned, but ${plural(left.length, 'session')} ${left.length === 1 ? 'is' : 'are'} left`
      : `${id} · cleaned`,
  );
  if (archived.name) {
    say(`${id} · archived to doc-temp/tasks/_archive/${archived.name}/`);
  }
  say(`${id} · devices: ${stopDevices()}`);
  if (left.length || archived.failure) {
    throw new Exit(1, archived.failure ?? '');
  }
};

const statusCommand = () => {
  if (!existsSync(TASKS)) {
    console.log('no tasks');
    return;
  }
  const listed = agents();
  const holder = readLock()?.task;
  for (const id of taskIds()) {
    const state = loadState(id);
    if (!state || FINISHED.includes(state.status)) {
      continue;
    }
    const step =
      state.phase === 'check' ? `check #${state.attempt}` : state.phase;
    const parts = [`${id}  ${step}  ${state.status}`];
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
};

const USAGE =
  'usage: node scripts/task-next.mjs <FIX-ID> --done <phase> | --lock | --unchanged | --start [--diagnose] | --from check|look|close | --clean [--force] | --discard | --needs-device | --device-passed | --commit-check\n       node scripts/task-next.mjs --status | --needs-device | --commit-check';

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
  freeStaleLock();
  switch (option) {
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
