import { execFileSync, spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';

const REPO_ROOT = join(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'dev-services.mjs');

type Proc = {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string;
  created: number;
};

const proc = (pid: number, ppid: number, name: string, created: number) => ({
  pid,
  ppid,
  name,
  commandLine: '',
  created,
});

const call = <T>(expression: string, ...args: unknown[]): T =>
  JSON.parse(
    execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import * as services from '${pathToFileURL(SCRIPT).href}';
         const args = JSON.parse(process.argv[1]);
         console.log(JSON.stringify((${expression})(services, ...args)));`,
        JSON.stringify(args),
      ],
      { encoding: 'utf8' },
    ),
  );

type Definition = {
  name: string;
  execute: string;
  argument: string;
  workingDirectory: string;
  logonType: string;
  triggers: unknown[];
  settings: Record<string, unknown>;
};

const definition = (name: string, options: Record<string, string>) =>
  call<Definition>(
    '(s, name, options) => s.taskDefinition(name, options)',
    name,
    options,
  );

const METRO_UNDER_TASK: Proc[] = [
  proc(900, 4, 'svchost.exe', 1),
  proc(1000, 900, 'cmd.exe', 10),
  proc(1100, 1000, 'node.exe', 11),
  proc(1200, 1100, 'cmd.exe', 12),
  proc(1300, 1200, 'node.exe', 13),
  proc(1400, 1300, 'node.exe', 14),
  proc(1500, 1300, 'conhost.exe', 14),
];

describe('dev services', () => {
  describe('taskDefinition', () => {
    const options = { repo: 'C:\\PET', sdk: 'C:\\Sdk' };

    it.each(['PET-Emulator', 'PET-Metro'])(
      'gives %s no trigger, no time limit, no battery stop and one instance',
      name => {
        const task = definition(name, options);

        expect(task.triggers).toEqual([]);
        expect(task.logonType).toBe('Interactive');
        expect(task.settings).toEqual({
          executionTimeLimit: 'PT0S',
          disallowStartIfOnBatteries: false,
          stopIfGoingOnBatteries: false,
          multipleInstances: 'IgnoreNew',
        });
      },
    );

    it("runs the SDK's emulator with the default AVD", () => {
      const task = definition('PET-Emulator', options);

      expect(task.execute).toMatch(/Sdk[\\/]emulator[\\/]emulator\.exe$/);
      expect(task.argument).toBe('-avd Medium_Phone_API_36.1');
    });

    it('runs the AVD it is given', () => {
      expect(
        definition('PET-Emulator', { ...options, avd: 'Other_AVD' }).argument,
      ).toBe('-avd Other_AVD');
    });

    it('keeps a crashed Metro window open in the repo', () => {
      const task = definition('PET-Metro', options);

      expect(task.execute).toBe('cmd.exe');
      expect(task.argument).toBe(
        '/d /k "cd /d C:\\PET && pnpm start --reset-cache"',
      );
      expect(task.workingDirectory).toBe('C:\\PET');
    });

    it('rejects an unknown task', () => {
      expect(() => definition('PET-Other', options)).toThrow();
    });
  });

  describe('sdkRoot', () => {
    it.each([
      [{ ANDROID_HOME: 'D:\\Android', LOCALAPPDATA: 'C:\\L' }, 'D:\\Android'],
      [{ LOCALAPPDATA: 'C:\\L' }, join('C:\\L', 'Android', 'Sdk')],
    ])('uses %j', (env, expected) => {
      expect(call<string>('(s, env) => s.sdkRoot(env)', env)).toBe(expected);
    });
  });

  describe('registerScript', () => {
    it('registers each task with the settings and quotes its paths', () => {
      const script = call<string>(
        "(s) => s.registerScript([s.taskDefinition('PET-Metro', { repo: \"C:\\\\it's\", sdk: 'C:\\\\Sdk' })])",
      );

      expect(script).toContain(
        "Register-ScheduledTask -TaskName 'PET-Metro' -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/d /k \"cd /d C:\\it''s && pnpm start --reset-cache\"'",
      );
      expect(script).toContain('-ExecutionTimeLimit ([TimeSpan]::Zero)');
      expect(script).toContain('-AllowStartIfOnBatteries');
      expect(script).toContain('-DontStopIfGoingOnBatteries');
      expect(script).toContain('-MultipleInstances IgnoreNew');
      expect(script).toContain('-LogonType Interactive');
      expect(script).not.toContain('Trigger');
    });
  });

  describe('ensurePlan', () => {
    it.each([
      [false, false, ['PET-Emulator', 'PET-Metro']],
      [true, false, ['PET-Metro']],
      [false, true, ['PET-Emulator']],
      [true, true, []],
    ])(
      'with the emulator up %s and Metro up %s runs %j',
      (emulatorUp, metroUp, expected) => {
        expect(
          call<string[]>('(s, state) => s.ensurePlan(state)', {
            emulatorUp,
            metroUp,
          }),
        ).toEqual(expected);
      },
    );
  });

  describe('healPlan', () => {
    it('never restarts a Metro that answers and serves a bundle', () => {
      expect(
        call<string>('(s) => s.healPlan({ statusOk: true, bundleCode: 200 })'),
      ).toBe('none');
    });

    it.each([
      ['a failed status', { statusOk: false, bundleCode: null }],
      [
        'a failed status with a stale 200',
        { statusOk: false, bundleCode: 200 },
      ],
      ['a 500 bundle', { statusOk: true, bundleCode: 500 }],
      ['a bundle that timed out', { statusOk: true, bundleCode: null }],
    ])('restarts on %s', (_label, state) => {
      expect(call<string>('(s, state) => s.healPlan(state)', state)).toBe(
        'restart',
      );
    });

    const SERVING = { statusOk: true, bundleCode: 200 };

    it('restarts a serving Metro that started before its config changed', () => {
      expect(
        call<string>('(s, state) => s.healPlan(state)', {
          ...SERVING,
          startedAt: 1000,
          configChangedAt: 2000,
        }),
      ).toBe('restart');
    });

    it.each([
      ['the config changed before the start', 2000, 1000],
      ['the start time is unknown', null, 2000],
      ['no config file exists', 1000, null],
    ])(
      'leaves a serving Metro running when %s',
      (_label, startedAt, changed) => {
        expect(
          call<string>('(s, state) => s.healPlan(state)', {
            ...SERVING,
            startedAt,
            configChangedAt: changed,
          }),
        ).toBe('none');
      },
    );
  });

  describe('fileTimeToMs', () => {
    it.each([
      [116444736000000000, 0],
      [133000000000000000, 1655526400000],
      [0, null],
    ])('reads FILETIME %d as %p', (created, expected) => {
      expect(call<number | null>('(s, t) => s.fileTimeToMs(t)', created)).toBe(
        expected,
      );
    });
  });

  describe('configChangedAt', () => {
    const changedAt = (mtimes: Record<string, number>) =>
      call<number | null>(
        `(s, mtimes) => s.configChangedAt('repo', path => {
          const time = mtimes[path.split(/[\\\\/]/).pop()];
          return time === undefined ? undefined : { mtimeMs: time };
        })`,
        mtimes,
      );

    it('is the newer of the Metro and Babel configs', () => {
      expect(
        changedAt({ 'metro.config.js': 1000, 'babel.config.js': 3000 }),
      ).toBe(3000);
    });

    it('skips a missing config file', () => {
      expect(changedAt({ 'metro.config.js': 2000 })).toBe(2000);
    });

    it('is null without either file', () => {
      expect(changedAt({})).toBeNull();
    });
  });

  describe('listenerTree', () => {
    const tree = (pid: number, processes: Proc[]) =>
      call<number[]>('(s, pid, table) => s.listenerTree(pid, table)', pid, {
        processes,
        listener: pid,
      });

    it('stops the listener and its children, deepest first, never its parents', () => {
      expect(tree(1300, METRO_UNDER_TASK)).toEqual([1400, 1500, 1300]);
    });

    it('skips a "child" created before its parent, whose PID was reused', () => {
      expect(
        tree(1300, [...METRO_UNDER_TASK, proc(1600, 1300, 'explorer.exe', 5)]),
      ).toEqual([1400, 1500, 1300]);
    });

    it('returns nothing for a PID not in the table', () => {
      expect(tree(42, METRO_UNDER_TASK)).toEqual([]);
    });
  });

  describe('as a command', () => {
    it('refuses to run on a platform other than win32', () => {
      if (process.platform === 'win32') {
        return;
      }
      const { status, stderr } = spawnSync('node', [SCRIPT, 'register'], {
        encoding: 'utf8',
      });

      expect(status).toBe(2);
      expect(stderr).toContain('skipped');
    });

    it('rejects an unknown command without touching Task Scheduler', () => {
      const { status, stderr } = spawnSync('node', [SCRIPT, 'stop'], {
        encoding: 'utf8',
      });

      expect(status).toBe(2);
      expect(stderr).toMatch(/usage|skipped/);
    });
  });

  describe('wiring', () => {
    it('lets Claude Code run ensure and heal-metro in both shells, but not register', () => {
      const settings: { permissions: { allow: string[] } } = JSON.parse(
        readFileSync(join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'),
      );
      const allow = settings.permissions.allow;

      for (const command of ['ensure', 'heal-metro']) {
        expect(allow).toEqual(
          expect.arrayContaining([
            `Bash(node scripts/dev-services.mjs ${command})`,
            `PowerShell(node scripts/dev-services.mjs ${command})`,
          ]),
        );
      }
      expect(allow.join('\n')).not.toContain('dev-services.mjs register');
    });

    it('is what the /fix-task skill runs', () => {
      const skill = readFileSync(
        join(REPO_ROOT, '.claude', 'skills', 'fix-task', 'SKILL.md'),
        'utf8',
      );

      expect(skill).toContain('`node scripts/dev-services.mjs ensure`');
      expect(skill).toContain('`node scripts/dev-services.mjs heal-metro`');
      expect(skill).toContain('not serving or runs an older config');
    });

    it("reports heal-metro's unreadable process table as a failed line", () => {
      expect(readFileSync(SCRIPT, 'utf8')).toContain(
        'metro (8081): failed: could not read the process table: ${error.message}',
      );
    });
  });
});
