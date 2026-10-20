import { spawnSync } from 'child_process';
import { statSync } from 'fs';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';

import { readTable } from './fix-task-launcher.mjs';

/**
 * The emulator and the 8081 Metro as two Windows scheduled tasks, so that
 * Task Scheduler, not the shell that asked, owns both processes: Claude Code
 * stops an idle session's background shells under low memory.
 *
 *   register [-Avd <name>]  define both tasks (the owner, once; never Claude)
 *   ensure                  start whichever is down
 *   heal-metro              restart 8081 only when it is not serving or runs
 *                           an older config
 *
 * `ensure` and `heal-metro` exit 0 when the services are up, 1 when a start
 * failed, 2 when a task isn't registered or the check can't run.
 */

export const TASKS = { emulator: 'PET-Emulator', metro: 'PET-Metro' };

export const DEFAULT_AVD = 'Medium_Phone_API_36.1';

const METRO_URL = 'http://localhost:8081';
const BUNDLE_PATH = '/index.bundle?platform=android&dev=true';

const SECONDS = 1000;
const BOOT_TIMEOUT = 180 * SECONDS;
const STATUS_TIMEOUT = 120 * SECONDS;
const BUNDLE_TIMEOUT = 300 * SECONDS;

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** The Android SDK folder: `ANDROID_HOME`, else the default under `LOCALAPPDATA`. */
export const sdkRoot = env =>
  env.ANDROID_HOME || join(env.LOCALAPPDATA ?? '', 'Android', 'Sdk');

/**
 * The definition `register` gives the task `name`, one of `TASKS`. Both run
 * only when started (no trigger), never time out, ignore battery state, and
 * ignore a second start while one is running.
 */
export const taskDefinition = (name, { repo, sdk, avd = DEFAULT_AVD }) => {
  const settings = {
    executionTimeLimit: 'PT0S',
    disallowStartIfOnBatteries: false,
    stopIfGoingOnBatteries: false,
    multipleInstances: 'IgnoreNew',
  };
  const common = { name, logonType: 'Interactive', triggers: [], settings };
  if (name === TASKS.emulator) {
    return {
      ...common,
      execute: join(sdk, 'emulator', 'emulator.exe'),
      argument: `-avd ${avd}`,
      workingDirectory: join(sdk, 'emulator'),
    };
  }
  if (name === TASKS.metro) {
    return {
      ...common,
      execute: 'cmd.exe',
      argument: `/d /k "cd /d ${repo} && pnpm start --reset-cache"`,
      workingDirectory: repo,
    };
  }
  throw new Error(`unknown task ${name}`);
};

const psQuote = text => `'${String(text).replaceAll("'", "''")}'`;

/** The PowerShell that registers `definitions`, replacing any existing task. */
export const registerScript = definitions =>
  [
    "$ErrorActionPreference = 'Stop'",
    '$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\\$env:USERNAME" -LogonType Interactive -RunLevel Limited',
    '$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew',
    ...definitions.map(
      d =>
        `Register-ScheduledTask -TaskName ${psQuote(d.name)} -Action (New-ScheduledTaskAction -Execute ${psQuote(d.execute)} -Argument ${psQuote(d.argument)} -WorkingDirectory ${psQuote(d.workingDirectory)}) -Principal $principal -Settings $settings -Force | Out-Null`,
    ),
  ].join('\n');

/** The tasks `ensure` runs, given which services are already up. */
export const ensurePlan = ({ emulatorUp, metroUp }) => [
  ...(emulatorUp ? [] : [TASKS.emulator]),
  ...(metroUp ? [] : [TASKS.metro]),
];

const METRO_CONFIG_FILES = ['metro.config.js', 'babel.config.js'];

const FILETIME_EPOCH_OFFSET_MS = 11644473600000;

/** A Windows FILETIME (100 ns ticks since 1601, UTC) in epoch ms; 0 is `null`. */
export const fileTimeToMs = created =>
  created ? created / 10000 - FILETIME_EPOCH_OFFSET_MS : null;

