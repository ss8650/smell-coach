import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { Finding, SmellDocumentation } from '../../src/domain';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';
import {
	EXPLANATION_PROMPT_VERSION,
	DEFAULT_RECIPE,
	runInvestigation,
	runSuggestion,
	SCREENING_BUDGET,
	SUGGESTION_PROMPT_VERSION,
	checkAnswer,
	checkProposal,
	toSuggestedChange,
	type EvidenceSpan,
	type ExplainedOutcome,
	type JudgeReply,
	type ModelProfile,
	type Provenance,
	type RecipeSource,
	type SuggestionCallOutcome,
} from '../../src/pipeline';
import { memoryTools, scriptedJudge, type ScriptedReply } from '../../src/pipeline/testing/memory';

const folder = path.resolve('/work/project');
const service = path.join(folder, 'service.py');
const events = path.join(folder, 'events.py');

const SERVICE = ['import events', '', 'def process(x):', '    print("processing", x)', '    return x * 2', ''].join(
	'\n',
);
const FILES = { [service]: SERVICE, [events]: 'import logging\n' };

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

const MODEL: ModelProfile = { id: 'scripted' };
const PROVENANCE: Provenance = {
	strategy: 'codeDirected',
	recipe: DEFAULT_RECIPE.id,
	recipeVersion: DEFAULT_RECIPE.version,
	model: MODEL.id,
	modelSteps: 0,
	promptVersion: EXPLANATION_PROMPT_VERSION,
};

const explanationReply = (kind: 'conclusion' | 'decline'): JudgeReply => ({
	kind: 'answer',
	answer: {
		kind,
		text: 'Debug output left in a library function.',
		citations: [{ file: service, startLine: 4, endLine: 4 }],
		uncertainty: '',
	},
});

// A real investigation (default recipe, N = 0) so the evidence is what the
// pipeline actually showed: service.py:3-6.
async function explained(kind: 'conclusion' | 'decline' = 'conclusion'): Promise<ExplainedOutcome> {
	const outcome = await runInvestigation({
		finding,
		documentation,
		strategy: { recipe: DEFAULT_RECIPE, modelSteps: 0 },
		tools: memoryTools(FILES),
		judge: scriptedJudge(MODEL, [explanationReply(kind)]),
		budget: SCREENING_BUDGET,
	});
	assert.equal(outcome.kind, 'explained');
	return outcome;
}

const edits = (...list: { file: string; startLine: number; endLine: number; replacement: string }[]): JudgeReply => ({
	kind: 'answer',
	answer: { kind: 'edits', reason: 'Log through the project logger instead.', edits: list },
});
const LOG_EDIT = { file: service, startLine: 4, endLine: 4, replacement: '    events.emit(f"processing {x}")' };

async function suggest(
	replies: readonly ScriptedReply[],
	options: { signal?: AbortSignal; deadlineMs?: number; from?: ExplainedOutcome; recipes?: RecipeSource } = {},
) {
	const judge = scriptedJudge({ id: 'suggester' }, replies);
	const outcome = await runSuggestion({
		explained: options.from ?? (await explained()),
		judge,
		deadlineMs: options.deadlineMs ?? 10_000,
		...(options.signal ? { signal: options.signal } : {}),
		...(options.recipes ? { recipes: options.recipes } : {}),
	});
	return { judge, outcome };
}

function expectKind<K extends SuggestionCallOutcome['kind']>(
	outcome: SuggestionCallOutcome,
	kind: K,
): Extract<SuggestionCallOutcome, { kind: K }> {
	assert.equal(outcome.kind, kind, JSON.stringify(outcome, null, 1));
	return outcome as Extract<SuggestionCallOutcome, { kind: K }>;
}

