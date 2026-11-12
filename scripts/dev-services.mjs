import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';

/**
 * Starts the emulator and the 8081 Metro through the Windows scheduled tasks
 * PET-Emulator and PET-Metro, so Task Scheduler owns both processes rather than
 * the Claude Code session that asked: Claude Code stops an idle session's
 * background shells when memory runs low. `stop` ends only what those tasks
 * started; an emulator or Metro started any other way keeps running.
 *
 *   ensure [emulator|metro] [--restart]  |  stop [emulator|metro]
 *
 * Exits 0 when what was asked for is up, or stopped; 1 when a start, wait or
 * stop failed; 2 when a task isn't registered or a check can't run; and 3 when
 * --restart finds 8081 served by a Metro that Task Scheduler doesn't own.
 */

export const TASKS = { emulator: 'PET-Emulator', metro: 'PET-Metro' };

const env = process.env;
const STATUS_URL =
  env.DEV_SERVICES_STATUS_URL ?? 'http://localhost:8081/status';
const BOOT_MS = Number(env.DEV_SERVICES_BOOT_MS ?? 180000);
const METRO_MS = Number(env.DEV_SERVICES_METRO_MS ?? 120000);
const POLL_MS = Number(env.DEV_SERVICES_POLL_MS ?? 3000);
const STOP_MS = Number(env.DEV_SERVICES_STOP_MS ?? 15000);

const METRO_OWNER = `$c = Get-NetTCPConnection -LocalPort 8081 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $c) { '{"top":null,"task":false}'; exit }
$p = $c.OwningProcess
while ($true) {
  $x = Get-CimInstance Win32_Process -Filter "ProcessId=$p"
  if (-not $x) { break }
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($x.ParentProcessId)"
  if (-not $parent) { '{"top":' + $x.ProcessId + ',"task":false}'; exit }
  if ($parent.Name -eq 'svchost.exe') { '{"top":' + $x.ProcessId + ',"task":true}'; exit }
  $p = $x.ParentProcessId
}
'{"top":null,"task":false}'`;

const EMULATORS = `$found = @(Get-CimInstance Win32_Process -Filter "Name='emulator.exe'" | ForEach-Object {
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ParentProcessId)"
  $avd = if ($_.CommandLine -match '-avd\\s+(\\S+)') { $Matches[1] } else { $null }
  [pscustomobject]@{ pid = $_.ProcessId; task = ($parent.Name -eq 'svchost.exe'); avd = $avd; watchdog = ($_.CommandLine -match '\\s-kill\\s') }
})
ConvertTo-Json -Compress -InputObject $found`;

class Exit extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const say = line =>
  console.log(`${new Date().toTimeString().slice(0, 5)} ${line}`);

const sdkTool = (...parts) => {
  const sdk =
    env.ANDROID_HOME || join(env.LOCALAPPDATA ?? '', 'Android', 'Sdk');
  const path = join(sdk, ...parts);
  return existsSync(path) ? path : null;
};

const command = (standIn, fallback) => {
  const program = env[standIn] ?? fallback;
  return program.endsWith('.mjs')
    ? [process.execPath, [program]]
    : [program, []];
};

const run = ([program, prefix], args) => {
  try {
    return {
      ok: true,
      out: execFileSync(program, [...prefix, ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
      }),
    };
  } catch (error) {
    if (error.status == null && error.code) {
      throw new Exit(2, `${program} couldn't run (${error.code})`);
    }
    return { ok: false, out: String(error.stdout ?? '') };
  }
};

const adb = () =>
  command('DEV_SERVICES_ADB', sdkTool('platform-tools', 'adb.exe') ?? 'adb');
const schtasks = () => command('DEV_SERVICES_SCHTASKS', 'schtasks');
const taskkill = () => command('DEV_SERVICES_TASKKILL', 'taskkill');
const powershell = () => command('DEV_SERVICES_POWERSHELL', 'powershell.exe');

const sleep = ms => new Promise(done => setTimeout(done, ms));

const waitFor = async (check, ms) => {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(POLL_MS);
  }
};

const emulatorSerial = () => {
  const devices = run(adb(), ['devices']);
  return devices.ok
    ? (/^(emulator-\d+)\tdevice\s*$/m.exec(devices.out)?.[1] ?? null)
    : null;
};

const READY_CHECK =
  'getprop sys.boot_completed; getprop init.svc.bootanim; touch /sdcard/.dev-services && rm /sdcard/.dev-services && echo writable';

/**
 * Ready, not just booted: on a cold boot sys.boot_completed reads 1 before the
 * boot animation stops and /sdcard is mounted. PET-Emulator must not run with
 * -no-boot-anim, or init.svc.bootanim never reads stopped.
 */
const emulatorUp = () => {
  const serial = emulatorSerial();
  if (!serial) {
    return false;
  }
  const ready = run(adb(), ['-s', serial, 'shell', READY_CHECK]).out;
  return ready.trim().split(/\s+/).join(' ') === '1 stopped writable';
};

const metroUp = async () => {
  try {
    const response = await fetch(STATUS_URL, {
      signal: AbortSignal.timeout(2000),
    });
    return (await response.text()).trim() === 'packager-status:running';
  } catch {
    return false;
  }
};

const requireTask = name => {
  if (!run(schtasks(), ['/query', '/tn', name]).ok) {
    throw new Exit(
      2,
      `${name} isn't registered; register it once as README's "Running a task" shows`,
    );
  }
};

const startTask = name => {
  if (!run(schtasks(), ['/run', '/tn', name]).ok) {
    throw new Exit(1, `${name} couldn't be started`);
  }
};