/** The newest mtime (epoch ms) of Metro's config files in `repo`, or `null`. */
export const configChangedAt = (
  repo,
  stat = path => statSync(path, { throwIfNoEntry: false }),
) => {
  const times = METRO_CONFIG_FILES.map(
    file => stat(join(repo, file))?.mtimeMs,
  ).filter(time => time !== undefined);
  return times.length > 0 ? Math.max(...times) : null;
};

/**
 * `'restart'` for a Metro that doesn't answer `/status`, doesn't serve a
 * bundle (HTTP 200), or started before its config last changed, since Metro
 * reads its config only at start-up. `'none'` otherwise, including when either
 * time is unknown (`null`).
 */
export const healPlan = ({
  statusOk,
  bundleCode,
  startedAt,
  configChangedAt,
}) =>
  !statusOk ||
  bundleCode !== 200 ||
  (startedAt != null && configChangedAt != null && configChangedAt > startedAt)
    ? 'restart'
    : 'none';

/**
 * `pid` and every process descended from it, deepest first: what to stop so
 * nothing keeps the port. Never includes `pid`'s parent. A "child" created
 * before its parent is an unrelated process with a reused PID.
 */
export const listenerTree = (pid, table) => {
  const byPid = new Map(table.processes.map(p => [p.pid, p]));
  const root = byPid.get(pid);
  if (!root) {
    return [];
  }
  const found = [];
  const visit = parent => {
    for (const child of table.processes) {
      if (
        child.ppid === parent.pid &&
        child.pid !== parent.pid &&
        child.created >= parent.created &&
        !found.includes(child.pid)
      ) {
        visit(child);
      }
    }
    found.push(parent.pid);
  };
  visit(root);
  return found;
};

const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  return result;
};

const sleep = ms => new Promise(done => setTimeout(done, ms));

const waitFor = async (check, timeout) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) {
      return true;
    }
    await sleep(2 * SECONDS);
  }
  return false;
};

const emulatorSerials = ({ ready }) =>
  run('adb', ['devices'])
    .stdout.split(/\r?\n/)
    .map(line => line.split('\t'))
    .filter(
      ([serial, state]) =>
        /^emulator-\d+$/.test(serial) && (!ready || state === 'device'),
    )
    .map(([serial]) => serial);

const booted = () =>
  emulatorSerials({ ready: true }).some(
    serial =>
      run('adb', [
        '-s',
        serial,
        'shell',
        'getprop',
        'sys.boot_completed',
      ]).stdout.trim() === '1',
  );

const statusOk = async () => {
  try {
    const response = await fetch(`${METRO_URL}/status`, {
      signal: AbortSignal.timeout(5 * SECONDS),
    });
    return (await response.text()).trim() === 'packager-status:running';
  } catch {
    return false;
  }
};

const bundleCode = async () => {
  try {
    const response = await fetch(`${METRO_URL}${BUNDLE_PATH}`, {
      signal: AbortSignal.timeout(BUNDLE_TIMEOUT),
    });
    await response.body?.cancel();
    return response.status;
  } catch {
    return null;
  }
};

const taskExists = name =>
  run('schtasks', ['/query', '/tn', name]).status === 0;

const runTask = name => run('schtasks', ['/run', '/tn', name]).status === 0;

// PET-Metro's `cmd /k` window outlives a crashed Metro, and under IgnoreNew a
// task that still counts as running ignores `/run`.
const freshRun = name => {
  run('schtasks', ['/end', '/tn', name]);
  return runTask(name);
};

const missingTasks = () =>
  Object.values(TASKS).filter(name => !taskExists(name));

const register = args => {
  const avdAt = args.findIndex(arg => arg.toLowerCase() === '-avd');
  const avd = avdAt === -1 ? DEFAULT_AVD : args[avdAt + 1];
  if (!avd) {
    console.error('-Avd needs an AVD name');
    return 2;
  }
  const options = { repo: REPO_ROOT, sdk: sdkRoot(process.env), avd };
  const definitions = Object.values(TASKS).map(name =>
    taskDefinition(name, options),
  );
  const result = run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    registerScript(definitions),
  ]);
  if (result.status !== 0) {
    console.error(result.stderr.trim());
    return 1;
  }
  for (const d of definitions) {
    console.log(
      `${d.name}: ${d.execute} ${d.argument} (in ${d.workingDirectory})`,
    );
  }
  return 0;
};

