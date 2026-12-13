import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { Finding, SmellDocumentation } from '../../src/domain';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';
import {
	buildJudgementPrompt,
	buildSuggestionPrompt,
	DEFAULT_RECIPE,
	demoteHeadings,
	parseMarkdownAnswer,
	EXPLANATION_PROMPT_VERSION,
	runInvestigation,
	SCREENING_BUDGET,
	SUGGESTION_PROMPT_VERSION,
	type InvestigationOutcome,
	type JudgeReply,
	type MarkdownAnswer,
} from '../../src/pipeline';
import { memoryTools, scriptedJudge } from '../../src/pipeline/testing/memory';

const lines = (...text: string[]) => text.join('\n');

function parsed(reply: string): MarkdownAnswer {
	const result = parseMarkdownAnswer(reply);
	assert.ok(result.ok, JSON.stringify(result));
	return result.answer;
}

function problem(reply: string): string {
	const result = parseMarkdownAnswer(reply);
	assert.ok(!result.ok, JSON.stringify(result));
	return result.problem;
}

suite('markdown answer: parsing', () => {
	test('a conclusion with three explanation sections, a code fence, Evidence and Uncertain', () => {
		const answer = parsed(
			lines(
				'Here is my answer.',
				'',
				'## Verdict',
				'conclusion',
				'',
				'## What it means here',
				'`process` prints instead of logging.',
				'',
				'## Why it matters',
				'Output bypasses the log configuration.',
				'',
				'## What to change',
				'Log through the module logger:',
				'```python',
				'log.debug("processing %s", x)',
				'```',
				'',
				'## Evidence',
				'- service.py:3-5',
				'- events.py:2',
				'',
				'## Uncertain',
				'Whether a caller relies on the printed output.',
			),
		);
		assert.deepEqual(answer, {
			kind: 'conclusion',
			text: lines(
				'## What it means here',
				'`process` prints instead of logging.',
				'',
				'## Why it matters',
				'Output bypasses the log configuration.',
				'',
				'## What to change',
				'Log through the module logger:',
				'```python',
				'log.debug("processing %s", x)',
				'```',
			),
			citations: [
				{ file: 'service.py', startLine: 3, endLine: 5 },
				{ file: 'events.py', startLine: 2, endLine: 2 },
			],
			uncertainty: 'Whether a caller relies on the printed output.',
		});
	});

	test('a decline with a reason and no Uncertain section', () => {
		const answer = parsed(
			lines(
				'## Verdict',
				'decline',
				'## Why leave it',
				'This is a command-line entry point; printing is its job.',
				'## Evidence',
				'- cli.py:10-14',
			),
		);
		assert.deepEqual(answer, {
			kind: 'decline',
			text: lines('## Why leave it', 'This is a command-line entry point; printing is its job.'),
			citations: [{ file: 'cli.py', startLine: 10, endLine: 14 }],
			uncertainty: '',
		});
	});

	test("a verdict written as 'Conclusion.' or '**decline**' is accepted", () => {
		const body = lines('## Why', 'Reason.', '## Evidence', '- a.py:1');
		assert.equal(parsed(lines('## Verdict', 'Conclusion.', body)).kind, 'conclusion');
		assert.equal(parsed(lines('## Verdict', '**decline**', body)).kind, 'decline');
		assert.equal(parsed(lines('## Verdict: Decline', body)).kind, 'decline');
	});

	test('Verdict, Evidence and Uncertain headings tolerate case and small variations', () => {
		const answer = parsed(
			lines(
				'## **VERDICT:**',
				'conclusion',
				'## Why',
				'Reason.',
				'## Citations',
				'- a.py:1',
				'## Uncertainty',
				'Callers.',
			),
		);
		assert.equal(answer.kind, 'conclusion');
		assert.equal(answer.text, lines('## Why', 'Reason.'));
		assert.deepEqual(answer.citations, [{ file: 'a.py', startLine: 1, endLine: 1 }]);
		assert.equal(answer.uncertainty, 'Callers.');
		assert.equal(parsed(lines('## verdict', 'conclusion', '## Why', 'R.', '## evidence', 'a.py:1')).kind, 'conclusion');
	});

	test('unknown sections are kept in text in order, with their headings', () => {
		const answer = parsed(
			lines('## Verdict', 'conclusion', '## B', 'two', '## Evidence', 'a.py:1', '## A', 'one', '## Uncertain', ''),
		);
		assert.equal(answer.text, lines('## B', 'two', '', '## A', 'one'));
	});

	test("a '## ' line inside a fenced code block is not a section heading", () => {
		const answer = parsed(
			lines(
				'## Verdict',
				'conclusion',
				'## Example',
				'```markdown',
				'## Evidence',
				'- fake.py:1',
				'```',
				'~~~',
				'## Verdict',
				'~~~',
				'## Evidence',
				'- a.py:4',
			),
		);
		assert.equal(
			answer.text,
			lines('## Example', '```markdown', '## Evidence', '- fake.py:1', '```', '~~~', '## Verdict', '~~~'),
		);
		assert.deepEqual(answer.citations, [{ file: 'a.py', startLine: 4, endLine: 4 }]);
	});

	test("Evidence entries 'a.py:3-7', 'a.py:12' and '`a.py:3-7`' all parse to citations", () => {
		const answer = parsed(
			lines(
				'## Verdict',
				'conclusion',
				'## Why',
				'Reason.',
				'## Evidence',
				'- a.py:3-7',
				'- a.py:12',
				'- `a.py:3-7`',
				'* `src/b.py:3–7` (en dash), the loop',
				'1. C:\\work\\c.py:2 - 4',
			),
		);
		assert.deepEqual(answer.citations, [
			{ file: 'a.py', startLine: 3, endLine: 7 },
			{ file: 'a.py', startLine: 12, endLine: 12 },
			{ file: 'a.py', startLine: 3, endLine: 7 },
			{ file: 'src/b.py', startLine: 3, endLine: 7 },
			{ file: 'C:\\work\\c.py', startLine: 2, endLine: 4 },
		]);
	});

	test('a reply wrapped whole in a ```markdown fence is unwrapped', () => {
		const answer = parsed(
			lines('```markdown', '## Verdict', 'decline', '## Why', 'R.', '## Evidence', '- a.py:1', '```'),
		);
		assert.equal(answer.kind, 'decline');
	});

	test('Windows line endings are read like Unix ones', () => {
		assert.equal(parsed('## Verdict\r\nconclusion\r\n## Why\r\nR.\r\n## Evidence\r\n- a.py:1\r\n').text, '## Why\nR.');
	});
});

