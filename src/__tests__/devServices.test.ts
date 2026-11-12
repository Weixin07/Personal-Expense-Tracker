import { spawn } from 'child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

const SCRIPT = join(__dirname, '..', '..', 'scripts', 'dev-services.mjs');
const TOOLS = ['adb', 'schtasks', 'taskkill', 'powershell'];
const READY_CHECK =
  /^getprop sys\.boot_completed; getprop init\.svc\.bootanim; touch (\S+) && rm \1 && echo writable$/;

/**
 * Stand-in for adb, schtasks, taskkill and the PowerShell owner lookup; each is
 * a copy named after its tool. They log every call to calls.jsonl and share
 * world.json. `schtasks /run` boots the emulator or starts Metro. An adb shell
 * call answers as the readiness check would: `booting` prints nothing, `booted`
 * has boot_completed but a running boot animation and no writable /sdcard, as
 * on a cold boot, and `up` is ready. Each turns `up` after one call, except
 * `booting` with `neverBoots`. `offline` is listed but unreachable, so its
 * `emu kill` fails; otherwise `emu kill` ends the emulator unless `unkillable`.
 * `taskkill` ends the emulator process it names (unless `unkillable`), or else
 * Metro. The PowerShell lookup answers `emulators` to the emulator process
 * query and `metroOwner` otherwise. The test's HTTP server answers /status
 * from `metro`.
 */
const STUB = `import { appendFileSync, readFileSync, writeFileSync } from 'fs';
import { basename, join } from 'path';
const dir = process.env.STUB_DIR;
const tool = basename(process.argv[1], '.mjs');
const args = process.argv.slice(2);
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify([tool, ...args]) + '\\n');
const file = join(dir, 'world.json');
const world = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(world));
if (tool === 'adb') {
  if (args[0] === 'devices') {
    process.stdout.write('List of devices attached\\n' + (world.phone ? 'R5CX1234\\tdevice\\n' : '') + (world.emulator === 'off' ? '' : 'emulator-5554\\t' + (world.emulator === 'offline' ? 'offline' : 'device') + '\\n') + '\\n');
  } else if (args[2] === 'emu' && args[3] === 'avd') {
    process.stdout.write((world.emulators?.[0]?.avd ?? '') + '\\nOK\\n');
  } else if (args[2] === 'emu' && args[3] === 'kill') {
    if (world.emulator === 'offline') {
      process.stderr.write('error: device offline\\n');
      process.exit(1);
    }
    if (!world.unkillable) {
      world.emulator = 'off';
      world.emulators = [];
      save();
    }
  } else if (args[3] === 'sync') {
    process.stdout.write('');
  } else if (args[0] !== '-s' && world.phone) {
    process.stdout.write('1\\n');
  } else {
    process.stdout.write({ up: '1\\nstopped\\nwritable\\n', booted: '1\\nrunning\\n' }[world.emulator] ?? '\\n\\n');
    if (world.emulator === 'booted' || (world.emulator === 'booting' && !world.neverBoots)) {
      world.emulator = 'up';
      save();
    }
  }
} else if (tool === 'schtasks') {
  const name = args[args.indexOf('/tn') + 1];
  if (!world.registered.includes(name)) {
    process.stderr.write('ERROR: The system cannot find the file specified.\\n');
    process.exit(1);
  }
  if (args[0] === '/run') {
    if (name === 'PET-Emulator') {
      world.emulator = 'booting';
    } else {
      world.metro = 'up';
    }
    save();
  }
} else if (tool === 'taskkill') {
  const pid = Number(args[args.indexOf('/PID') + 1]);
  if (world.emulators?.some(e => e.pid === pid)) {
    if (!world.unkillable) {
      world.emulators = world.emulators.filter(e => e.pid !== pid);
      world.emulator = 'off';
    }
  } else {
    world.metro = 'down';
  }
  save();
} else if (args.join(' ').includes('emulator.exe')) {
  process.stdout.write(JSON.stringify(world.emulators ?? []) + '\\n');
} else {
  process.stdout.write(JSON.stringify(world.metroOwner) + '\\n');
}
`;

type World = {
  emulator: 'off' | 'booting' | 'booted' | 'up' | 'offline';
  emulators?: {
    pid: number;
    task: boolean;
    avd: string | null;
    watchdog?: boolean;
  }[];
  unkillable?: boolean;
  neverBoots?: boolean;
  phone?: boolean;
  metro: 'up' | 'down';
  registered: string[];
  metroOwner: { top: number | null; task: boolean };
};

let dir: string;
let server: Server;
let statusUrl: string;

const world = (): World =>
  JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8'));

const setWorld = (change: Partial<World>) =>
  writeFileSync(
    join(dir, 'world.json'),
    JSON.stringify({
      emulator: 'up',
      metro: 'up',
      registered: ['PET-Emulator', 'PET-Metro'],
      metroOwner: { top: 777, task: true },
      ...change,
    }),
  );