const ensure = async () => {
  const missing = missingTasks();
  if (missing.length > 0) {
    console.log(
      `not registered: ${missing.join(', ')}; run register from your own terminal`,
    );
    return 2;
  }
  const emulatorUp = emulatorSerials({ ready: false }).length > 0;
  const metroUp = await statusOk();
  const plan = ensurePlan({ emulatorUp, metroUp });
  let failed = false;
  const startEmulator = plan.includes(TASKS.emulator);
  if (startEmulator && !runTask(TASKS.emulator)) {
    console.log('emulator: failed: the task did not start');
    failed = true;
  } else if (!(await waitFor(booted, BOOT_TIMEOUT))) {
    console.log('emulator: failed: not booted within 180 s');
    failed = true;
  } else {
    console.log(`emulator: ${startEmulator ? 'started' : 'already up'}`);
  }
  if (!plan.includes(TASKS.metro)) {
    console.log('metro (8081): already up');
  } else if (
    !freshRun(TASKS.metro) ||
    !(await waitFor(statusOk, STATUS_TIMEOUT))
  ) {
    console.log('metro (8081): failed: /status not answering within 120 s');
    failed = true;
  } else {
    console.log('metro (8081): started');
  }
  return failed ? 1 : 0;
};

const listenerStartedAt = () => {
  try {
    const table = readTable();
    const listener = table.processes.find(p => p.pid === table.listener);
    return fileTimeToMs(listener?.created);
  } catch {
    return null;
  }
};

const healMetro = async () => {
  const startedAt = listenerStartedAt();
  const ok = await statusOk();
  const code = ok ? await bundleCode() : null;
  const changedAt = configChangedAt(REPO_ROOT);
  if (
    healPlan({
      statusOk: ok,
      bundleCode: code,
      startedAt,
      configChangedAt: changedAt,
    }) === 'none'
  ) {
    console.log(
      `metro (8081): serving${startedAt == null ? ' (start time unknown)' : ''}`,
    );
    return 0;
  }
  if (!taskExists(TASKS.metro)) {
    console.log(
      `not registered: ${TASKS.metro}; run register from your own terminal`,
    );
    return 2;
  }
  let table;
  try {
    table = readTable();
  } catch (error) {
    console.log(
      `metro (8081): failed: could not read the process table: ${error.message}`,
    );
    return 1;
  }
  for (const pid of listenerTree(table.listener, table)) {
    run('taskkill', ['/PID', String(pid), '/F']);
  }
  const restarted =
    freshRun(TASKS.metro) &&
    (await waitFor(statusOk, STATUS_TIMEOUT)) &&
    (await bundleCode()) === 200;
  const reason = !ok
    ? 'was not answering'
    : code !== 200
      ? `was bundle ${code ?? 'timeout'}`
      : 'config changed after start';
  console.log(
    restarted
      ? `metro (8081): restarted (${reason})`
      : 'metro (8081): failed: no 200 bundle after the restart',
  );
  return restarted ? 0 : 1;
};

const main = async () => {
  const [command, ...args] = process.argv.slice(2);
  if (process.platform !== 'win32') {
    console.error(`skipped: ${process.platform}`);
    process.exit(2);
  }
  const commands = {
    register: () => register(args),
    ensure,
    'heal-metro': healMetro,
  };
  if (!commands[command]) {
    console.error(
      'usage: node scripts/dev-services.mjs register [-Avd <name>] | ensure | heal-metro',
    );
    process.exit(2);
  }
  // process.exit() while a fetch socket is still closing aborts Node on
  // Windows (libuv's UV_HANDLE_CLOSING assertion), so the loop drains first.
  try {
    process.exitCode = await commands[command]();
  } catch (error) {
    console.error(`could not check: ${error.message}`);
    process.exitCode = 2;
  }
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
