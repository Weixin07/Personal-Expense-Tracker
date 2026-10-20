import { execFileSync, spawn, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

const REPO_ROOT = join(__dirname, '..', '..');
const LAUNCHER = join(REPO_ROOT, 'scripts', 'fix-task-launcher.mjs');
const COMMAND = 'node scripts/fix-task-launcher.mjs';
const GATE_COMMAND = `${COMMAND} --allow-missing`;
const SKILL_DIR = join(REPO_ROOT, '.claude', 'skills', 'fix-task');

const gateRows = (markdown: string, heading: string, end: RegExp) => {
  const section = markdown.slice(markdown.indexOf(heading) + heading.length);
  const stop = section.search(end);
  return [
    ...section
      .slice(0, stop === -1 ? undefined : stop)
      .matchAll(/^\| ([A-Z]\d*) +\|/gm),
  ].map(match => match[1]);
};

const checklistGates = (template: string) =>
  (template.match(/^- \[ \] \*\*Gate:\*\* (.+?) each show/m)?.[1] ?? '')
    .split(/, | and /)
    .flatMap(item => {
      const range = item.match(/^([A-Z])(\d+)–\1?(\d+)$/);
      if (!range) {
        return [item];
      }
      const [, letter, from, to] = range;
      return Array.from(
        { length: Number(to) - Number(from) + 1 },
        (_, i) => `${letter}${Number(from) + i}`,
      );
    });

type Proc = {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string;
  created: number;
};

type Table = { processes: Proc[]; listener: number | null };

type Link = { pid: number; name: string };

const proc = (
  pid: number,
  ppid: number,
  name: string,
  created: number,
  commandLine = '',
): Proc => ({ pid, ppid, name, commandLine, created });

const EMULATOR_UNDER_CLAUDE: Proc[] = [
  proc(13528, 1000, 'explorer.exe', 10),
  proc(35264, 13528, 'Code.exe', 20),
  proc(26332, 35264, 'Code.exe', 30),
  proc(30548, 26332, 'pwsh.exe', 40),
  proc(3244, 30548, 'claude.exe', 50),
  proc(30228, 3244, 'bash.exe', 60),
  proc(22440, 30228, 'bash.exe', 61),
  proc(28400, 22440, 'bash.exe', 62),
  proc(4240, 28400, 'emulator.exe', 63),
  proc(10304, 4240, 'qemu-system-x86_64.exe', 64),
];

const METRO_FROM_TERMINAL: Proc[] = [
  proc(37112, 99999, 'sh.exe', 70),
  proc(27584, 37112, 'node.exe', 71),
  proc(12416, 27584, 'cmd.exe', 72),
  proc(35484, 12416, 'node.exe', 73, 'node react-native start'),
];

const EMULATOR_FROM_TERMINAL: Proc[] = [
  proc(13528, 1000, 'explorer.exe', 10),
  proc(35264, 13528, 'Code.exe', 20),
  proc(26332, 35264, 'Code.exe', 30),
  proc(31000, 26332, 'pwsh.exe', 80),
  proc(4241, 31000, 'emulator.exe', 81),
  proc(10305, 4241, 'qemu-system-x86_64.exe', 82),
];

const EMULATOR_UNDER_TASK: Proc[] = [
  proc(900, 4, 'svchost.exe', 1),
  proc(4242, 900, 'emulator.exe', 90),
  proc(10306, 4242, 'qemu-system-x86_64.exe', 91),
];

const ancestry = (pid: number, processes: Proc[]): Link[] | null =>
  JSON.parse(
    execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import { claudeAncestry } from '${pathToFileURL(LAUNCHER).href}';
         const [pid, table] = JSON.parse(process.argv[1]);
         console.log(JSON.stringify(claudeAncestry(pid, table)));`,
        JSON.stringify([pid, { processes, listener: null }]),
      ],
      { encoding: 'utf8' },
    ),
  );

const names = (chain: Link[] | null) => chain?.map(link => link.name) ?? null;

const MARKER = '→§';

/** Whether `readTable()` finds `MARKER` in some command line; `fixture` is passed as `FIX_TASK_PROCESS_TABLE`, and the live table is read without it. */
const tableHasMarker = (fixture?: string): boolean =>
  JSON.parse(
    execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import { readTable } from '${pathToFileURL(LAUNCHER).href}';
         console.log(JSON.stringify(readTable().processes.some(
           p => (p.commandLine ?? '').includes(process.env.MARKER))));`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          MARKER,
          FIX_TASK_PROCESS_TABLE: fixture ?? '',
        },
      },
    ),
  );