suite('markdown answer: format problems', () => {
	test('a missing Verdict names the Verdict section', () => {
		assert.match(problem(lines('## Why', 'Reason.', '## Evidence', '- a.py:1')), /"## Verdict"/);
		assert.match(problem('{"kind": "conclusion"}'), /"## Verdict"/);
	});

	test('a missing Evidence section, or one without citations, names the Evidence section', () => {
		assert.match(problem(lines('## Verdict', 'conclusion', '## Why', 'Reason.')), /"## Evidence"/);
		assert.match(
			problem(lines('## Verdict', 'conclusion', '## Why', 'R.', '## Evidence', 'the loop')),
			/"## Evidence"/,
		);
		assert.match(problem(lines('## Verdict', 'decline', '## Why', 'Reason.')), /"## Evidence"/);
	});

	test('a verdict that is neither kind is named', () => {
		assert.match(
			problem(lines('## Verdict', 'maybe', '## Why', 'R.', '## Evidence', '- a.py:1')),
			/"## Verdict".*"conclusion" or "decline"/,
		);
	});

	test('an answer with no explanation section is refused', () => {
		assert.match(problem(lines('## Verdict', 'conclusion', '## Evidence', '- a.py:1')), /explanation/);
	});
});

// ---- Through the pipeline ------------------------------------------------

const folder = path.resolve('/work/project');
const service = path.join(folder, 'service.py');
const events = path.join(folder, 'events.py');
const FILES = {
	[service]: ['import events', '', 'def process(x):', '    print("processing", x)', '    return x * 2', ''].join('\n'),
	[events]: ['import logging', 'log = logging.getLogger("app")', ''].join('\n'),
};
const finding: Finding = {
	id: 'f1',
	smellType: SAMPLE_SMELL_TYPES.T201,
	message: '`print` found',
	file: service,
	workspaceFolder: folder,
	range: { start: { line: 4, column: 5 }, end: { line: 4, column: 10 } },
	analyzerFix: 'unsafe',
};
const documentation: SmellDocumentation = {
	analyzer: 'ruff',
	analyzerName: 'Ruff',
	analyzerVersion: '0.17.6',
	smellType: 'T201',
	markdown: '# print (T201)',
};

