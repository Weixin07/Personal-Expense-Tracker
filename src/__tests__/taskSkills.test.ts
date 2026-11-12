import { execFileSync } from 'child_process';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';

const REPO_ROOT = join(__dirname, '..', '..');
const SKILLS = join(REPO_ROOT, '.claude', 'skills');
const SCRIPT = join(REPO_ROOT, 'scripts', 'task-next.mjs');
const NOTED_LOG = 'doc-temp/tasks/side-issues-noted.md';
const DISCUSS =
  'Lets discuss about the open questions. Use the multi question tool for any clarifications, and when it offers options always base each suggestion on existing code consistency and industrial best practices, justifying every option with concrete examples. I want to make all shots.';
const REFUSED_EDIT =
  'If an edit is refused, tell the owner what was refused and why, and stop. Never make the same change through another tool.';
const DECISIONS =
  '**Decisions.** When you would ask the owner with the multi question tool, take the option marked Recommended yourself, unless no option is clearly Recommended or the question is about scope or process. Scope or process means: widening or narrowing the Deliverable; waiving or changing the Done when; skipping a check the Done when requires; splitting or combining commits; optional extras; changelog entries; where to record a finding; an item the backlog entry leaves open (**Open:**); anything about the workflow itself. Record each decision in your report\'s `## Decisions taken` table (question | kind | choice | why). A decision you take has the kind `routine`; before writing it, check it isn\'t one of the classes above. A question you ask has its class as the kind and `yours: <answer>` as the choice. Ask the owner only for the rest. This overrides "Use the multi question tool for any clarifications" in the instructions below.';
const SIDE_ISSUES =
  "**Side issues.** A side issue is any defect or risk you notice outside this task's Deliverable, in the repo or in the dev tools it runs on (Metro, Gradle, the emulator, git and its hooks, pnpm, Claude Code). List each in your report's `## Side issues` table (side issue | evidence), with its evidence: a file and line, a command and its output line, or a reproduction; write a `|` inside a cell as `\\|`. Write `None` under the heading when there are none. Don't fix a side issue in this run, and don't leave one out because it falls outside the Done when or looks minor: whether to file it is the owner's call. If a side issue an earlier report listed turns out to be inside the Deliverable, it is part of the task, not a side issue: a Build or Check fixes it and lists it in its table as `<side issue> (from <phase>): inside the Deliverable, fixed here`. Under `## Outside git`, list each change you made that `git status` can't show (change | undo): local git config, files under ignored paths, installs, tool settings, Claude Code memory files (`~/.claude/projects/*/memory/`), and files, settings or app data on the emulator. Leave out `doc-temp/` and build outputs the project's own commands regenerate (`android/**/build/`, `android/.gradle/`, `android/.kotlin/`, `android/app/.cxx/`, `coverage/`, Metro's cache). Write `None` when there are none.";
const DEVICE_EXTRA =
  "During the emulator test, list anything odd you see around the change as a side issue: a crash, an error or warning from the app in logcat, a layout or text problem, or behaviour that differs from the README or the entry. Before finishing, delete the files you pushed to the emulator and undo settings you changed; never clear or wipe the app's data or the AVD. List app data the test created, and anything you couldn't undo, under `## Outside git`.";
const PHASE_SKILLS = ['task-build', 'task-diagnose', 'task-check', 'task-look'];
const DEVICE_SKILLS = PHASE_SKILLS;
const ASKING_SKILLS = [...PHASE_SKILLS, 'task-close'];