suite('suggested change: one judgement over the explanation evidence', () => {
	test('refuses a replacement that lost all indentation and takes any other indentation as written', () => {
		for (const indent of ['    ', '\t\t']) {
			const evidence = [{ file: service, startLine: 4, endLine: 4, text: `${indent}old()` }];
			const check = (replacement: string) =>
				checkProposal(
					(edits({ ...LOG_EDIT, replacement }) as Extract<JudgeReply, { kind: 'answer' }>).answer,
					evidence,
				);
			for (const replacement of ['emit()', '\nif ready:\n  emit()\n', 'log("""a\nb\n""")']) {
				const refused = check(replacement);
				assert.ok(!refused.ok && refused.problem.includes('column 0'), replacement);
			}
			for (const replacement of [
				`${indent.slice(1)}emit()`,
				`${indent}emit()`,
				`${indent}${indent}emit()`,
				'',
				' \n',
			]) {
				const kept = check(replacement);
				assert.ok(kept.ok && kept.kind === 'edits', replacement);
				assert.equal(kept.edits[0]?.replacement, replacement);
			}
		}
	});

	test('a smell type the recipes withhold is not offered, and the model is never called', async () => {
		const recipes: RecipeSource = { recipeFor: () => undefined, suggestionWithheld: () => 'Needs a refactor.' };
		const { judge, outcome } = await suggest([edits(LOG_EDIT)], { recipes });
		assert.equal(expectKind(outcome, 'notOffered').detail, 'Needs a refactor.');
		assert.equal(judge.requests.length, 0);
	});

	test('accepts workspace absolute answer paths as relative evidence paths and rejects outside paths', () => {
		const evidence = [{ file: 'service.py', startLine: 4, endLine: 4, text: '    old()' }];
		for (const file of [service, path.join(folder, 'sub', '..', 'service.py')]) {
			const proposal = checkProposal(
				(edits({ ...LOG_EDIT, file }) as Extract<JudgeReply, { kind: 'answer' }>).answer,
				evidence,
				folder,
			);
			assert.ok(proposal.ok && proposal.kind === 'edits');
			assert.equal(proposal.edits[0]?.file, 'service.py');
			const answer = {
				kind: 'conclusion',
				text: 't',
				uncertainty: '',
				citations: [{ file, startLine: 4, endLine: 4 }],
			};
			const explanation = checkAnswer(answer, finding, evidence, PROVENANCE);
			assert.ok(explanation.ok);
			assert.equal(explanation.explanation.evidence[0]?.file, 'service.py');
		}
		for (const file of [path.resolve('/elsewhere/service.py'), path.resolve(`${folder}-other/service.py`)]) {
			assert.ok(
				!checkProposal(
					(edits({ ...LOG_EDIT, file }) as Extract<JudgeReply, { kind: 'answer' }>).answer,
					evidence,
					folder,
				).ok,
			);
			assert.ok(
				!checkAnswer(
					{ kind: 'conclusion', text: 't', uncertainty: '', citations: [{ file, startLine: 4, endLine: 4 }] },
					finding,
					evidence,
					PROVENANCE,
				).ok,
			);
		}
	});

	test('accepts relative answer paths inside absolute evidence paths', () => {
		const evidence = [{ file: service, startLine: 2, endLine: 6, text: 'a\nb\nc\nd\n    old()' }];
		const citation = { file: 'service.py', startLine: 3, endLine: 5 };
		const explanation = checkAnswer(
			{ kind: 'conclusion', text: 't', uncertainty: '', citations: [citation] },
			finding,
			evidence,
			PROVENANCE,
		);
		assert.ok(explanation.ok);
		assert.equal(explanation.explanation.evidence[0]?.file, service);
		const proposal = checkProposal(
			(edits({ ...LOG_EDIT, file: 'service.py' }) as Extract<JudgeReply, { kind: 'answer' }>).answer,
			evidence,
			folder,
		);
		assert.ok(proposal.ok && proposal.kind === 'edits');
		assert.equal(proposal.edits[0]?.file, service);
	});

	test('the investigation exposes the evidence it showed', async () => {
		const outcome = await explained();
		assert.deepEqual(
			outcome.evidence.map((s) => [s.file, s.startLine, s.endLine]),
			[[service, 3, 6]],
		);
	});

	test('a conclusion gets line edits inside the evidence, with its own provenance', async () => {
		const { judge, outcome } = await suggest([edits(LOG_EDIT)]);
		const result = expectKind(outcome, 'suggested');
		assert.deepEqual(result.edits, [{ ...LOG_EDIT, original: '    print("processing", x)' }]);
		assert.equal(result.formatRepairs, 0);
		assert.equal(judge.requests.length, 1);
		const request = judge.requests[0];
		assert.ok(request);
		assert.equal(request.stepsAllowed, 0);
		assert.equal(request.prompt.version, SUGGESTION_PROMPT_VERSION);
		assert.match(request.prompt.user, /Debug output left in a library function\./);
		assert.match(request.prompt.user, /4: {5}print\("processing", x\)/);
		assert.equal(result.provenance.promptVersion, SUGGESTION_PROMPT_VERSION);
		assert.equal(result.provenance.model, 'suggester');
		assert.equal(result.provenance.basedOn.promptVersion, EXPLANATION_PROMPT_VERSION);
		assert.equal(result.provenance.basedOn.model, 'scripted');
		assert.equal(result.provenance.recipe, DEFAULT_RECIPE.id);
	});

	test('"none" is a valid no-change result', async () => {
		const { outcome } = await suggest([{ kind: 'answer', answer: { kind: 'none', reason: 'A CLI entry point.' } }]);
		assert.equal(expectKind(outcome, 'noChange').reason, 'A CLI entry point.');
	});

	test('a decline is never offered a suggestion and the model is not called', async () => {
		const { judge, outcome } = await suggest([edits(LOG_EDIT)], { from: await explained('decline') });
		expectKind(outcome, 'notOffered');
		assert.equal(judge.requests.length, 0);
	});

	test('an edit outside the evidence shown gets one repair, then fails', async () => {
		const outside = { file: events, startLine: 1, endLine: 1, replacement: 'import logging as log' };
		const { judge, outcome } = await suggest([edits(outside), edits({ ...LOG_EDIT, startLine: 1, endLine: 1 })]);
		const result = expectKind(outcome, 'failed');
		assert.equal(result.reason, 'invalidAnswer');
		assert.match(result.detail, /service\.py:1-1 is not in the evidence shown/);
		assert.equal(result.formatRepairs, 1);
		assert.match(judge.requests[1]?.repair ?? '', /events\.py:1-1 is not in the evidence shown/);
	});

	test('a repaired answer is accepted', async () => {
		const { outcome } = await suggest([{ kind: 'answer', answer: 'not json' }, edits(LOG_EDIT)]);
		assert.equal(expectKind(outcome, 'suggested').formatRepairs, 1);
	});

	test('malformed, no-op and overlapping edits are invalid', async () => {
		const cases: [JudgeReply, RegExp][] = [
			[edits({ ...LOG_EDIT, startLine: 5, endLine: 4 }), /not a valid line range/],
			[edits({ ...LOG_EDIT, replacement: '    print("processing", x)' }), /changes nothing/],
			[edits(LOG_EDIT, { ...LOG_EDIT, startLine: 3, endLine: 4 }), /overlaps/],
			[{ kind: 'answer', answer: { kind: 'edits', reason: 'x', edits: [] } }, /at least one edit/],
			[{ kind: 'step', request: { kind: 'search', query: 'print' } }, /No investigation steps/],
		];
		for (const [reply, problem] of cases) {
			const result = expectKind((await suggest([reply, reply])).outcome, 'failed');
			assert.match(result.detail, problem);
		}
	});

	test('a judge error is a failed suggestion', async () => {
		const { outcome } = await suggest([() => Promise.reject(new Error('provider down'))]);
		const result = expectKind(outcome, 'failed');
		assert.equal(result.reason, 'judgeError');
		assert.equal(result.detail, 'provider down');
	});
});

