import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

const REPO_ROOT = join(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'fix-task-sources.mjs');
const COMMAND = 'node scripts/fix-task-sources.mjs';

type Row = {
  number: number;
  question: string;
  choice: string;
  source: string;
};

const call = <T>(name: string, arg: unknown): T =>
  JSON.parse(
    execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import { ${name} } from '${pathToFileURL(SCRIPT).href}';
         console.log(JSON.stringify(${name}(JSON.parse(process.argv[1]))));`,
        JSON.stringify(arg),
      ],
      { encoding: 'utf8' },
    ),
  );

const decisionRows = (report: string) =>
  call<Row[] | null>('decisionRows', report);
const citesOutsideRun = (source: string) =>
  call<boolean>('citesOutsideRun', source);
const leavesWithoutHeadTest = (row: Pick<Row, 'choice' | 'source'>) =>
  call<string | null>('leavesWithoutHeadTest', row);
const hasHeadEvidence = (text: string) =>
  call<boolean>('hasHeadEvidence', text);
const headClaimsWithoutEvidence = (report: string) =>
  call<{ line: number; text: string }[]>('headClaimsWithoutEvidence', report);

/** `unresolvedCommits` with a fake `isCommit` that knows only `commits`, or with the real repository when `commits` is omitted. */
const unresolvedCommits = (source: string, commits?: string[]): string[] =>
  JSON.parse(
    execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import { unresolvedCommits } from '${pathToFileURL(SCRIPT).href}';
         const [source, commits] = JSON.parse(process.argv[1]);
         console.log(JSON.stringify(commits
           ? unresolvedCommits(source, hash => commits.includes(hash))
           : unresolvedCommits(source)));`,
        JSON.stringify([source, commits ?? null]),
      ],
      { encoding: 'utf8' },
    ),
  );

const HEADER = [
  '| Stage | Question | Options | Recommended | Taken | Source | Reverse by |',
  '| --- | --- | --- | --- | --- | --- | --- |',
];

const RUN_4_PLAN_ROWS = [
  '| PLAN | Code shape of the abort | (a) inline loop modelled on `abortAllPendingTransactions`, queue detached first, no `inProgress` write; (b) a new prototype helper | (a) | (a) | `sqlite.core.js:191–203` (loop style); backlog **Decided 2026-10-14**; analysis D2 | Extract a helper in the patch |',
  '| PLAN | Comment on the hunk | (a) one ALLOW 3 line on the `success` ordering and on `inProgress`; (b) none | (a) | (a) | analysis §3.1; CLAUDE.md ALLOW 3, LIMITS 3 | Delete the line from the patch |',
  '| PLAN | Fake answer type for delete | (a) rename `OpenAnswer` to `NativeAnswer` and reuse it; (b) reuse `OpenAnswer` under its open-only name; (c) a second type | (a) | (a) | CLAUDE.md "Prefer encoding intent in names"; `answerOpen` shape, test lines 123–127 | Revert the rename |',
  '| PLAN | How the fake answers deletes | (a) on demand, like `answerOpen`; (b) always on the next tick, like `close` | (a) | (a) | analysis §3.3 ("answered on demand… like `answerOpen`") | Make `delete` answer with `setImmediate` |',
  '| PLAN | Done-when case also covers a statement issued during the pending delete | (a) yes; (b) only one queued before the delete | (a) | (a) | backlog: "a statement issued during the delete is sent normally"; Done when | Drop the `during` statement |',
  "| PLAN | Assert which file the in-flight batch hit | (a) no, assert only ordering and that it settles; (b) yes | (a) | (a) | backlog **Amended 2026-10-15** (that edge is FIX-36's) | Add the assertion under FIX-36 |",
  '| PLAN | DEPLOY wording | (a) add "or deleting it with `deleteDatabase`" to the existing close clause; (b) a new sentence | (a) | (a) | **Docs:** DEPLOY.md:842–851; analysis §3.4 (line 846–847) | Rewrite the clause |',
  '| PLAN | Mutation checks | (a) M1–M3 with pristine restore, store rebuild and `cmp`; (b) none | (a) | (a) | PLAN prompt patches rule; `pnpm-patch-workflow.md` O7 | Drop P6 |',
];