const phaseSkills = (): Record<string, string[]> =>
  JSON.parse(
    execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import { PHASES } from '${pathToFileURL(SCRIPT).href}';
         console.log(JSON.stringify(Object.fromEntries(
           Object.entries(PHASES).map(([phase, { skills }]) => [phase, skills]))));`,
      ],
      { encoding: 'utf8' },
    ),
  );

const taskSkills = () =>
  readdirSync(SKILLS)
    .filter(name => name.startsWith('task-'))
    .sort();

const skill = (name: string) =>
  readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8');

const expectInOrder = (text: string, markers: string[]) => {
  const positions = markers.map(marker => text.indexOf(marker));
  positions.forEach((position, i) =>
    expect({ marker: markers[i], found: position >= 0 }).toEqual({
      marker: markers[i],
      found: true,
    }),
  );
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
};

describe('task skills', () => {
  it('match the phase table, plus task-complete', () => {
    const fromTable = Object.values(phaseSkills()).flat();

    expect(taskSkills()).toEqual([...fromTable, 'task-complete'].sort());
  });

  it.each([...ASKING_SKILLS, 'task-complete'])(
    '%s is user-invoked only, writes under the task folder and has no positional placeholder',
    name => {
      const text = skill(name);

      expect(text).toMatch(
        /^---\n(?:.*\n)*?disable-model-invocation: true\n(?:.*\n)*?---\n/,
      );
      expect(text).not.toMatch(/\$\d/);
      expect(text).not.toMatch(/doc-temp[\\/](requirement|diagnosis)-/);
      expect(text).not.toMatch(/C:\\PET/);
      for (const path of text.match(/doc-temp\/tasks\/[^\s`)]*/g) ?? []) {
        expect(
          path.startsWith('doc-temp/tasks/$ARGUMENTS/') || path === NOTED_LOG,
        ).toBe(true);
      }
    },
  );

  it.each(['task-build', 'task-diagnose'])(
    '%s keeps the owner prompts and orders plan, lock, implement, verify and hand-off',
    name => {
      const text = skill(name);

      expect(text.match(/I want to make all shots\./g)).toHaveLength(2);
      expectInOrder(text, [
        'INSTRUCTION: Analyse the',
        'are there any open questions?',
        'task-next.mjs $ARGUMENTS --lock',
        'Please implement accordingly to the plan',
        'Run a fresh analysis.',
        'Run the emulator test as well.',
        'Put your `## Decisions taken`, `## Side issues` and `## Outside git` sections in',
        'task-next.mjs $ARGUMENTS --done build',
      ]);
    },
  );

  it.each(ASKING_SKILLS)(
    '%s takes Recommended answers itself and leaves scope and process to the owner',
    name => {
      const text = skill(name);

      expect(text.split(DECISIONS)).toHaveLength(2);
      expectInOrder(text, [REFUSED_EDIT, DECISIONS, '## 1.']);
    },
  );

  it.each(PHASE_SKILLS)(
    '%s states the side-issues rule once, after the decisions rule and before its first step',
    name => {
      const text = skill(name);

      expect(text.split(SIDE_ISSUES)).toHaveLength(2);
      expectInOrder(text, [DECISIONS, SIDE_ISSUES, '## 1.']);
    },
  );

  it.each(PHASE_SKILLS)(
    "%s's report carries the side issues and the changes outside git",
    name => {
      const text = skill(name);
      const finish = text.slice(text.lastIndexOf('\n## '));

      expect(finish).toMatch(/^\n## \d\. Finish/);

      expect(finish).toMatch(/`## Side issues`/);
      expect(finish).toMatch(/`## Outside git`/);
    },
  );

  it.each(DEVICE_SKILLS)(
    '%s checks whether the change needs a device before starting one',
    name => {
      expectInOrder(skill(name), [
        'task-next.mjs $ARGUMENTS --needs-device',
        'node scripts/dev-services.mjs ensure',
        'On exit 3, ask the owner to restart 8081.',
        'Never start the emulator or Metro any other way.',
        'Run the emulator test as well.',
      ]);
    },
  );

  it.each(DEVICE_SKILLS)(
    '%s reports what an emulator test shows and cleans up after it',
    name => {
      expectInOrder(skill(name), [
        'task-next.mjs $ARGUMENTS --device-passed`.',
        DEVICE_EXTRA,
        'Run the emulator test as well.',
      ]);
    },
  );

  it.each([...ASKING_SKILLS, 'task-complete'])(
    '%s neither queues nor asks the owner to start a device',
    name => {
      const text = skill(name);

      expect(text).not.toMatch(/--context|Implement now\?/);
      expect(text).not.toMatch(/adb devices|8081\/status|own terminal/);
    },
  );

  it.each(['task-build', 'task-diagnose'])(
    '%s sends what its analysis notices outside the Deliverable to the side issues',
    name => {
      expectInOrder(skill(name), [
        'INSTRUCTION: Analyse the',
        "Anything you notice outside the Deliverable while analysing is a side issue: list it under `## Side issues` in the report and in `build.md`'s `## Side issues`.",
        '## 2. Plan',
      ]);
    },
  );

  it('task-check verifies, then solves, then decides before fixing and sweeping', () => {
    expectInOrder(skill('task-check'), [
      'Run a fresh analysis.',
      'Make an analysis on whether it actually solves the problem found.',
      DISCUSS,
      'Decide it under the decisions rule above',
      'Then implement only what was decided',
      'task-next.mjs $ARGUMENTS --unchanged',
      'INSTRUCTION: Run a fresh sweep',
      'task-next.mjs $ARGUMENTS --done check',
    ]);
  });

  it("task-check discusses with the owner's own prompt instead of asking for open questions", () => {
    const text = skill('task-check');

    expect(text).not.toMatch(/Any open questions\?/);
    expect(text.match(/I want to make all shots\./g)).toHaveLength(1);
  });

  it('task-check has no skip for diagnosed tasks and asks whether the symptom still reproduces', () => {
    const text = skill('task-check');

    expect(text).not.toMatch(/Skip this step/);
    expectInOrder(text, [
      '## 3. Does it solve the problem?',
      'Make an analysis on whether it actually solves the problem found.',
      'For a diagnosed task, also say whether the symptom still reproduces',
      '## 4. Decide before fixing',
    ]);
  });

  it("task-check audits the earlier report's prose for dismissed side issues", () => {
    expectInOrder(skill('task-check'), [
      '## 4. Decide before fixing',
      'Also read the prose of `build.md` and the analysis or diagnosis report (Check #1)',
      "Each one missing from that report's `## Side issues` table goes in yours",
      DISCUSS,
    ]);
  });

  it("task-check fixes the look's in-task defects or asks the owner", () => {
    expectInOrder(skill('task-check'), [
      '## 2. Verify',
      'If `look.md`, or a `look-<k>.md` kept from an earlier look of this run, lists in-task defects, fix each as the plan says',
      'ask the owner (kind `scope`), with your view as the Recommended option',
      'Fix what it finds as the plan says',
    ]);
  });

  it('task-check flags plan changes and sends deferred items to the side issues', () => {
    const text = skill('task-check');

    expect(text).toMatch(
      /when you redo the plan for it, start that row's question with `Plan change:`/,
    );
    expect(text).toMatch(
      /Record what was deferred under `## Side issues`; Close asks the owner where to record it\./,
    );
    expect(text).not.toMatch(/new backlog entry if the owner says so/);
  });

  it('task-look edits nothing, reads no plan, audits the passing check and reopens on an in-task defect', () => {
    const text = skill('task-look');

    expect(text).toMatch(
      /Don't read the plan, the analysis or diagnosis report/,
    );
    expect(text).toMatch(/Edit nothing in the repo/);
    expectInOrder(text, [
      '## 2. Look outside the plan',
      'Do not edit anything. I want to make all shots.',
      '## 3. Audit the passing Check',
      'the highest-numbered `check-<n>.md`',
      'An answer that differs from the recorded choice is an in-task defect.',
      '## 4. Classify',
      "`RESULT: OK` when `## In-task defects` is `None`, `RESULT: REOPEN` when it isn't",
      '`task-next.mjs` reopens a Check for any listed in-task defect, whatever the last line says.',
      'task-next.mjs $ARGUMENTS --done look',
    ]);
  });

  it('task-close collects side issues and outside-git rows above the decisions, with fence-free drafts', () => {
    const text = skill('task-close');

    expectInOrder(text, [
      '## 1. Side issues found',
      'Copy every side issue listed under `## Side issues` in `requirement-analysis-report.md` or `diagnosis-report.md` (the phase `analysis`), `build.md`, each `check-<n>.md`, each `look-<k>.md` kept from an earlier look (the phase `look #<k>`) and `look.md`',
      'whether as a table row or a list item, into one table (phase | side issue | evidence | backlog) under the heading `## Side issues found`',
      'draft an entry under `## Drafted backlog entries`',
      'Use no fenced code blocks in the drafts.',
      'whether as a table row or a list item, into one table (phase | change | undo) under `## Outside git`',
      '## 2. Decisions taken for you',
    ]);
    expectInOrder(text, [
      'with these sections in this order: `## Side issues found`, `## Drafted backlog entries`, `## Outside git`, `## Decisions taken for you`, `## Sweep`, `## Commit check`',
      '`## Commit message` (one fenced block)',
    ]);
  });

  it('task-close matches side issues against the backlog and the noted log, with every backlog cell value', () => {
    const text = skill('task-close');

    expect(text).toMatch(
      /An entry covers a side issue when its Deliverable, once done, would remove it\./,
    );
    for (const value of [
      '`fixed in <that phase>`',
      '`FIX-<n>` when an open or `⏸ HELD` entry covers it',
      '`FIX-<n> (closed)` when a `✅ CLOSED` entry covers it',
      '`new` otherwise, including when a `✅ DONE` entry covers it',
      '`filed FIX-<n>`',
      'set the backlog cell to `noted`',
      '`cites FIX-<n>`',
      '(noted <k>× before: <task> <date>, …)',
    ]) {
      expect(text).toContain(value);
    }
    expect(text).toContain(NOTED_LOG);
    expect(text).toContain(
      'the table header `| date | task | phase | status | side issue | evidence |` with its separator row `| --- | --- | --- | --- | --- | --- |`',
    );
    expect(text).toContain(
      "`task-next.mjs` refuses a `close.md` whose table has fewer rows naming a report's phase than that report lists side issues (a merged row counts for each phase it names), and counts a backlog cell outside the values below as unanswered, as it does a `FIX-<n>` cell whose entry is missing, `✅ DONE` or `✅ CLOSED`, and a `FIX-<n> (closed)` cell whose entry isn't `✅ CLOSED`.",
    );
  });

  it('task-close keeps the answers an earlier Close of the run gave', () => {
    expectInOrder(skill('task-close'), [
      '## 1. Side issues found',
      'If `close.md` already holds a `## Side issues found` table from an earlier Close of this run, read it before you rewrite the file: a row whose problem it already answered keeps that backlog cell (`filed FIX-<n>`, `noted` or `cites FIX-<n>`), and is neither matched again nor asked.',
      'For every other row, search the `### ` entries',
      '## 2. Decisions taken for you',
    ]);
  });

  it("task-close audits the look's and post-look Checks' routine rows before copying the decisions", () => {
    expectInOrder(skill('task-close'), [
      '## 2. Decisions taken for you',
      "Read every `routine` row in the `## Decisions taken` tables of `look.md`, of each `look-<k>.md` and of each `check-<n>.md` whose session `doc-temp/tasks/$ARGUMENTS/state.json` lists after the first look's (Checks a REOPEN started).",
      'Copy every row of the `## Decisions taken` tables in `build.md`, each `check-<n>.md`, each `look-<k>.md` and `look.md`',
      'listing rows whose question starts with `Plan change:` first',
    ]);
  });

  it('task-close audits the prose of the reports no later phase reads', () => {
    expectInOrder(skill('task-close'), [
      '## 1. Side issues found',
      'Also read the prose of `look.md`, of each `look-<k>.md` and of the highest-numbered `check-<n>.md`, the reports no later phase reads, for any problem outside the task it noticed and then dismissed',
      "Add each one missing from that report's `## Side issues` table as a row with that phase, citing where it was dismissed in the evidence.",
      'For every other row, search the `### ` entries',
    ]);
  });

  it('task-close puts the commit message under its heading', () => {
    expectInOrder(skill('task-close'), [
      '## 5. Commit message',
      'Put it under `## Commit message`, in one fenced block.',
      '## 6. Finish',
    ]);
  });

  it('task-close asks where to record each new side issue after handing off, by the impact rule, and never commits', () => {
    const text = skill('task-close');

    expectInOrder(text, [
      '## 6. Finish',
      '## 7. Where to record',
      'After `--done close`, whether it printed awaiting commit or a stop',
      'Options: `File as drafted`, `Note only`, and `Cite FIX-<n>`',
      'Mark `File as drafted` Recommended when the side issue can break or corrupt the app, user data, the build, tests, CI or the task workflow',
      'Never mark `Cite` Recommended.',
      "Don't commit.",
    ]);
  });

  it('task-close lists the decisions taken for the owner before the commit message', () => {
    expectInOrder(skill('task-close'), [
      'Copy every row of the `## Decisions taken` tables',
      'and your own decisions from this and later steps with the phase `close` (close.md has no `## Decisions taken` of its own)',
      'under the heading `## Decisions taken for you`',
      'above the commit message',
      'INSTRUCTION: Run a fresh sweep',
      'Review the past 20 git messages',
      '## 6. Finish',
    ]);
  });

  it('task-close stops on a late finding before drafting, and never commits', () => {
    const text = skill('task-close');

    expectInOrder(text, [
      'INSTRUCTION: Run a fresh sweep',
      'If the sweep shows a problem that is not a comment fix',
      'with the problem on one line and `RESULT: BLOCKED` on the next',
      'A problem the sweep sees outside the change is a side issue, not a blocker: record it under the **Side issues.** rule above',
      'Review the past 20 git messages',
      '## 6. Finish',
    ]);
    expect(text).toMatch(/Don't commit\./);
  });

  it('task-close sends a problem it notices outside the change in any step to the side issues', () => {
    const text = skill('task-close');
    const rule =
      '**Side issues.** A problem you notice outside the change in any step is a side issue, not a blocker: add it to `## Side issues found` with the phase `close`, matched as in step 1, and carry on.';

    expect(text.split(rule)).toHaveLength(2);
    expectInOrder(text, [DECISIONS, rule, '## 1.']);
  });

  it.each(ASKING_SKILLS)('%s lists changelog entries, not docs shape', name => {
    const text = skill(name);

    expect(text).toMatch(/; changelog entries; /);
    expect(text).not.toMatch(/docs shape/);
  });

  it.each(ASKING_SKILLS)('%s records a kind for each decision', name => {
    expectInOrder(skill(name), [
      '(question | kind | choice | why)',
      'A decision you take has the kind `routine`',
      'A question you ask has its class as the kind',
    ]);
  });

  it('task-check audits earlier routine decisions before deciding', () => {
    expectInOrder(skill('task-check'), [
      'Make an analysis on whether it actually solves the problem found.',
      '## 4. Decide before fixing',
      'Read every `routine` row in `build.md` (Check #1) or in the previous `check-<n>.md` (a later Check).',
      'with its recorded choice as the Recommended option',
      DISCUSS,
    ]);
  });

  it('task-check leaves the routine rows the look audited to it', () => {
    expectInOrder(skill('task-check'), [
      '## 4. Decide before fixing',
      "If `doc-temp/tasks/$ARGUMENTS/state.json` lists a look's session after the previous Check's, skip this paragraph: the look audited that Check's routine rows, and Close audits the look's and those of every Check after it.",
      'Also read the prose of `build.md`',
    ]);
  });

  it('task-look follows --needs-device alone, since it reads no plan', () => {
    const text = skill('task-look');

    expect(text).toContain(
      'If it prints `device: no` (with or without a reason), skip the emulator test',
    );
    expect(text).not.toMatch(/the plan decided against a device run/);
  });

  it.each(DEVICE_SKILLS)(
    '%s records a passing device run with --device-passed',
    name => {
      expectInOrder(skill(name), [
        'If it prints `device: no` (with or without a reason)',
        'node scripts/dev-services.mjs ensure',
        'After an emulator test passes, run `node scripts/task-next.mjs $ARGUMENTS --device-passed`.',
        'Run the emulator test as well.',
      ]);
    },
  );

  it('task-close runs the commit check before drafting a message', () => {
    expectInOrder(skill('task-close'), [
      'INSTRUCTION: Run a fresh sweep',
      '## 4. Commit check',
      'task-next.mjs $ARGUMENTS --commit-check',
      "On exit 1 or 2, don't draft a message",
      'Review the past 20 git messages',
      '## 6. Finish',
    ]);
  });

  it("task-close's table carries the kind", () => {
    expect(skill('task-close')).toMatch(
      /into one table \(phase \| question \| kind \| choice \| why\)/,
    );
  });

  it('task-complete asks the completeness question and hands off nowhere', () => {
    const text = skill('task-complete');

    expect(text).toMatch(
      /Question, consider industrial practices, is it needed to be as complete\? Justify with examples\./,
    );
    expect(text).not.toMatch(/task-next\.mjs/);
  });

  it.each([
    ['task-build', '## 1.'],
    ['task-diagnose', '## 1.'],
    ['task-check', '## 1.'],
    ['task-look', '## 1.'],
    ['task-close', '## 1.'],
    ['task-complete', 'Question, consider industrial practices'],
  ])(
    '%s says to report a refused edit before its first step',
    (name, firstStep) => {
      const text = skill(name);

      expectInOrder(text, [REFUSED_EDIT, firstStep]);
    },
  );

  it('task-close states the commit message format', () => {
    expectInOrder(skill('task-close'), [
      'Review the past 20 git messages',
      'The message is a subject line, a blank line, then the body.',
      '## 6. Finish',
    ]);
  });

  it('lets background sessions edit the main checkout', () => {
    const settings = JSON.parse(
      readFileSync(join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'),
    );

    expect(settings.worktree).toEqual({ bgIsolation: 'none' });
  });

  it.each(
    Object.entries({
      build: ['task-build', 'task-diagnose'],
      check: ['task-check'],
      look: ['task-look'],
      close: ['task-close'],
    }),
  )(
    'the %s skills hand off with --done for their own phase',
    (phase, names) => {
      for (const name of names) {
        const dones = skill(name).match(/--done \w+/g) ?? [];
        expect(dones.length).toBeGreaterThan(0);
        expect(new Set(dones)).toEqual(new Set([`--done ${phase}`]));
      }
    },
  );

  it("README's Running a task documents the look, side issues, the noted log and --discard", () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
    const section = readme.slice(
      readme.indexOf('### Running a task'),
      readme.indexOf('### Pre-Commit Hooks'),
    );

    for (const text of [
      '| **Look**',
      '**Side issues reach you.**',
      '`node scripts/task-next.mjs FIX-30 --discard`',
      NOTED_LOG,
      '`doc-temp/tasks/_archive/<ID>-<date>/`',
      'an item the entry leaves **Open:**',
      '`Plan change: …`',
      "`--done close` refuses a `close.md` that collects fewer side issues from a report than the report lists (the analysis or diagnosis report's included), and a backlog cell that isn't one of Close's values, or names an entry that doesn't match it (a missing or `✅ DONE` entry), counts as unanswered.",
      'The phase of each task in progress or awaiting commit (cleaned and discarded ones are left out)',
      'The new Close keeps the answers you already gave about side issues.',
      "A report missing a section it must have, a `close.md` that leaves out a report's side issues, and a look that lists an in-task defect or changed files override that line",
      'when the look changed files, or when a phase reports `BLOCKED`',
      "`--from look` refuses while the tree differs from where the stopped look started, and keeps the earlier look's report as `look-<k>.md`, whose in-task defects and side issues still count.",
      "the look, which doesn't read the plan, follows `--needs-device` alone",
      "after the look reopens a Check, Close rereads the look's and those of every Check after it",
      'Claude Code memory files included',
    ]) {
      expect(section).toContain(text);
    }
  });
});
