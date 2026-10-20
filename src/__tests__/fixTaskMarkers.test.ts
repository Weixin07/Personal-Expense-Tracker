import { spawnSync } from 'child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { posixShell } from './test-utils/posixShell';

const SKILL_DIR = join(__dirname, '..', '..', '.claude', 'skills', 'fix-task');

const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');

const markerGreps = (token: string): string[] =>
  [...skill.matchAll(/grep -E '([^']*)'/g)]
    .map(([, pattern]) => pattern)
    .filter(pattern => pattern.includes(`${token}: `));

const matches = (pattern: string, report: string): boolean => {
  const { status, error } = spawnSync(
    posixShell(),
    ['-c', 'grep -qE "$1"', 'sh', pattern],
    { input: report, encoding: 'utf8' },
  );
  if (error || (status !== 0 && status !== 1)) {
    throw error ?? new Error(`grep exited ${status} for ${pattern}`);
  }
  return status === 0;
};

const report = (line: string | null): string =>
  ['1. **Something failed.**', '   - Evidence: x', line, '', 'STATUS: X']
    .filter(text => text !== null)
    .join('\n');

describe("/fix-task's marker-line checks", () => {
  it('finds four marker greps in SKILL.md', () => {
    expect([...markerGreps('Repeat'), ...markerGreps('Recurs')]).toHaveLength(
      4,
    );
  });

  describe.each([
    {
      token: 'Repeat',
      stage: 'verify.md',
      cases: [
        ['Repeat: none', true, false],
        ['   - Repeat: none', true, false],
        ['* Repeat: verify-0.1.md #2', true, true],
        ['- Repeat: verify-0.0.md #1', true, true],
        ['Repeat: verify-0.0.md #1', true, true],
        ['Repeats: none', false, false],
        ['The Repeat: none rule', false, false],
        [null, false, false],
      ] as [string | null, boolean, boolean][],
    },
    {
      token: 'Recurs',
      stage: 'diagnose.md',
      cases: [
        ['Recurs: none', true, false],
        ['  - Recurs: none', true, false],
        ['Recurs: diagnosis-1.md gap 2', true, true],
        ['* Recurs: diagnosis-1.md gap 2', true, true],
        ['Recursion: none', false, false],
        ['It Recurs: none', false, false],
        [null, false, false],
      ] as [string | null, boolean, boolean][],
    },
  ])('$token', ({ token, stage, cases }) => {
    const [hasLine, repeats] = markerGreps(token);

    it('has a "has a line" grep and a "points back" grep in SKILL.md', () => {
      expect(markerGreps(token)).toHaveLength(2);
    });

    it.each(cases)(
      '%p: has a line %p, points back %p',
      (line, expectLine, expectBack) => {
        expect(matches(hasLine, report(line))).toBe(expectLine);
        expect(matches(repeats, report(line))).toBe(expectBack);
      },
    );

    it(`is written as a plain line in ${stage}`, () => {
      expect(readFileSync(join(SKILL_DIR, 'stages', stage), 'utf8')).toContain(
        `written as a plain line, not a list item: \`${token}: `,
      );
    });
  });
});

describe("/fix-task's section extraction", () => {
  const BACKLOG = [
    '# Backlog',
    '',
    '### FIX-1 — First',
    '',
    'One.',
    '',
    '### FIX-2 — Second',
    '',
    'Two.',
    '',
    '### FIX-20 — Twentieth',
    '',
    'Twenty.',
    '',
    '---',
    '',
  ].join('\n');

  const extract = (id: string): string => {
    const command = skill
      .split('\n')
      .find(line => line.startsWith('awk -v id='));
    if (!command) {
      throw new Error('no awk command in SKILL.md');
    }
    const dir = mkdtempSync(join(tmpdir(), 'fix-task-section-'));
    try {
      mkdirSync(join(dir, 'doc-temp'));
      writeFileSync(join(dir, 'doc-temp', 'pet-task-backlog.md'), BACKLOG);
      const { status, stdout, stderr } = spawnSync(
        posixShell(),
        ['-c', command.replaceAll('$ARGUMENTS', id)],
        { cwd: dir, encoding: 'utf8' },
      );
      if (status !== 0) {
        throw new Error(`awk exited ${status}: ${stderr}`);
      }
      return stdout;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("extracts a task's section with SKILL.md's own awk command", () => {
    expect(extract('FIX-2')).toBe('### FIX-2 — Second\n\nTwo.\n\n');
  });

  it('has no positional placeholder Claude Code would rewrite', () => {
    expect(skill).not.toMatch(/\$\d/);
  });
});