const footer = (rows: string[]) =>
  [
    'STATUS: OK',
    'DECISIONS:',
    ...HEADER,
    ...rows,
    'HALTS:',
    '- none',
    'FINDINGS:',
    '- none',
    'FILES:',
    '- none',
  ].join('\n');

const RUN_5_DEFERRAL = {
  choice:
    "(a) Decided's plain loop, hazard left to FIX-24; (b) per-statement try/catch with later-tick rethrow ; (a) ; (a)",
  source:
    'FIX-23 **Decided** prescribes the loop; the FIX-24 section (`doc-temp/pet-task-backlog.md:248`) owns the throwing-callback class and notes that promise mode, used by `src/database/index.ts`, cannot throw',
};

const RUN_5_DEFERRAL_ROW =
  "| PLAN | Throwing abort callback in callback mode (statements after it untold, `success(r)` skipped) | (a) Decided's plain loop, hazard left to FIX-24; (b) per-statement try/catch with later-tick rethrow | (a) | (a) | FIX-23 **Decided** prescribes the loop; the FIX-24 section (`doc-temp/pet-task-backlog.md:248`) owns the throwing-callback class and notes that promise mode, used by `src/database/index.ts`, cannot throw | Adopt FIX-24's try/catch shape here (see FINDINGS) |";

const RUN_4_PLAN = `# PLAN — FIX-23\n\nSteps.\n\n${footer(RUN_4_PLAN_ROWS)}\n`;

const PASSING_PLAN = footer(RUN_4_PLAN_ROWS.filter((_row, i) => i !== 3));

const RUN_10_GAP =
  "- The stale map: the bundle request returned HTTP 500 `UnableToResolve` after the reinstall. This is FIX-39's fault, as the FIX-37 **Amended** text says, and Decisions 15 and 19 record it out of scope. At HEAD: yes. The fallback watcher closes only a deleted folder's own watcher, and this diff does not touch the watcher; it only adds a blockList entry for `_tmp_` paths, which the deleted, non-temp package folder does not match (probe output: `false` for the installed folder).";

const evaluation = (gap: string) =>
  `# EVALUATE: FIX-37 (cycle 0)\n\n## Gaps (filed or cited)\n\n${gap}\n\n${footer([])}\n`;

const RUN_10_DECISION_24_SOURCE =
  '`DEPLOY.md:386-387` already describes running with and without Watchman and was not edited, so the commit changes no doc. Peer commits name only docs they changed (e4761f1, 0f-style "See DEPLOY.md" lines appear only when DEPLOY changed)';