const ensureEmulator = async () => {
  const listed = emulatorSerial() !== null;
  if (!listed) {
    requireTask(TASKS.emulator);
    startTask(TASKS.emulator);
  }
  if (!(await waitFor(emulatorUp, BOOT_MS))) {
    throw new Exit(1, `emulator: not booted within ${BOOT_MS / 1000} s`);
  }
  say(listed ? 'emulator: up' : 'emulator: started');
};

const metroOwner = () => {
  const found = run(powershell(), [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    METRO_OWNER,
  ]);
  try {
    return JSON.parse(found.out.trim());
  } catch {
    throw new Exit(2, "couldn't tell which process serves 8081");
  }
};

const killMetro = async top => {
  run(taskkill(), ['/T', '/F', '/PID', String(top)]);
  if (!(await waitFor(async () => !(await metroUp()), METRO_MS))) {
    throw new Exit(
      1,
      `metro: still serving ${METRO_MS / 1000} s after it was stopped`,
    );
  }
};

const ensureMetro = async restart => {
  if (await metroUp()) {
    if (!restart) {
      say('metro: up');
      return;
    }
    const owner = metroOwner();
    if (!owner.task || !owner.top) {
      throw new Exit(
        3,
        '8081 was started by hand; ask the owner to restart it',
      );
    }
    requireTask(TASKS.metro);
    await killMetro(owner.top);
  } else {
    requireTask(TASKS.metro);
  }
  startTask(TASKS.metro);
  if (!(await waitFor(metroUp, METRO_MS))) {
    throw new Exit(1, `metro: not serving within ${METRO_MS / 1000} s`);
  }
  say(restart ? 'metro: restarted' : 'metro: started');
};

/**
 * The running emulators, as { pid, task, avd }. `adb emu kill` leaves
 * `emulator -kill <pid> -sleep 20` watchdogs that exit by themselves; they
 * aren't emulators and are left out.
 */
const emulatorProcesses = () => {
  const found = run(powershell(), [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    EMULATORS,
  ]);
  try {
    const list = JSON.parse(found.out.trim() || '[]');
    return (Array.isArray(list) ? list : [list]).filter(proc => !proc.watchdog);
  } catch {
    throw new Exit(2, "couldn't read the emulator processes");
  }
};

const running = pid => emulatorProcesses().some(proc => proc.pid === pid);

/** The reachable emulator whose console names this AVD, or null. */
const serialOf = avd => {
  const devices = run(adb(), ['devices']).out;
  return (
    [...devices.matchAll(/^(emulator-\d+)\tdevice\s*$/gm)]
      .map(match => match[1])
      .find(
        serial =>
          run(adb(), ['-s', serial, 'emu', 'avd', 'name'])
            .out.split(/\r?\n/)[0]
            .trim() === avd,
      ) ?? null
  );
};

/**
 * `adb shell sync` first, so the data partition is written out, then
 * `adb emu kill`. An emulator adb can't reach (listed offline, its window Not
 * Responding) or one that outlives the kill is ended with `taskkill`.
 */
const stopEmulator = async () => {
  const processes = emulatorProcesses();
  const owned = processes.filter(proc => proc.task);
  if (!owned.length) {
    say(
      processes.length
        ? 'emulator: not started by PET-Emulator; left running'
        : 'emulator: not running',
    );
    return;
  }
  for (const proc of owned) {
    const serial = proc.avd ? serialOf(proc.avd) : null;
    if (serial) {
      run(adb(), ['-s', serial, 'shell', 'sync']);
      run(adb(), ['-s', serial, 'emu', 'kill']);
    }
    if (serial && (await waitFor(() => !running(proc.pid), STOP_MS))) {
      continue;
    }
    run(taskkill(), ['/T', '/F', '/PID', String(proc.pid)]);
    if (!(await waitFor(() => !running(proc.pid), STOP_MS))) {
      throw new Exit(
        1,
        `emulator: still running ${STOP_MS / 1000} s after taskkill`,
      );
    }
  }
  say('emulator: stopped');
};

const stopMetro = async () => {
  const owner = metroOwner();
  if (!owner.top) {
    say('metro: not running');
    return;
  }
  if (!owner.task) {
    say('metro: not started by PET-Metro; left running');
    return;
  }
  await killMetro(owner.top);
  say('metro: stopped');
};

const USAGE =
  'usage: node scripts/dev-services.mjs ensure [emulator|metro] [--restart] | stop [emulator|metro]';

const main = async args => {
  const [verb, ...rest] = args;
  const restart = rest.includes('--restart');
  const targets = rest.filter(arg => arg !== '--restart');
  if (!['ensure', 'stop'].includes(verb) || targets.length > 1) {
    throw new Exit(2, USAGE);
  }
  const target = targets[0] ?? 'both';
  if (!['both', 'emulator', 'metro'].includes(target)) {
    throw new Exit(2, USAGE);
  }
  if (restart && verb === 'stop') {
    throw new Exit(2, '--restart applies to ensure only');
  }
  if (restart && target !== 'metro') {
    throw new Exit(2, '--restart applies to metro only');
  }
  if (process.platform !== 'win32' && !env.DEV_SERVICES_SCHTASKS) {
    throw new Exit(2, 'dev-services runs on Windows only');
  }
  if (verb === 'stop') {
    if (target !== 'metro') {
      await stopEmulator();
    }
    if (target !== 'emulator') {
      await stopMetro();
    }
    return;
  }
  if (target !== 'metro') {
    await ensureEmulator();
  }
  if (target !== 'emulator') {
    await ensureMetro(restart);
  }
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof Exit)) {
      throw error;
    }
    console.error(error.message);
    process.exitCode = error.code;
  }
}