suite('suggested change: cancellation and deadline', () => {
	const hang = (_r: unknown, signal: AbortSignal) =>
		new Promise<JudgeReply>((_resolve, reject) => {
			signal.addEventListener('abort', () => {
				reject(new Error('aborted'));
			});
		});
	const ignore = () => new Promise<JudgeReply>(() => undefined);

	test('cancelling during the call is cancelled, not failed', async () => {
		const controller = new AbortController();
		const { outcome } = await suggest(
			[
				(r, signal) => {
					controller.abort();
					return hang(r, signal);
				},
			],
			{ signal: controller.signal },
		);
		expectKind(outcome, 'cancelled');
	});

	test('already cancelled makes no call', async () => {
		const controller = new AbortController();
		controller.abort();
		const { judge, outcome } = await suggest([edits(LOG_EDIT)], { signal: controller.signal });
		expectKind(outcome, 'cancelled');
		assert.equal(judge.requests.length, 0);
	});

	test('a judge that ignores its signal fails at the deadline', async () => {
		const { outcome } = await suggest([ignore], { deadlineMs: 20 });
		assert.equal(expectKind(outcome, 'failed').reason, 'deadline');
	});
});

suite('suggested change: mapping to the domain SuggestedChange', () => {
	const suggested = async (...list: Parameters<typeof edits>) =>
		expectKind((await suggest([edits(...list)])).outcome, 'suggested');

	test('line edits become a whole-file replacement with the current hash', async () => {
		const outcome = await suggested(LOG_EDIT, { file: service, startLine: 5, endLine: 5, replacement: '' });
		const mapped = toSuggestedChange(outcome, () => ({ text: SERVICE, hash: 'h1' }));
		assert.ok(mapped.ok);
		assert.deepEqual(mapped.change.edits, [
			{
				file: service,
				originalHash: 'h1',
				replacement: ['import events', '', 'def process(x):', '    events.emit(f"processing {x}")', ''].join('\n'),
				checks: [],
			},
		]);
		assert.equal(mapped.change.reason, 'Log through the project logger instead.');
		assert.equal(mapped.change.finding, finding);
		// It rests on the explanation's citations and records its own provenance.
		assert.deepEqual(mapped.change.evidence, [{ file: service, startLine: 4, endLine: 4 }]);
		assert.equal(mapped.change.provenance.basedOn?.promptVersion, EXPLANATION_PROMPT_VERSION);
	});

	test('a range that changed since it was shown is stale', async () => {
		const outcome = await suggested(LOG_EDIT);
		const changed = SERVICE.replace('processing', 'working');
		const mapped = toSuggestedChange(outcome, () => ({ text: changed, hash: 'h2' }));
		assert.deepEqual(mapped, { ok: false, problem: `${service}:4-4 changed since it was shown.` });
	});

	test('a CRLF file maps like the LF one it was shown as, and keeps its CRLF line endings', async () => {
		const outcome = await suggested(LOG_EDIT, { file: service, startLine: 5, endLine: 5, replacement: '' });
		const mapped = toSuggestedChange(outcome, () => ({ text: SERVICE.replace(/\n/g, '\r\n'), hash: 'h3' }));
		assert.ok(mapped.ok, JSON.stringify(mapped));
		assert.equal(
			mapped.change.edits[0]?.replacement,
			['import events', '', 'def process(x):', '    events.emit(f"processing {x}")', ''].join('\r\n'),
		);
	});
});