describe('fix-task source check', () => {
  describe('decisionRows', () => {
    it("reads run 4's PLAN footer, one row per decision", () => {
      const rows = decisionRows(RUN_4_PLAN);

      expect(rows).toHaveLength(8);
      expect(rows?.[3]).toEqual({
        number: 4,
        question: 'How the fake answers deletes',
        choice:
          '(a) on demand, like `answerOpen`; (b) always on the next tick, like `close` ; (a) ; (a)',
        source: 'analysis §3.3 ("answered on demand… like `answerOpen`")',
      });
    });

    it('keeps an escaped pipe and a pipe inside backticks within their cell', () => {
      const rows = decisionRows(
        footer([
          '| ANALYSE | Which C3 terms | `phone\\|CI` or `a | b` | (a) | (a) | `SKILL.md:48` lists phone\\|CI | none |',
        ]),
      );

      expect(rows).toEqual([
        {
          number: 1,
          question: 'Which C3 terms',
          choice: '`phone|CI` or `a | b` ; (a) ; (a)',
          source: '`SKILL.md:48` lists phone|CI',
        },
      ]);
    });

    it('returns no rows for a footer that says none', () => {
      expect(
        decisionRows('STATUS: OK\nDECISIONS:\nnone\nHALTS:\n- none'),
      ).toEqual([]);
    });

    it('returns null for a report with no footer', () => {
      expect(decisionRows('# PLAN\n\nNo footer here.')).toBeNull();
    });

    it("reads only the newest revision's footer in a stacked plan", () => {
      const rows = decisionRows(`${PASSING_PLAN}\n\n${RUN_4_PLAN}`);

      expect(rows).toHaveLength(7);
      expect(rows?.map(row => row.question)).not.toContain(
        'How the fake answers deletes',
      );
    });
  });

  describe('citesOutsideRun', () => {
    it.each([
      ['analysis §3.3 ("answered on demand… like `answerOpen`")'],
      ['Inputs ("you may reuse or replace it, but check what it does first")'],
      ['plan.md P6 M3 (the mutant must execute to test ordering)'],
      ['analysis.md D4; plan.c1.r0.md'],
    ])('flags a source naming only the run: %s', source => {
      expect(citesOutsideRun(source)).toBe(false);
    });

    it.each([
      [
        '`sqlite.core.js:191–203` (loop style); backlog **Decided 2026-10-14**; analysis D2',
      ],
      ['**Docs:** DEPLOY.md:842–851; analysis §3.4 (line 846–847)'],
      ['PLAN prompt patches rule; `pnpm-patch-workflow.md` O7'],
      ['06762d8 subject'],
      ['analysis §3.1; CLAUDE.md ALLOW 3, LIMITS 3'],
    ])('passes a source that cites something outside the run: %s', source => {
      expect(citesOutsideRun(source)).toBe(true);
    });
  });

  describe('leavesWithoutHeadTest', () => {
    it("names the entry run 5's PLAN left its own problem to", () => {
      expect(leavesWithoutHeadTest(RUN_5_DEFERRAL)).toBe('FIX-24');
    });

    it('passes the same deferral once its Source shows the problem at HEAD', () => {
      expect(
        leavesWithoutHeadTest({
          ...RUN_5_DEFERRAL,
          source: `${RUN_5_DEFERRAL.source}; At HEAD: yes (sqlite.core.js:191 at HEAD aborts the same way)`,
        }),
      ).toBeNull();
    });

    it('flags a deferral whose Source says the problem is not at HEAD', () => {
      expect(
        leavesWithoutHeadTest({
          ...RUN_5_DEFERRAL,
          source: `${RUN_5_DEFERRAL.source}; At HEAD: no (no abort callback runs at a delete)`,
        }),
      ).toBe('FIX-24');
    });

    it('passes a row that names an entry only in its Source', () => {
      const rows = decisionRows(RUN_4_PLAN) ?? [];

      expect(leavesWithoutHeadTest(rows[5])).toBeNull();
    });

    it('passes a row that names no entry', () => {
      const rows = decisionRows(RUN_4_PLAN) ?? [];

      expect(leavesWithoutHeadTest(rows[0])).toBeNull();
    });

    it('flags a deferral whose "At HEAD: yes" shows no file and line', () => {
      expect(
        leavesWithoutHeadTest({
          choice: '(a) leave the stale map to FIX-39 ; (a) ; (a)',
          source:
            'backlog FIX-37 **Amended**; At HEAD: yes (the diff does not touch the watcher)',
        }),
      ).toBe('FIX-39');
    });
  });

  describe('hasHeadEvidence', () => {
    it.each([
      ['metro-file-map `FallbackWatcher.js:320` at HEAD'],
      ['`doc-temp/pet-task-backlog.md:348`'],
      ['scratchpad `repro.mjs` printed ENOENT'],
    ])('accepts a HEAD file and line or a reproduction: %s', text => {
      expect(hasHeadEvidence(text)).toBe(true);
    });

    it.each([
      ['this diff does not touch the watcher'],
      ['probe output: `false`'],
    ])('rejects an argument with no file and line: %s', text => {
      expect(hasHeadEvidence(text)).toBe(false);
    });
  });

  describe('headClaimsWithoutEvidence', () => {
    it("flags run 10's gap, which argued from the diff", () => {
      expect(headClaimsWithoutEvidence(evaluation(RUN_10_GAP))).toEqual([
        { line: 5, text: RUN_10_GAP },
      ]);
    });

    it('passes the same gap once it cites the HEAD code', () => {
      expect(
        headClaimsWithoutEvidence(
          evaluation(
            `${RUN_10_GAP} (metro-file-map FallbackWatcher.js:320 at HEAD)`,
          ),
        ),
      ).toEqual([]);
    });

    it('ignores a claim below the footer', () => {
      expect(
        headClaimsWithoutEvidence(`# EVALUATE\n\n${footer([])}\n${RUN_10_GAP}`),
      ).toEqual([]);
    });

    it('passes a report with no claim', () => {
      expect(headClaimsWithoutEvidence(RUN_4_PLAN)).toEqual([]);
    });
  });

  describe('unresolvedCommits', () => {
    const KNOWN = ['e4761f1', '38e0ea5'];

    it("passes run 10's Decision 24, whose two-character garble no rule can tell from prose", () => {
      expect(unresolvedCommits(RUN_10_DECISION_24_SOURCE, KNOWN)).toEqual([]);
    });

    it.each([
      ['e4761f1, 0fab123', ['0fab123']],
      ['bundle of 8767971 bytes', []],
      ['`_patch_hash=abc1234def`', []],
      ['(38e0ea5)', []],
    ])('in %s finds %j not a commit', (source, expected) => {
      expect(unresolvedCommits(source, KNOWN)).toEqual(expected);
    });

    it('resolves against the repository by default', () => {
      const head = execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();

      expect(unresolvedCommits(`${head}, 0fab123`)).toEqual(['0fab123']);
    });
  });

  describe('as a command', () => {
    let dir: string;

    const run = (report: string) => {
      const file = join(dir, 'plan.md');
      writeFileSync(file, report);
      return spawnSync('node', [SCRIPT, file], { encoding: 'utf8' });
    };

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'fix-task-sources-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('passes when every decision cites a source outside the run', () => {
      const { status, stdout } = run(PASSING_PLAN);

      expect(status).toBe(0);
      expect(stdout).toContain('7 decisions cite a source outside the run');
    });

    it("names the row that cites only the run's reports", () => {
      const { status, stdout } = run(RUN_4_PLAN);

      expect(status).toBe(1);
      expect(stdout).toContain('row 4: How the fake answers deletes');
      expect(stdout).toContain("1 of 8 decisions cite only this run's reports");
      expect(stdout).not.toContain('leaves a problem');
    });

    it('names a row that leaves a problem to another entry without the HEAD test', () => {
      const { status, stdout } = run(footer([RUN_5_DEFERRAL_ROW]));

      expect(status).toBe(1);
      expect(stdout).toContain(
        'row 1: Throwing abort callback in callback mode (statements after it untold, `success(r)` skipped) | leaves a problem to FIX-24 without "At HEAD: yes"',
      );
      expect(stdout).toContain(
        '1 of 1 decisions leave a problem to another entry without "At HEAD: yes"',
      );
    });

    it('names an At HEAD line above the footer that shows no evidence', () => {
      const { status, stdout } = run(evaluation(RUN_10_GAP));

      expect(status).toBe(1);
      expect(stdout).toContain(
        'line 5: At HEAD claim without a HEAD file:line or scratchpad reproduction | - The stale map:',
      );
      expect(stdout).toContain(
        '1 At HEAD claims above the footer show no evidence',
      );
    });

    it('names a row whose Source cites a hash that is not a commit', () => {
      const { status, stdout } = run(
        footer([
          '| COMMIT MESSAGE | Closing line | Tooling only / none | Tooling only | Tooling only | house form in commits 0fab123 and `README.md:1` | Change the line |',
        ]),
      );

      expect(status).toBe(1);
      expect(stdout).toContain(
        'row 1: Closing line | 0fab123 not a commit in this repository',
      );
      expect(stdout).toContain(
        '1 of 1 decisions name a commit that does not resolve',
      );
    });

    it('cannot check a report with no footer', () => {
      const { status, stderr } = run('# PLAN\n\nNo footer here.');

      expect(status).toBe(2);
      expect(stderr).toContain('has no DECISIONS footer');
    });
  });

  describe('wiring', () => {
    const skill = () =>
      readFileSync(
        join(REPO_ROOT, '.claude', 'skills', 'fix-task', 'SKILL.md'),
        'utf8',
      );

    it('is run by the /fix-task skill after every stage', () => {
      expect(skill()).toContain(`After every stage, run \`${COMMAND}`);
    });

    it.each([
      ['`implement-<cycle>.<loop>.md`'],
      ['`sweep.md`'],
      ['`commit-message.md`, the whole reply'],
    ])("has a saved reply to check: the skill's table names %s", name => {
      expect(skill()).toContain(name);
    });

    it('is allowed in both shells', () => {
      const settings: { permissions: { allow: string[] } } = JSON.parse(
        readFileSync(join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'),
      );

      expect(settings.permissions.allow).toEqual(
        expect.arrayContaining([
          `Bash(${COMMAND} *)`,
          `PowerShell(${COMMAND} *)`,
        ]),
      );
    });
  });
});