const reply = (answer: unknown): JudgeReply => ({ kind: 'answer', answer });

function investigate(replies: readonly JudgeReply[]) {
	const judge = scriptedJudge({ id: 'scripted' }, replies);
	const outcome = runInvestigation({
		finding,
		documentation,
		strategy: { recipe: DEFAULT_RECIPE, modelSteps: 0 },
		tools: memoryTools(FILES),
		judge,
		budget: SCREENING_BUDGET,
	});
	return { judge, outcome };
}

function expectKind<K extends InvestigationOutcome['kind']>(
	outcome: InvestigationOutcome,
	kind: K,
): Extract<InvestigationOutcome, { kind: K }> {
	assert.equal(outcome.kind, kind, JSON.stringify(outcome, null, 1));
	return outcome as Extract<InvestigationOutcome, { kind: K }>;
}

suite('markdown answer: in the pipeline', () => {
	test('the explanation prompt asks for Markdown sections and carries its version', () => {
		const prompt = buildJudgementPrompt(finding, undefined, [], 0);
		assert.ok(prompt);
		assert.equal(prompt.version, EXPLANATION_PROMPT_VERSION);
		assert.equal(prompt.answerFormat, 'markdown');
		for (const section of ['## Verdict', '## Evidence', '## Uncertain']) {
			assert.ok(prompt.system.includes(section), section);
		}
	});

	test('an answer in the v3f sections is read: its own sections are the explanation, in order', () => {
		const result = parseMarkdownAnswer(
			lines(
				'## Verdict',
				'`conclusion`',
				'## What this code does',
				'Doubles x after printing it.',
				'## Why this matters',
				'The output goes to stdout, not the log.',
				'## Demonstration',
				'```python',
				'process(2)  # prints "processing 2"',
				'## not a heading',
				'```',
				'## What to change',
				'Log it with the logger the project uses.',
				'## Evidence',
				'- `service.py:4-4`',
				'- events.py:2-2',
				'## Uncertain',
				'Whether anything reads stdout.',
			),
		);
		assert.ok(result.ok, result.ok ? '' : result.problem);
		assert.equal(result.answer.kind, 'conclusion');
		assert.deepEqual(
			result.answer.text.split('\n').filter((line) => line.startsWith('## ')),
			['## What this code does', '## Why this matters', '## Demonstration', '## not a heading', '## What to change'],
		);
		assert.deepEqual(result.answer.citations, [
			{ file: 'service.py', startLine: 4, endLine: 4 },
			{ file: 'events.py', startLine: 2, endLine: 2 },
		]);
		assert.equal(result.answer.uncertainty, 'Whether anything reads stdout.');
	});

	test('a Markdown answer becomes the same explanation as the equivalent JSON answer', async () => {
		const markdown = lines(
			'## Verdict',
			'conclusion',
			'## What it means here',
			'Debug output.',
			'## Evidence',
			'- service.py:4',
			'## Uncertain',
			'Callers.',
		);
		const json = {
			kind: 'conclusion',
			text: lines('## What it means here', 'Debug output.'),
			citations: [{ file: 'service.py', startLine: 4, endLine: 4 }],
			uncertainty: 'Callers.',
		};
		const fromMarkdown = expectKind(await investigate([reply(markdown)]).outcome, 'explained');
		const fromJson = expectKind(await investigate([reply(json)]).outcome, 'explained');
		assert.deepEqual(fromMarkdown.explanation, fromJson.explanation);
		assert.deepEqual(fromMarkdown.explanation.evidence, [{ file: service, startLine: 4, endLine: 4 }]);
		assert.equal(fromMarkdown.formatRepairs, 0);
	});

	test('a missing Verdict gets the one format repair, naming the section', async () => {
		const good = lines('## Verdict', 'conclusion', '## Why', 'Debug output.', '## Evidence', '- service.py:4');
		const { judge, outcome } = investigate([
			reply(lines('## Why', 'Debug output.', '## Evidence', '- service.py:4')),
			reply(good),
		]);
		const result = expectKind(await outcome, 'explained');
		assert.equal(result.formatRepairs, 1);
		assert.match(judge.requests[1]?.repair ?? '', /"## Verdict"/);
	});

	test('a conclusion without citations gets the one repair, then fails naming Evidence', async () => {
		const bare = reply(lines('## Verdict', 'conclusion', '## Why', 'Debug output.'));
		const { judge, outcome } = investigate([bare, bare]);
		const result = expectKind(await outcome, 'failed');
		assert.equal(result.reason, 'invalidAnswer');
		assert.equal(result.formatRepairs, 1);
		assert.match(judge.requests[1]?.repair ?? '', /"## Evidence"/);
		assert.match(result.detail, /"## Evidence"/);
	});

	test('a citation to code not shown is still rejected', async () => {
		const fabricated = reply(
			lines('## Verdict', 'conclusion', '## Why', 'Logs elsewhere.', '## Evidence', '- events.py:2'),
		);
		const { judge, outcome } = investigate([fabricated, fabricated]);
		const result = expectKind(await outcome, 'failed');
		assert.match(result.detail, /not in the evidence shown/);
		assert.match(judge.requests[1]?.repair ?? '', /not in the evidence shown/);
	});
});

