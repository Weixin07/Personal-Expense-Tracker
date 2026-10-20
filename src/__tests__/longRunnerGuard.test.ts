import { execFileSync, spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';

import { posixShell } from './test-utils/posixShell';

const REPO_ROOT = join(__dirname, '..', '..');
const HOOK = join(REPO_ROOT, 'scripts', 'long-runner-guard.mjs');

const EMULATOR_STARTS = [
  'emulator -avd Medium_Phone_API_36.1',
  String.raw`& "C:\Sdk\emulator\emulator.exe" -avd X`,
  "Start-Process -FilePath emulator.exe -ArgumentList '-avd','X'",
  'start "" emulator -avd X',
  'nohup emulator -avd X &',
  'adb devices & emulator -avd X',
  'ANDROID_HOME=x emulator -avd X',
  'qemu-system-x86_64.exe -foo',
  "echo 'x' && emulator -avd X",
];

const METRO_STARTS = [
  'pnpm start',
  'pnpm start --reset-cache',
  'pnpm run start',
  'npm start',
  'yarn start',
  'npx react-native start',
  'pnpm exec react-native start --port 8081',
  'pnpm start --port=8081',
  'pnpm android',
  'npx react-native run-android',
  'npm run android',
  'echo "a;b"; pnpm start',
];

const ALLOWED = [
  'pnpm start --port 8082 --reset-cache',
  'pnpm start --port=8082',
  'pnpm android --no-packager',
  'adb -s emulator-5554 shell getprop init.svc.bootanim',
  'adb emu kill',
  'Get-Process emulator',
  'taskkill /IM emulator.exe /F',
  'grep emulator log.txt',
  'echo "pnpm start"',
  'pnpm test:native',
  'pnpm install:android:debug',
  'node scripts/fix-task-launcher.mjs',
  'pnpm validate',
  'grep -rnE "run-android|pnpm start|react-native start" .claude',
  'echo "x; emulator -avd X"',
  "git commit -m 'fix & pnpm start'",
  'rg "a|emulator -avd"',
  'echo "unclosed; emulator -avd X',
];

const TASK_EDITS: [string, string][] = [
  ['schtasks /create /tn X /tr "emulator -avd X"', 'schtasks /create'],
  ['schtasks /Change /tn PET-Metro /tr x', 'schtasks /change'],
  ['schtasks.exe /delete /tn PET-Metro /f', 'schtasks /delete'],
  ['Register-ScheduledTask -TaskName X -Action $a', 'register-scheduledtask'],
  ['Set-ScheduledTask -TaskName PET-Metro', 'set-scheduledtask'],
  ['Unregister-ScheduledTask PET-Metro', 'unregister-scheduledtask'],
  ['node scripts/dev-services.mjs register', 'dev-services.mjs register'],
  [
    String.raw`cmd /c node scripts\dev-services.mjs register -Avd X`,
    'dev-services.mjs register',
  ],
  ['adb devices && schtasks /create /tn y', 'schtasks /create'],
];

const TASK_RUNS = [
  'schtasks /run /tn PET-Emulator',
  'schtasks /run /tn PET-Metro',
  'schtasks /query /tn PET-Metro',
  'Get-ScheduledTask PET-Metro',
  'node scripts/dev-services.mjs ensure',
  'node scripts/dev-services.mjs heal-metro',
  'echo "schtasks /create"',
  'grep -n register scripts/dev-services.mjs',
];

const verdictsOf = (
  commands: string[],
  check = 'blockedLongRunner',
): (string | null)[] =>
  JSON.parse(
    execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import { ${check} } from '${pathToFileURL(HOOK).href}';
         console.log(JSON.stringify(JSON.parse(process.argv[1]).map(${check})));`,
        JSON.stringify(commands),
      ],
      { encoding: 'utf8' },
    ),
  );

type HookSettings = {
  hooks: {
    PreToolUse: { matcher: string; hooks: { command: string }[] }[];
  };
};

const shellHookCommands = (): string[] => {
  const settings: HookSettings = JSON.parse(
    readFileSync(join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'),
  );
  const entry = settings.hooks.PreToolUse.find(({ matcher }) =>
    matcher.split('|').includes('Bash'),
  );
  if (!entry) {
    throw new Error('no PreToolUse hook matches Bash');
  }
  return entry.hooks.map(({ command }) => command);
};

const payload = (command: string) =>
  JSON.stringify({ tool_input: { command } });

const hookRun = (input: string) =>
  spawnSync('node', [HOOK], { input, encoding: 'utf8' });

describe('long-runner guard', () => {
  describe('blockedLongRunner', () => {
    const emulator = verdictsOf(EMULATOR_STARTS);
    const metro = verdictsOf(METRO_STARTS);
    const allowed = verdictsOf(ALLOWED);

    it.each(EMULATOR_STARTS.map((command, i) => [command, i] as const))(
      'blocks %s as the emulator',
      (_command, i) => {
        expect(emulator[i]).toBe('the emulator');
      },
    );

    it.each(METRO_STARTS.map((command, i) => [command, i] as const))(
      'blocks %s as the 8081 Metro',
      (_command, i) => {
        expect(metro[i]).toBe('the 8081 Metro');
      },
    );

    it.each(ALLOWED.map((command, i) => [command, i] as const))(
      'allows %s',
      (_command, i) => {
        expect(allowed[i]).toBeNull();
      },
    );
  });

  describe('blockedTaskEdit', () => {
    const edits = verdictsOf(
      TASK_EDITS.map(([command]) => command),
      'blockedTaskEdit',
    );
    const runs = verdictsOf(TASK_RUNS, 'blockedTaskEdit');
    const starts = verdictsOf(TASK_RUNS);

    it.each(
      TASK_EDITS.map(([command, edit], i) => [command, edit, i] as const),
    )('blocks %s as %s', (_command, edit, i) => {
      expect(edits[i]).toBe(edit);
    });

    it.each(TASK_RUNS.map((command, i) => [command, i] as const))(
      'allows %s',
      (_command, i) => {
        expect(runs[i]).toBeNull();
        expect(starts[i]).toBeNull();
      },
    );
  });

  describe('as a hook', () => {
    it('blocks a start and names the remedy', () => {
      const { status, stderr } = hookRun(payload('pnpm start'));

      expect(status).toBe(2);
      expect(stderr).toContain('Start the 8081 Metro in the owner');
      expect(stderr).toContain('own terminal');
      expect(stderr).toContain('node scripts/dev-services.mjs ensure');
    });

    it('blocks a task definition and names the owner', () => {
      const { status, stderr } = hookRun(
        payload('node scripts/dev-services.mjs register'),
      );

      expect(status).toBe(2);
      expect(stderr).toContain(
        "defining or changing a scheduled task is the owner's",
      );
    });

    it('allows running a task the owner defined', () => {
      const { status, stderr } = hookRun(
        payload('node scripts/dev-services.mjs ensure'),
      );

      expect(status).toBe(0);
      expect(stderr).toBe('');
    });

    it('allows any other command', () => {
      const { status, stderr } = hookRun(payload('adb devices'));

      expect(status).toBe(0);
      expect(stderr).toBe('');
    });

    it.each([
      ['an unreadable payload', 'not json'],
      ['a payload without a command', JSON.stringify({ tool_input: {} })],
    ])('allows %s', (_label, input) => {
      expect(hookRun(input).status).toBe(0);
    });
  });

  describe('wiring', () => {
    it('runs after the fix-task guard on every shell call', () => {
      const commands = shellHookCommands();

      expect(commands[0]).toContain('scripts/fix-task-guard.mjs');
      expect(commands.slice(1)).toEqual(
        expect.arrayContaining([
          expect.stringContaining('scripts/long-runner-guard.mjs'),
        ]),
      );
    });

    it('runs the configured shell hook from a subdirectory', () => {
      const command = shellHookCommands().find(hook =>
        hook.includes('long-runner-guard.mjs'),
      );

      const { status, stderr, error } = spawnSync(
        posixShell(),
        ['-c', command ?? 'false'],
        {
          cwd: join(REPO_ROOT, 'src'),
          env: { ...process.env, CLAUDE_PROJECT_DIR: REPO_ROOT },
          input: payload('emulator -avd Medium_Phone_API_36.1'),
          encoding: 'utf8',
        },
      );

      expect(error).toBeUndefined();
      expect(status).toBe(2);
      expect(stderr).toContain('Start the emulator');
    });
  });
});