const calls = (): string[][] =>
  existsSync(join(dir, 'calls.jsonl'))
    ? readFileSync(join(dir, 'calls.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
    : [];

const toolCalls = (tool: string) => calls().filter(call => call[0] === tool);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dev-services-'));
  for (const tool of TOOLS) {
    writeFileSync(join(dir, `${tool}.mjs`), STUB);
  }
  server = createServer((request, response) => {
    if (world().metro === 'up') {
      response.end('packager-status:running');
    } else {
      request.socket.destroy();
    }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  statusUrl = `http://127.0.0.1:${port}/status`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  rmSync(dir, { recursive: true, force: true });
});

const run = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>(
    done => {
      const child = spawn(process.execPath, [SCRIPT, ...args], {
        env: {
          ...process.env,
          STUB_DIR: dir,
          DEV_SERVICES_ADB: join(dir, 'adb.mjs'),
          DEV_SERVICES_SCHTASKS: join(dir, 'schtasks.mjs'),
          DEV_SERVICES_TASKKILL: join(dir, 'taskkill.mjs'),
          DEV_SERVICES_POWERSHELL: join(dir, 'powershell.mjs'),
          DEV_SERVICES_STATUS_URL: statusUrl,
          DEV_SERVICES_POLL_MS: '10',
          ...env,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk));
      child.on('close', status => done({ status, stdout, stderr }));
    },
  );

describe('dev-services ensure', () => {
  it('starts nothing when both are up', async () => {
    setWorld({});

    const result = await run(['ensure']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/emulator: up/);
    expect(result.stdout).toMatch(/metro: up/);
    expect(toolCalls('schtasks')).toEqual([]);
    expect(toolCalls('taskkill')).toEqual([]);
  });

  it('runs PET-Emulator when no device is attached and waits for boot', async () => {
    setWorld({ emulator: 'off' });

    const result = await run(['ensure', 'emulator']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/emulator: started/);
    expect(toolCalls('schtasks')).toEqual([
      ['schtasks', '/query', '/tn', 'PET-Emulator'],
      ['schtasks', '/run', '/tn', 'PET-Emulator'],
    ]);
    const checks = toolCalls('adb').filter(call => call[3] === 'shell');
    expect(checks.length).toBeGreaterThanOrEqual(2);
    expect(
      checks.every(
        call =>
          call.length === 5 &&
          call[2] === 'emulator-5554' &&
          READY_CHECK.test(call[4]),
      ),
    ).toBe(true);
    expect(world().emulator).toBe('up');
  });

  it('waits past boot_completed until the boot animation stops and /sdcard is writable', async () => {
    setWorld({ emulator: 'booted' });

    const result = await run(['ensure', 'emulator']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/emulator: up/);
    expect(toolCalls('adb').filter(call => call[3] === 'shell')).toHaveLength(
      2,
    );
    expect(toolCalls('schtasks')).toEqual([]);
    expect(world().emulator).toBe('up');
  });

  it('starts the emulator when only a phone is attached', async () => {
    setWorld({ emulator: 'off', phone: true });

    const result = await run(['ensure', 'emulator']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/emulator: started/);
    expect(toolCalls('schtasks')).toContainEqual([
      'schtasks',
      '/run',
      '/tn',
      'PET-Emulator',
    ]);
  });

  it("exits 2 when adb can't run, starting nothing", async () => {
    setWorld({ emulator: 'off' });

    const result = await run(['ensure'], {
      DEV_SERVICES_ADB: join(dir, 'missing', 'adb.exe'),
      DEV_SERVICES_BOOT_MS: '300',
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/adb\.exe couldn't run \(ENOENT\)/);
    expect(toolCalls('schtasks')).toEqual([]);
  });

  it("runs PET-Metro when 8081 doesn't answer", async () => {
    setWorld({ metro: 'down' });

    const result = await run(['ensure', 'metro']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/metro: started/);
    expect(toolCalls('schtasks')).toEqual([
      ['schtasks', '/query', '/tn', 'PET-Metro'],
      ['schtasks', '/run', '/tn', 'PET-Metro'],
    ]);
    expect(toolCalls('adb')).toEqual([]);
  });

  it("exits 2 when a task isn't registered", async () => {
    setWorld({ emulator: 'off', registered: [] });

    const result = await run(['ensure', 'emulator']);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(
      /PET-Emulator isn't registered; register it once as README's "Running a task" shows/,
    );
    expect(toolCalls('schtasks')).toEqual([
      ['schtasks', '/query', '/tn', 'PET-Emulator'],
    ]);
  });

  it("exits 1 when the emulator doesn't boot in time", async () => {
    setWorld({ emulator: 'off', neverBoots: true });

    const result = await run(['ensure', 'emulator'], {
      DEV_SERVICES_BOOT_MS: '300',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/emulator: not booted within 0\.3 s/);
  });

  it('restarts 8081 only when PET-Metro runs it', async () => {
    setWorld({ metroOwner: { top: 777, task: true } });

    const result = await run(['ensure', 'metro', '--restart']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/metro: restarted/);
    expect(calls().filter(call => call[0] !== 'powershell')).toEqual([
      ['schtasks', '/query', '/tn', 'PET-Metro'],
      ['taskkill', '/T', '/F', '/PID', '777'],
      ['schtasks', '/run', '/tn', 'PET-Metro'],
    ]);
    expect(world().metro).toBe('up');
  });

  it('exits 3 for a Metro started by hand', async () => {
    setWorld({ metroOwner: { top: 555, task: false } });

    const result = await run(['ensure', 'metro', '--restart']);

    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(
      /^8081 was started by hand; ask the owner to restart it$/m,
    );
    expect(toolCalls('taskkill')).toEqual([]);
    expect(toolCalls('schtasks')).toEqual([]);
    expect(world().metro).toBe('up');
  });
});

describe('dev-services stop', () => {
  const OWNED = { pid: 4321, task: true, avd: 'Medium_Phone_API_36.1' };
  const NO_METRO = { top: null, task: false };

  it('stops a PET-Emulator emulator with sync and emu kill', async () => {
    setWorld({ emulators: [OWNED], metroOwner: NO_METRO });

    const result = await run(['stop', 'emulator']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/emulator: stopped/);
    const adb = toolCalls('adb');
    const sync = adb.findIndex(
      call => call.join(' ') === 'adb -s emulator-5554 shell sync',
    );
    const kill = adb.findIndex(
      call => call.join(' ') === 'adb -s emulator-5554 emu kill',
    );
    expect(sync).toBeGreaterThanOrEqual(0);
    expect(kill).toBeGreaterThan(sync);
    expect(toolCalls('taskkill')).toEqual([]);
    expect(world().emulators).toEqual([]);
  });

  it("kills an emulator adb can't reach", async () => {
    setWorld({ emulator: 'offline', emulators: [OWNED] });

    const result = await run(['stop', 'emulator']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/emulator: stopped/);
    expect(toolCalls('taskkill')).toEqual([
      ['taskkill', '/T', '/F', '/PID', '4321'],
    ]);
    expect(toolCalls('adb').some(call => call.includes('kill'))).toBe(false);
  });

  it("leaves an emulator it didn't start running", async () => {
    setWorld({ emulators: [{ pid: 999, task: false, avd: 'Pixel_9' }] });

    const result = await run(['stop', 'emulator']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /emulator: not started by PET-Emulator; left running/,
    );
    expect(toolCalls('taskkill')).toEqual([]);
    expect(toolCalls('adb').some(call => call.includes('emu'))).toBe(false);
    expect(world().emulators).toHaveLength(1);
  });

  it('stops a PET-Metro Metro', async () => {
    setWorld({ metroOwner: { top: 777, task: true } });

    const result = await run(['stop', 'metro']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/metro: stopped/);
    expect(toolCalls('taskkill')).toEqual([
      ['taskkill', '/T', '/F', '/PID', '777'],
    ]);
    expect(world().metro).toBe('down');
  });

  it('leaves a Metro started by hand running', async () => {
    setWorld({ metroOwner: { top: 555, task: false } });

    const result = await run(['stop', 'metro']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /metro: not started by PET-Metro; left running/,
    );
    expect(toolCalls('taskkill')).toEqual([]);
    expect(world().metro).toBe('up');
  });

  it('exits 0 when nothing is running', async () => {
    setWorld({
      emulator: 'off',
      emulators: [],
      metro: 'down',
      metroOwner: NO_METRO,
    });

    const result = await run(['stop']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/emulator: not running/);
    expect(result.stdout).toMatch(/metro: not running/);
    expect(toolCalls('taskkill')).toEqual([]);
    expect(toolCalls('schtasks')).toEqual([]);
  });

  it('counts the watchdogs emu kill leaves as nothing running', async () => {
    setWorld({
      emulator: 'off',
      emulators: [
        { pid: 5001, task: false, avd: null, watchdog: true },
        { pid: 5002, task: false, avd: null, watchdog: true },
      ],
      metroOwner: NO_METRO,
    });

    const result = await run(['stop', 'emulator']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/emulator: not running/);
    expect(toolCalls('taskkill')).toEqual([]);
  });

  it('exits 1 when the emulator outlives the kill', async () => {
    setWorld({ emulators: [OWNED], unkillable: true, metroOwner: NO_METRO });

    const result = await run(['stop', 'emulator'], {
      DEV_SERVICES_STOP_MS: '200',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      /emulator: still running 0\.2 s after taskkill/,
    );
    expect(toolCalls('taskkill')).toEqual([
      ['taskkill', '/T', '/F', '/PID', '4321'],
    ]);
  });

  it('refuses stop --restart', async () => {
    setWorld({});

    const result = await run(['stop', '--restart']);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/--restart applies to ensure only/);
    expect(calls()).toEqual([]);
  });
});