suite('markdown answer: review fixes', () => {
	const verdict = lines('## Verdict', 'conclusion');
	const why = lines('## Why', 'Reason.');

	test('a path with spaces is cited whole', () => {
		const answer = parsed(lines(verdict, why, '## Evidence', '- pkg/my file.py:3-7', '- `other dir/b.py:2`'));
		assert.deepEqual(answer.citations, [
			{ file: 'pkg/my file.py', startLine: 3, endLine: 7 },
			{ file: 'other dir/b.py', startLine: 2, endLine: 2 },
		]);
	});

	test('a note after the range is not part of the citation', () => {
		const answer = parsed(lines(verdict, why, '## Evidence', '- a.py:3-7 — the loop', '- a.py:9 (the call)'));
		assert.deepEqual(answer.citations, [
			{ file: 'a.py', startLine: 3, endLine: 7 },
			{ file: 'a.py', startLine: 9, endLine: 9 },
		]);
	});

	test('explanation sections with no text are not an explanation or a reason', () => {
		const evidence = lines('## Evidence', '- a.py:1');
		assert.match(problem(lines(verdict, '## Why', '', evidence)), /no explanation/);
		assert.match(problem(lines('## Verdict', 'decline', '## Why leave it', evidence)), /no reason for declining/);
		assert.equal(parsed(lines(verdict, '## Empty', why, evidence)).text, why);
	});

	test('citations in fenced code under Evidence are ignored', () => {
		const answer = parsed(lines(verdict, why, '## Evidence', '```', 'fake.py:1-2', '```', '- a.py:4'));
		assert.deepEqual(answer.citations, [{ file: 'a.py', startLine: 4, endLine: 4 }]);
		assert.match(problem(lines(verdict, why, '## Evidence', '```', 'a.py:1', '```')), /"## Evidence"/);
	});

	test('a range without its end line is not a citation', () => {
		assert.match(problem(lines(verdict, why, '## Evidence', '- a.py:3-')), /"## Evidence"/);
		const answer = parsed(lines(verdict, why, '## Evidence', '- a.py:3-', '- b.py:5'));
		assert.deepEqual(answer.citations, [{ file: 'b.py', startLine: 5, endLine: 5 }]);
	});

	test('all missing required sections are named in one message', () => {
		const message = problem(verdict);
		assert.match(message, /no explanation/);
		assert.match(message, /"## Evidence"/);
		const everything = problem('Just prose.');
		assert.match(everything, /"## Verdict"/);
		assert.match(everything, /no explanation/);
		assert.match(everything, /"## Evidence"/);
	});

	test('a closing hash sequence is dropped only after whitespace', () => {
		const evidence = lines('## Evidence', '- a.py:1');
		assert.equal(parsed(lines(verdict, '## Why C#', 'Reason.', evidence)).text, lines('## Why C#', 'Reason.'));
		assert.equal(parsed(lines(verdict, '## Why ##', 'Reason.', evidence)).text, lines('## Why', 'Reason.'));
	});

	test('reserved headings match only as whole names; the verdict may follow a colon', () => {
		const answer = parsed(
			lines(
				verdict,
				'## Evidence: Existing risks',
				'Risky.',
				'## Uncertain about callers',
				'Maybe.',
				'## Evidence',
				'- a.py:1',
			),
		);
		assert.equal(
			answer.text,
			lines('## Evidence: Existing risks', 'Risky.', '', '## Uncertain about callers', 'Maybe.'),
		);
		assert.equal(answer.uncertainty, '');
		assert.equal(parsed(lines('## **Verdict:** decline', why, '## Evidence', '- a.py:1')).kind, 'decline');
	});

	test('headings outside fences move down one level', () => {
		assert.equal(
			demoteHeadings(lines('# One', '## Two', '```', '## code', '```', '###### Six', 'text #')),
			lines('## One', '### Two', '```', '## code', '```', '###### Six', 'text #'),
		);
	});

	test('the suggestion prompt nests the explanation sections under its Explanation heading', async () => {
		const markdown = lines(
			verdict,
			'## What it means here',
			'Debug output.',
			'## Evidence',
			'- service.py:4',
			'## Uncertain',
			'Callers.',
		);
		const explained = expectKind(await investigate([reply(markdown)]).outcome, 'explained');
		const { explanation } = explained;
		assert.ok(explanation.kind === 'conclusion');
		const prompt = buildSuggestionPrompt(finding, explanation, explained.evidence);
		assert.equal(prompt.version, SUGGESTION_PROMPT_VERSION);
		assert.match(prompt.user, /## Explanation\n### What it means here\nDebug output\.\nCited: /);
		assert.doesNotMatch(prompt.user, /^## What it means here/m);
	});
});

suite('markdown answer: second review fixes', () => {
	const head = lines('## Verdict', 'conclusion', '## Why', 'Reason.', '## Evidence');

	test('a list marker counts only when whitespace follows it', () => {
		const answer = parsed(lines(head, '-worker.py:3', '1.foo.py:4', '- a.py:5', '2. b.py:6'));
		assert.deepEqual(answer.citations, [
			{ file: '-worker.py', startLine: 3, endLine: 3 },
			{ file: '1.foo.py', startLine: 4, endLine: 4 },
			{ file: 'a.py', startLine: 5, endLine: 5 },
			{ file: 'b.py', startLine: 6, endLine: 6 },
		]);
	});

	test('a dangling dash after the start line is not a citation', () => {
		for (const dangling of ['- a.py:3 -', '- a.py:3 –', '- a.py:3 — ']) {
			assert.match(problem(lines(head, dangling)), /"## Evidence"/, dangling);
		}
		assert.deepEqual(parsed(lines(head, '- a.py:3 -', '- b.py:5')).citations, [
			{ file: 'b.py', startLine: 5, endLine: 5 },
		]);
	});

	test('citations inside indented or list-nested fences are ignored', () => {
		const answer = parsed(
			lines(head, '- ~~~python', '  fake.py:1', '  ~~~', '   ```', '   other.py:2', '   ```', '- a.py:4'),
		);
		assert.deepEqual(answer.citations, [{ file: 'a.py', startLine: 4, endLine: 4 }]);
	});

	test('an inline verdict counts only when it is a verdict value', () => {
		const answer = parsed(
			lines('## Verdict: Existing risks', 'Risky.', '## Verdict', 'decline', '## Evidence', '- a.py:1'),
		);
		assert.equal(answer.kind, 'decline');
		assert.equal(answer.text, lines('## Verdict: Existing risks', 'Risky.'));
		assert.equal(
			parsed(lines('## Verdict: Conclusion.', '## Why', 'R.', '## Evidence', '- a.py:1')).kind,
			'conclusion',
		);
	});

	test('punctuation right after the range is accepted', () => {
		const answer = parsed(lines(head, '- a.py:3-7.', '- b.py:2,', '- c.py:4;', '- d.py:5-6: the loop'));
		assert.deepEqual(answer.citations, [
			{ file: 'a.py', startLine: 3, endLine: 7 },
			{ file: 'b.py', startLine: 2, endLine: 2 },
			{ file: 'c.py', startLine: 4, endLine: 4 },
			{ file: 'd.py', startLine: 5, endLine: 6 },
		]);
	});

	test('a second citation on one Evidence line needs a repair', () => {
		for (const crowded of ['- a.py:3, b.py:9', '- `a.py:3`, `b.py:9-10`', '- a.py:3-7 and b.py:9.']) {
			assert.match(problem(lines(head, crowded)), /one citation; put each of these on its own line/, crowded);
		}
		assert.deepEqual(parsed(lines(head, '- a.py:3-7 the loop that prints')).citations, [
			{ file: 'a.py', startLine: 3, endLine: 7 },
		]);
	});
});