describe('fix-task launcher check', () => {
  describe('claudeAncestry', () => {
    it('follows an emulator started from a Claude Code shell up to claude.exe', () => {
      expect(names(ancestry(10304, EMULATOR_UNDER_CLAUDE))).toEqual([
        'qemu-system-x86_64.exe',
        'emulator.exe',
        'bash.exe',
        'bash.exe',
        'bash.exe',
        'claude.exe',
      ]);
    });

    it('returns null for a Metro whose chain ends at an exited parent', () => {
      expect(ancestry(35484, METRO_FROM_TERMINAL)).toBeNull();
    });

    it('returns null for an emulator Task Scheduler started', () => {
      expect(ancestry(10306, EMULATOR_UNDER_TASK)).toBeNull();
    });

    it('returns null for an emulator started from a VS Code terminal', () => {
      expect(ancestry(10305, EMULATOR_FROM_TERMINAL)).toBeNull();
    });

    it.each([
      'C:\\nvm\\node_modules\\@anthropic-ai\\claude-code\\cli.js',
      '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    ])('treats node running %s as Claude Code', cli => {
      const processes = [
        proc(1, 0, 'node.exe', 10, `node ${cli}`),
        proc(2, 1, 'qemu-system-x86_64.exe', 20),
      ];

      expect(names(ancestry(2, processes))).toEqual([
        'qemu-system-x86_64.exe',
        'node.exe',
      ]);
    });

    it('does not treat a script under a .claude folder as Claude Code', () => {
      const processes = [
        proc(1, 0, 'node.exe', 10, 'node C:\\Users\\x\\.claude\\hooks\\a.js'),
        proc(2, 1, 'qemu-system-x86_64.exe', 20),
      ];

      expect(ancestry(2, processes)).toBeNull();
    });

    it('stops at a parent created after its child, whose PID was reused', () => {
      const processes = [
        proc(2, 0, 'claude.exe', 200),
        proc(1, 2, 'qemu-system-x86_64.exe', 100),
      ];

      expect(ancestry(1, processes)).toBeNull();
    });

    it.each([
      [
        'a process that is its own parent',
        [proc(0, 0, 'System Idle Process', 0), proc(5, 0, 'qemu.exe', 10)],
        5,
      ],
      [
        'a two-process cycle',
        [proc(1, 2, 'cmd.exe', 10), proc(2, 1, 'cmd.exe', 10)],
        1,
      ],
    ] as const)('terminates on %s', (_label, processes, pid) => {
      expect(ancestry(pid, [...processes])).toBeNull();
    });
  });

  describe('readTable', () => {
    it('parses a table file that starts with a UTF-8 BOM', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fix-task-launcher-'));
      try {
        const fixture = join(dir, 'table.json');
        writeFileSync(
          fixture,
          `\uFEFF${JSON.stringify({
            processes: [proc(1, 0, 'node.exe', 1, `node -e x ${MARKER}`)],
            listener: null,
          })}`,
        );

        expect(tableHasMarker(fixture)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    (process.platform === 'win32' ? it : it.skip)(
      `reads a command line with ${MARKER} from the live process table`,
      () => {
        const child = spawn('node', [
          '-e',
          'setTimeout(() => {}, 10000)',
          MARKER,
        ]);
        try {
          expect(tableHasMarker()).toBe(true);
        } finally {
          child.kill();
        }
      },
      30000,
    );

    it('asks PowerShell for UTF-8 output', () => {
      expect(readFileSync(LAUNCHER, 'utf8')).toContain(
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      );
    });
  });

  describe('as a command', () => {
    let dir: string;

    const run = (table: Table | string, args: string[] = []) => {
      const fixture = join(dir, 'table.json');
      writeFileSync(
        fixture,
        typeof table === 'string' ? table : JSON.stringify(table),
      );
      return spawnSync('node', [LAUNCHER, ...args], {
        env: { ...process.env, FIX_TASK_PROCESS_TABLE: fixture },
        encoding: 'utf8',
      });
    };

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'fix-task-launcher-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('passes when both were started from a terminal', () => {
      const { status, stdout } = run({
        processes: [...EMULATOR_FROM_TERMINAL, ...METRO_FROM_TERMINAL],
        listener: 35484,
      });

      expect(status).toBe(0);
      expect(stdout).toContain('emulator: not a Claude Code shell');
      expect(stdout).toContain('metro (8081): not a Claude Code shell');
    });

    it('passes an emulator Task Scheduler started', () => {
      const { status, stdout } = run({
        processes: [...EMULATOR_UNDER_TASK, ...METRO_FROM_TERMINAL],
        listener: 35484,
      });

      expect(status).toBe(0);
      expect(stdout).toContain('emulator: not a Claude Code shell');
    });

    it('fails with the chain and the remedy when Claude Code started the emulator', () => {
      const { status, stdout } = run({
        processes: [...EMULATOR_UNDER_CLAUDE, ...METRO_FROM_TERMINAL],
        listener: 35484,
      });

      expect(status).toBe(1);
      expect(stdout).toContain(
        'emulator: started by Claude Code (qemu-system-x86_64.exe 10304 ← emulator.exe 4240 ← bash.exe 28400 ← bash.exe 22440 ← bash.exe 30228 ← claude.exe 3244)',
      );
      expect(stdout).toContain('Restart it from your own terminal');
      expect(stdout).toContain('node scripts/dev-services.mjs ensure');
    });

    it('still fails a Claude-started emulator with --allow-missing', () => {
      const { status } = run(
        { processes: EMULATOR_UNDER_CLAUDE, listener: null },
        ['--allow-missing'],
      );

      expect(status).toBe(1);
    });

    it.each([
      ['no emulator', { processes: METRO_FROM_TERMINAL, listener: 35484 }],
      [
        'no 8081 listener',
        { processes: EMULATOR_FROM_TERMINAL, listener: null },
      ],
    ] as const)('cannot check with %s', (_label, table) => {
      const { status, stdout } = run({
        ...table,
        processes: [...table.processes],
      });

      expect(status).toBe(2);
      expect(stdout).toContain('not running');
    });

    it.each([
      ['no emulator', { processes: METRO_FROM_TERMINAL, listener: 35484 }],
      [
        'no 8081 listener',
        { processes: EMULATOR_FROM_TERMINAL, listener: null },
      ],
      ['neither', { processes: [], listener: null }],
    ] as const)('passes with %s under --allow-missing', (_label, table) => {
      const { status, stdout } = run(
        { ...table, processes: [...table.processes] },
        ['--allow-missing'],
      );

      expect(status).toBe(0);
      expect(stdout).toContain('not running');
    });

    it("reads PowerShell's empty listener object as no 8081 listener", () => {
      const { status, stdout } = run(
        JSON.stringify({ processes: EMULATOR_FROM_TERMINAL, listener: {} }),
      );

      expect(status).toBe(2);
      expect(stdout).toContain('metro (8081): not running');
    });

    it('cannot check with an unreadable process table', () => {
      const { status, stderr } = run('not json');

      expect(status).toBe(2);
      expect(stderr).toContain('could not read the process table');
    });
  });

  describe('wiring', () => {
    it('is a gate row in the /fix-task skill', () => {
      const skill = readFileSync(
        join(REPO_ROOT, '.claude', 'skills', 'fix-task', 'SKILL.md'),
        'utf8',
      );

      expect(skill).toMatch(
        new RegExp(`^\\| L +\\| \`${GATE_COMMAND}\` +\\|`, 'm'),
      );
      expect(skill).toContain(`\`${COMMAND}\` (no flag)`);
    });

    it("keeps the decision-log template's gates in step with the skill", () => {
      const skillGates = gateRows(
        readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8'),
        '## 1. Gate',
        /^The S pattern/m,
      );
      const template = readFileSync(
        join(SKILL_DIR, 'decision-log.template.md'),
        'utf8',
      );

      expect(skillGates).toContain('L');
      expect(gateRows(template, '## 2. Gate', /^## /m)).toEqual(skillGates);
      expect(checklistGates(template)).toEqual(skillGates);
    });

    it('reruns a launcher that could not check once, at gate L and the Environment step', () => {
      const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
      const template = readFileSync(
        join(SKILL_DIR, 'decision-log.template.md'),
        'utf8',
      );

      expect(skill).toContain('a second exit 2 denies');
      expect(skill).toContain('a second exit 2 halts (rule 6)');
      expect(skill).toContain('or exits 2 twice');
      expect(template).toContain('a launcher exit 2');
    });

    it('has EVALUATE cite a symptom an Amended paragraph assigns away', () => {
      expect(
        readFileSync(join(SKILL_DIR, 'stages', 'evaluate.md'), 'utf8'),
      ).toContain(
        'a symptom an **Amended** paragraph assigns to another entry',
      );
    });

    it.each([['SKILL.md'], ['decision-log.template.md']])(
      '%s says which entries a run filed and which it cited',
      file => {
        const text = readFileSync(join(SKILL_DIR, file), 'utf8');

        expect(text).toContain('[; filed <');
        expect(text).toContain('[; cited <');
        expect(text).not.toContain('filed or cited <ids>');
      },
    );

    it('is allowed in both shells', () => {
      const settings: { permissions: { allow: string[] } } = JSON.parse(
        readFileSync(join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'),
      );

      expect(settings.permissions.allow).toEqual(
        expect.arrayContaining([
          `Bash(${COMMAND})`,
          `PowerShell(${COMMAND})`,
          `Bash(${GATE_COMMAND})`,
          `PowerShell(${GATE_COMMAND})`,
        ]),
      );
    });
  });
});