suite('suggested change: mapping keeps the end of the file', () => {
	test('deleting the last line of a file without a final newline adds none', async () => {
		const text = 'import events\n\ndef process(x):\n    print("processing", x)\n    return x * 2';
		const outcome = expectKind(
			(await suggest([edits({ file: service, startLine: 5, endLine: 5, replacement: '' })])).outcome,
			'suggested',
		);
		const mapped = toSuggestedChange(outcome, () => ({ text, hash: 'h' }));
		assert.ok(mapped.ok, JSON.stringify(mapped));
		assert.equal(mapped.change.edits[0]?.replacement, 'import events\n\ndef process(x):\n    print("processing", x)');
	});
});

suite('suggested change: lines shown only in part', () => {
	const long = `    print("${'x'.repeat(300)}")`;
	const cut: EvidenceSpan = { file: service, startLine: 4, endLine: 4, text: long.slice(0, 200), cutLastLine: true };
	const window: EvidenceSpan = {
		file: service,
		startLine: 3,
		endLine: 4,
		text: `def process(x):\n${long.slice(0, 100)}`,
		cutLastLine: true,
	};

	test('a citation of a line shown only in part is refused; the whole lines before it may be cited', () => {
		const answer = (startLine: number, endLine: number) => ({
			kind: 'conclusion',
			text: 't',
			uncertainty: '',
			citations: [{ file: service, startLine, endLine }],
		});
		const refused = checkAnswer(answer(4, 4), finding, [cut], PROVENANCE);
		assert.ok(!refused.ok);
		assert.match(refused.problem, /shown only in part/);
		assert.ok(!checkAnswer(answer(3, 4), finding, [window], PROVENANCE).ok);
		assert.ok(checkAnswer(answer(3, 3), finding, [window], PROVENANCE).ok);
	});

	test('an edit of a line shown only in part is refused', () => {
		const edit = (startLine: number, endLine: number) => ({
			kind: 'edits',
			reason: 'r',
			edits: [{ file: service, startLine, endLine, replacement: 'pass' }],
		});
		const refused = checkProposal(edit(4, 4), [cut]);
		assert.ok(!refused.ok);
		assert.match(refused.problem, /shown only in part/);
		assert.ok(!checkProposal(edit(3, 4), [window]).ok);
		assert.ok(checkProposal(edit(3, 3), [window]).ok);
	});

	test('suggestion checks the same complete copy it shows when a range was gathered twice', async () => {
		const basis = await explained();
		const whole = { file: service, startLine: 4, endLine: 4, text: long };
		const otherCut = { ...cut, startLine: 5, endLine: 5, text: '    return' };
		const { judge, outcome } = await suggest([edits({ ...LOG_EDIT, file: 'service.py' })], {
			from: { ...basis, evidence: [cut, whole, otherCut] },
		});
		const prompt = judge.requests[0]?.prompt.user ?? '';
		assert.ok(prompt.includes(`4: ${long}`));
		assert.doesNotMatch(prompt, /4: .*\[partial line\]/);
		assert.match(prompt, /5: {5}return \[partial line\]/);
		assert.equal(expectKind(outcome, 'suggested').edits[0]?.original, long);
	});
});
