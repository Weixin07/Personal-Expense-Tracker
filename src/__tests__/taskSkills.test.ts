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
  '**Side issues.** A side issue is any defect or risk you notice outside this task\'s Deliverable, in the repo or in the dev tools it runs on (Metro, Gradle, the emulator, git and its hooks, pnpm, Claude Code). Record each one when you notice it: `node scripts/task-next.mjs $ARGUMENTS --record side-issue "<the problem, on one line>" --evidence "<a file and line, a command and its output line, or a reproduction>"`. Mention a side issue in your report only after recording it, with its id (`S<n>`): a later session reads all of your report and records anything you left unrecorded. Don\'t fix a side issue in this run, and don\'t leave one out because it falls outside the Done when or looks minor: whether to file it is the owner\'s call. If a side issue an earlier phase recorded turns out to be inside the Deliverable, it is part of the task, not a side issue: a Check fixes it, then runs `node scripts/task-next.mjs $ARGUMENTS --answer <id> fixed "<what changed>"`. Record each change you made that `git status` can\'t show: `node scripts/task-next.mjs $ARGUMENTS --record outside-git "<the change>" --undo "<how to undo it>"`. That covers local git config, files under ignored paths, installs, tool settings, Claude Code memory files (`~/.claude/projects/*/memory/`), and files, settings or app data on the emulator. Leave out `doc-temp/` and build outputs the project\'s own commands regenerate (`android/**/build/`, `android/.gradle/`, `android/.kotlin/`, `android/app/.cxx/`, `coverage/`, Metro\'s cache). In your report, `## Side issues` and `## Outside git` each hold one line and nothing else: `Recorded` when you recorded at least one item of that kind in this session, `None` when you recorded none. `task-next.mjs` stops the phase when a section holds anything else, or says `Recorded` with nothing recorded. `node scripts/task-next.mjs $ARGUMENTS --findings` lists what is recorded.';
const DEVICE_EXTRA =
  "During the emulator test, record anything odd you see around the change as a side issue: a crash, an error or warning from the app in logcat, a layout or text problem, or behaviour that differs from the README or the entry. Before finishing, delete the files you pushed to the emulator and undo settings you changed; never clear or wipe the app's data or the AVD. Record app data the test created, and anything you couldn't undo, with `--record outside-git`.";
const FINISH_CONTINUES: Record<string, string> = {
  'task-build':
    'If it stops the task naming a section of `build.md`, fix that section and run `--done build` again.',
  'task-diagnose':
    'If it stops the task naming a section of `build.md`, fix that section and run `--done build` again.',
  'task-check':
    'If it stops the task naming a section of your report, or an in-task defect left open, fix that and run `--done check` again.',
  'task-look':
    'If it stops the task naming a section of `look.md`, fix that section and run `--done look` again.',
  'task-close':
    'If it stops the task naming `close.md`, fix what it names (paste `--findings` again when it names `## Side issues found`, and audit any report it names as unread) and run `--done close` again.',
};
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

  it.each([
    ['task-build', '--begin`.'],
    ['task-diagnose', '--begin --diagnose`.'],
  ])('%s runs %s before analysing', (name, begin) => {
    expectInOrder(skill(name), [
      '## 1.',
      `Run \`node scripts/task-next.mjs $ARGUMENTS ${begin} Exit 0: go on. Exit 1: show the owner its output and stop. It names the task still in progress, or the run this folder already holds.`,
      'INSTRUCTION: Analyse the',
    ]);
  });

  it.each(taskSkills())(
    '%s asks for no side-issue table, only records',
    name => {
      const text = skill(name);

      expect(text).not.toContain('`## Side issues` table');
      expect(text).not.toContain('(side issue | evidence)');
    },
  );

  it.each(Object.entries(FINISH_CONTINUES))(
    "%s's Finish continues with --done after a stop naming a section of its report",
    (name, sentence) => {
      const text = skill(name);
      const start = text.search(/\n## \d\. Finish/);
      const end = text.indexOf('\n## ', start + 1);
      const finish = text.slice(start, end < 0 ? undefined : end);

      expect(start).toBeGreaterThan(0);
      expect(finish).toContain(sentence);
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
        'Anything you notice outside the Deliverable while analysing is a side issue: record it under the **Side issues.** rule above, and write `Recorded` or `None` under `## Side issues` in the report, on its own.',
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

  it('task-check reads the earlier reports whole, records what they left unrecorded, and audits each', () => {
    expectInOrder(skill('task-check'), [
      '## 4. Decide before fixing',
      'Also read all of `build.md`, the analysis or diagnosis report and the plan (Check #1), or the previous `check-<n>.md` (a later Check)',
      'whether it dismissed it ("not a gap", "recorded here only", "left alone", "out of scope") or only noted it.',
      "Record each one `--findings` doesn't list as a side issue, citing the file and line as its evidence.",
      'Then run `node scripts/task-next.mjs $ARGUMENTS --audited <file>` for each file you read.',
      '`--done check` refuses until each is audited as it now stands',
      DISCUSS,
    ]);
  });

  it("task-check confirms or reopens an earlier Check's fix", () => {
    expectInOrder(skill('task-check'), [
      '## 2. Verify',
      'For each record `--findings` shows answered `fixed` by an earlier Check, check that fix yourself.',
      'run `node scripts/task-next.mjs $ARGUMENTS --answer <id> confirmed "<how you verified it>"`',
      'run `node scripts/task-next.mjs $ARGUMENTS --answer <id> reopened "<what is still wrong>"` and fix it as an open in-task defect',
      '`--done check` stops a PASSED Check while any fix is unconfirmed.',
      '## 3. Does it solve the problem?',
    ]);
  });

  it.each([
    ['task-build', 'requirement-analysis-report.md', 'requirement-imp-plan.md'],
    ['task-diagnose', 'diagnosis-report.md', 'diagnosis-imp-plan.md'],
  ])('%s names the files --done build needs', (name, analysis, plan) => {
    expectInOrder(skill(name), [
      '## 6. Finish',
      `\`--done build\` also needs \`${analysis}\` and \`${plan}\` under those names, and no file in the folder that the workflow doesn't read.`,
      `task-next.mjs $ARGUMENTS --done build`,
    ]);
  });

  it("task-check fixes the look's in-task defects or asks the owner", () => {
    expectInOrder(skill('task-check'), [
      '## 2. Verify',
      'Run `node scripts/task-next.mjs $ARGUMENTS --findings`. Fix each open in-task defect (a `D` id with no answer) as the plan says',
      'then run `node scripts/task-next.mjs $ARGUMENTS --answer <id> fixed "<what changed>"`',
      'ask the owner (kind `scope`), with your view as the Recommended option',
      'If the owner agrees, run `node scripts/task-next.mjs $ARGUMENTS --answer <id> not-a-defect "yours: <the owner\'s answer>"`; otherwise fix it.',
      'Fix what it finds as the plan says',
    ]);
  });

  it('task-check flags plan changes and sends deferred items to the side issues', () => {
    const text = skill('task-check');

    expect(text).toMatch(
      /when you redo the plan for it, start that row's question with `Plan change:`/,
    );
    expect(text).toContain(
      'Record what was deferred as a side issue with `--record side-issue`; Close asks the owner where to record it.',
    );
    expect(text).not.toMatch(/new backlog entry if the owner says so/);
  });

  it('task-look edits nothing, reads no plan, audits the passing check and reopens on an in-task defect', () => {
    const text = skill('task-look');

    expect(text).toMatch(
      /Don't read the plan, the analysis or diagnosis report/,
    );
    expect(text).toContain(
      "Edit nothing, in the repo or outside it; your one file is `doc-temp/tasks/$ARGUMENTS/look.md`, and you add to the run's records only with `--record`.",
    );
    expectInOrder(text, [
      '## 2. Look outside the plan',
      'Do not edit anything. I want to make all shots.',
      '## 3. Audit the passing Check',
      'the highest-numbered `check-<n>.md`',
      'An answer that differs from the recorded choice is an in-task defect.',
      '## 4. Classify',
      'record it with `node scripts/task-next.mjs $ARGUMENTS --record defect "<the defect, on one line>" --evidence "<…>"`',
      "`## In-task defects` holds `Recorded` when you recorded an in-task defect and `None` when you didn't.",
      '`RESULT: OK` when you recorded no in-task defect, `RESULT: REOPEN` when you did',
      '`task-next.mjs` reopens a Check for any open in-task defect, whatever the last line says.',
      'task-next.mjs $ARGUMENTS --done look',
    ]);
  });

  it('task-close answers the records above the decisions, with fence-free drafts', () => {
    const text = skill('task-close');

    expectInOrder(text, [
      '## 1. Side issues found',
      'Run `node scripts/task-next.mjs $ARGUMENTS --findings`. It lists every side issue, in-task defect and change outside git recorded in this run, with its id and any answer.',
      'draft one entry under `## Drafted backlog entries`, and none for anything else, after a line `Draft for <id>:`',
      'Use no fenced code blocks in the drafts.',
      'Then run `--findings` again and paste its whole output under `## Side issues found` in `close.md`.',
      'Paste it after your last record or answer in this step: `--done close` refuses a `## Side issues found` that differs from what `--findings` prints then.',
      'Write `Recorded` under `## Outside git` in `close.md` when you recorded a change outside git in this session, and `None` otherwise.',
      '## 2. Decisions taken for you',
    ]);
    expectInOrder(text, [
      'with these sections in this order: `## Side issues found`, `## Drafted backlog entries`, `## Outside git`, `## Decisions taken for you`, `## Sweep`, `## Commit check`',
      '`## Commit message` (one fenced block), and no other headings',
    ]);
  });

  it('task-close matches side issues against the backlog and the noted log, answering each match', () => {
    const text = skill('task-close');

    expectInOrder(text, [
      '## 1. Side issues found',
      'For each unanswered side issue, search the `### ` entries of `doc-temp/pet-task-backlog.md` and the rows of `doc-temp/tasks/side-issues-noted.md`.',
      'An entry covers a side issue when its Deliverable, once done, would remove it.',
      'Answer `node scripts/task-next.mjs $ARGUMENTS --answer <id> covered FIX-<n>` when an open or `⏸ HELD` entry covers it',
      '`closed FIX-<n>` when a `✅ CLOSED` entry covers it',
      '`same <id>` when another record is the same problem (the same defect at the same site, or the same risk from the same cause)',
      'Leave it unanswered when nothing covers it, including when a `✅ DONE` entry covers it (the problem is back: title the draft "… again after FIX-<n>")',
      "`task-next.mjs` refuses an answer whose entry doesn't match it, and says why.",
      'When the noted log has the same problem, end the paragraph with `Noted <k>× before: <task> <date>, ….`',
      '## 2. Decisions taken for you',
    ]);
    expect(text).not.toMatch(/backlog cell/);
  });

  it("task-close audits the look's and post-look Checks' routine rows before copying the decisions", () => {
    expectInOrder(skill('task-close'), [
      '## 2. Decisions taken for you',
      "Read every `routine` row in the `## Decisions taken` tables of `look.md`, of each `look-<k>.md` and of each `check-<n>.md` whose session `doc-temp/tasks/$ARGUMENTS/state.json` lists after the first look's (Checks a REOPEN started).",
      'Copy every row of the `## Decisions taken` tables in `build.md`, each `check-<n>.md`, each `look-<k>.md` and `look.md`',
      'listing rows whose question starts with `Plan change:` first',
    ]);
  });

  it('task-close reads the reports no later phase reads, whole, and audits each', () => {
    expectInOrder(skill('task-close'), [
      '## 1. Side issues found',
      'Read all of `look.md`, of each `look-<k>.md` and of the highest-numbered `check-<n>.md`, the reports no later phase reads, for any problem outside the task it mentions',
      "Record each one the list doesn't hold as a side issue, citing the file and line as its evidence, then run `node scripts/task-next.mjs $ARGUMENTS --audited <file>` for each.",
      'If `--done close` names another report as unread, read and audit it the same way.',
      'For each unanswered side issue, search the `### ` entries',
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
      'After `--done close`, whether it printed awaiting commit or a stop: run `node scripts/task-next.mjs $ARGUMENTS --findings`, and for each unanswered side issue ask the owner where to record it',
      'Options: `File as drafted`, `Note only`, and `Cite FIX-<n>`',
      'Mark `File as drafted` Recommended when the side issue can break or corrupt the app, user data, the build, tests, CI or the task workflow, when the problem is back after a `✅ DONE` entry, or when its draft says it was noted before',
      'Never mark `Cite` Recommended.',
      'append the draft, without its `Draft for <id>:` line, to `doc-temp/pet-task-backlog.md`',
      'then run `node scripts/task-next.mjs $ARGUMENTS --answer <id> filed FIX-<n>`.',
      '`Note only`: run `node scripts/task-next.mjs $ARGUMENTS --answer <id> noted`; it adds the row to `doc-temp/tasks/side-issues-noted.md`.',
      '`Cite FIX-<n>`: run `node scripts/task-next.mjs $ARGUMENTS --answer <id> cites FIX-<n>`.',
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
      '**Side issues.** A problem you notice outside the change in any step is a side issue, not a blocker: record it with `node scripts/task-next.mjs $ARGUMENTS --record side-issue "<the problem, on one line>" --evidence "<…>"`, answer it as in step 1, and carry on. Record a change you made that `git status` can\'t show with `node scripts/task-next.mjs $ARGUMENTS --record outside-git "<the change>" --undo "<how to undo it>"`.';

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
      'Also read all of `build.md`',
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
      "On exit 1 or 2, don't draft a message: put its output under `## Commit check` in `doc-temp/tasks/$ARGUMENTS/close.md`",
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
      "Three things override that line: a report section that doesn't hold exactly `None` or `Recorded`, or says `Recorded` with nothing recorded, counts as `BLOCKED`; an open in-task defect reopens a Check; and a look that changed files, moved HEAD or changed git config stops the task.",
      'The phase of each task in progress or awaiting commit (cleaned and discarded ones are left out), `claude attach <id>` for any session waiting on you, a task folder without state, and any session named for a task that no folder lists',
      "| `node scripts/task-next.mjs FIX-30 --begin`         | A Build's first step (`--begin --diagnose` for a symptom): records the run for the calling session, after archiving files an earlier run left without state. Refused while another task is in progress",
      'A phase stopped by its own report also continues in its session: fix the report and run `--done` again (`claude attach <id>`). `--from close` needs the change as the last passing Check or the stopped Close left it, and no open in-task defect',
      '| `node scripts/task-next.mjs FIX-30 --record`        | How a session reports a side issue, an in-task defect (`defect`) or a change outside git (`outside-git "…" --undo "…"`); you can too.',
      '| `node scripts/task-next.mjs FIX-30 --answer`        | Answers a side issue: `covered`, `closed`, `filed` or `cites FIX-<n>`, `noted` (adds it to the noted log) or `same <id>`, each checked against the backlog when written.',
      "| `node scripts/task-next.mjs FIX-30 --findings`      | Lists the run's records and their answers; Close pastes it into `close.md`",
      "After you commit: removes the task's sessions, those named for it included (naming any it couldn't), frees the edit lock, archives the task folder to `doc-temp/tasks/_archive/<ID>-<date>/`, stops the devices the scheduled tasks started unless another task is in progress, and prints what the run changed outside git",
      'Refused while a side issue is unanswered after Close. With nothing to clean it exits 2 and stops nothing',
      "A side issue is any defect or risk a session notices outside the task, in the repo or the dev tools it runs on (Metro, Gradle, the emulator, git hooks, pnpm, Claude Code). Sessions record each one with `--record`, and each change git can't show, Claude Code memory files included, with `--record outside-git`.",
      "- **A task stops for you** after 5 checks without a clean one, when the look reopens a Check after the fifth, when a Check passes with an in-task defect still open, when a PASSED Check leaves a fix unconfirmed, when a report the phase must read isn't audited, when the look changed anything (files, HEAD, git config, `doc-temp/`, ignored paths or Claude Code memory), or when a phase reports `BLOCKED`. Its last line says how to continue: a phase stopped by its own report continues in that session once the report is fixed. `--from look` refuses while the tree differs from where the stopped look started, and keeps the earlier look's report as `look-<k>.md`; its records still count.",
      'The new Close sees the answers already given, since they are records.',
      "the look, which doesn't read the plan, follows `--needs-device` alone",
      "after the look reopens a Check, Close rereads the look's and those of every Check after it",
      'meets the same refusal at its first step, `--begin`.',
      '| `node scripts/task-next.mjs FIX-30 --audited`       | How a later session records that it read a report:',
      'A later session reads every report and records what it left unrecorded, and `--done` checks that it did (`--audited`).',
      '`close.md` has a fixed shape: its `## Side issues found` must be what `--findings` prints, and a draft must name an unanswered record. A fix a Check makes counts only once the next Check confirms it.',
      "A later Check answers a Check's `fixed` with `confirmed` or `reopened`; a PASSED Check can't hand off while a fix is unconfirmed.",
      "If a commit since then isn't the run's, end the run with `--clean` instead",
      "Only the workflow's own file names may be in `doc-temp/tasks/<ID>/`; any other file stops the phase.",
    ]) {
      expect(section).toContain(text);
    }
  });
});
