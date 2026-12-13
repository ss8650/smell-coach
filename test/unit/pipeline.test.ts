import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { Finding, SmellDocumentation } from '../../src/domain';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';
import {
	buildJudgementPrompt,
	DEFAULT_RECIPE,
	EXPLANATION_SYSTEM_PROMPT,
	EMPTY_RECIPE,
	provenanceOf,
	EXPLANATION_PROMPT_VERSION,
	JUDGEMENT_PROMPT_VERSION,
	promptPath,
	promptVersionFor,
	V3F_ANALYZER,
	checkAnswer,
	parseMarkdownAnswer,
	runInvestigation,
	SCREENING_BUDGET,
	selectStrategy,
	type InvestigationBudget,
	type InvestigationInput,
	type InvestigationOutcome,
	type InvestigationStrategy,
	type JudgeReply,
	type ModelProfile,
	type StepRequest,
	type ToolResult,
	type CompletedStep,
} from '../../src/pipeline';
import { memoryTools, scriptedJudge, type ScriptedReply } from '../../src/pipeline/testing/memory';
import { CONVENTIONS_RECIPE, ruffRecipes } from '../../src/ruff/recipes';
import { RUFF_ID } from '../../src/ruff/smellTypes';

const folder = path.resolve('/work/project');
const service = path.join(folder, 'service.py');
const events = path.join(folder, 'events.py');

const FILES = {
	[service]: ['import events', '', 'def process(x):', '    print("processing", x)', '    return x * 2', ''].join('\n'),
	[events]: ['import logging', 'log = logging.getLogger("app")', '', 'def emit(msg):', '    log.debug(msg)', ''].join(
		'\n',
	),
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
	markdown: '# print (T201)\nChecks for `print` statements.',
};

const reekFinding: Finding = {
	...finding,
	id: 'r1',
	smellType: {
		...SAMPLE_SMELL_TYPES.T201,
		analyzer: 'reek',
		analyzerName: 'Reek',
		code: 'FeatureEnvy',
		name: 'Feature Envy',
	},
	message: 'process refers to x more than self',
};

// A made-up analyzer without the v3f prompt: its findings get judgement/v5.
const otherFinding: Finding = {
	...finding,
	id: 'o1',
	smellType: {
		...SAMPLE_SMELL_TYPES.T201,
		analyzer: 'example',
		analyzerName: 'Example',
		code: 'FeatureEnvy',
		name: 'Feature Envy',
	},
	message: 'process refers to x more than self',
};

const MODEL: ModelProfile = { id: 'scripted' };
const TOOL_USER: ModelProfile = { id: 'scripted-tools', mechanicsEvidence: 'test', modelSteps: 2 };

const answer = (kind: 'conclusion' | 'decline', file: string, startLine: number, endLine = startLine): JudgeReply => ({
	kind: 'answer',
	answer: {
		kind,
		text: 'Debug output; the project logs through events.log.',
		citations: [{ file, startLine, endLine }],
		uncertainty: '',
	},
});
const step = (request: StepRequest): JudgeReply => ({ kind: 'step', request });

function run(
	replies: readonly ScriptedReply[],
	options: {
		strategy?: InvestigationStrategy;
		model?: ModelProfile;
		tools?: ReturnType<typeof memoryTools>;
		budget?: Partial<InvestigationBudget>;
		signal?: AbortSignal;
		finding?: Finding;
		// null leaves the documentation out.
		documentation?: SmellDocumentation | null;
	} = {},
) {
	const judge = scriptedJudge(options.model ?? MODEL, replies);
	const tools = options.tools ?? memoryTools(FILES);
	const docs = options.documentation === undefined ? documentation : options.documentation;
	const input: InvestigationInput = {
		finding: options.finding ?? finding,
		...(docs === null ? {} : { documentation: docs }),
		strategy: options.strategy ?? { recipe: DEFAULT_RECIPE, modelSteps: 0 },
		tools,
		judge,
		budget: { ...SCREENING_BUDGET, ...options.budget },
		...(options.signal ? { signal: options.signal } : {}),
	};
	return { judge, tools, outcome: runInvestigation(input) };
}

function expectKind<K extends InvestigationOutcome['kind']>(
	outcome: InvestigationOutcome,
	kind: K,
): Extract<InvestigationOutcome, { kind: K }> {
	assert.equal(outcome.kind, kind, JSON.stringify(outcome, null, 1));
	return outcome as Extract<InvestigationOutcome, { kind: K }>;
}

suite('pipeline: code-directed (N = 0)', () => {
	test('the default recipe reads the enclosing scope, then one judgement explains', async () => {
		const { judge, outcome } = run([answer('conclusion', service, 4)]);
		const result = expectKind(await outcome, 'explained');
		assert.equal(result.explanation.kind, 'conclusion');
		assert.deepEqual(result.explanation.evidence, [{ file: service, startLine: 4, endLine: 4 }]);
		assert.equal(result.steps.length, 1);
		assert.equal(result.steps[0]?.status, 'succeeded');
		assert.equal(judge.requests.length, 1);
		assert.equal(judge.requests[0]?.stepsAllowed, 0);
		assert.match(judge.requests[0]?.prompt.user ?? '', /4: {5}print\("processing", x\)/);
		assert.equal(result.provenance.strategy, 'codeDirected');
	});

	test('a decline is a valid explanation, not a failure', async () => {
		const result = expectKind(await run([answer('decline', service, 3, 5)]).outcome, 'explained');
		assert.equal(result.explanation.kind, 'decline');
	});

	test('a citation outside the evidence shown gets one repair, then fails', async () => {
		const { judge, outcome } = run([answer('conclusion', events, 2), answer('conclusion', events, 2)]);
		const result = expectKind(await outcome, 'failed');
		assert.equal(result.reason, 'invalidAnswer');
		assert.match(result.detail, /not in the evidence shown/);
		assert.equal(result.formatRepairs, 1);
		assert.match(judge.requests[1]?.repair ?? '', /not in the evidence shown/);
	});

	test('a repaired answer is accepted', async () => {
		const result = expectKind(
			await run([{ kind: 'answer', answer: 'not json' }, answer('conclusion', service, 4)]).outcome,
			'explained',
		);
		assert.equal(result.formatRepairs, 1);
	});

	test('a decline without citations is invalid', async () => {
		const bare: JudgeReply = {
			kind: 'answer',
			answer: { kind: 'decline', text: 'Leave it.', citations: [], uncertainty: '' },
		};
		expectKind(await run([bare, bare]).outcome, 'failed');
	});

	test('asking for a step when none are allowed uses the repair', async () => {
		const { tools, outcome } = run([step({ kind: 'search', query: 'x' }), answer('conclusion', service, 4)]);
		expectKind(await outcome, 'explained');
		assert.equal(tools.calls.length, 1);
	});
});

suite('pipeline: incomplete and missing evidence', () => {
	test('a failed step is listed apart from the evidence and the investigation continues', async () => {
		const tools = memoryTools(FILES, {
			search: () => ({
				status: 'timeout',
				completeness: 'unknown',
				truncated: false,
				summary: 'Timed out',
				evidence: [],
			}),
		});
		const { judge, outcome } = run([answer('conclusion', service, 4)], {
			strategy: { recipe: CONVENTIONS_RECIPE, modelSteps: 0 },
			tools,
		});
		const result = expectKind(await outcome, 'explained');
		assert.deepEqual(
			result.steps.map((s) => [s.kind, s.status]),
			[
				['readRange', 'succeeded'],
				['listFiles', 'succeeded'],
				['search', 'failed'],
				['search', 'failed'],
			],
		);
		const [other = '', evidence = ''] = (judge.requests[0]?.prompt.user ?? '').split('### Additional context');
		assert.match(other, /^- search: could not run \(timeout\)$/m);
		assert.doesNotMatch(evidence, /Timed out/);
	});

	test('no evidence at all is a failed investigation and the model is never called', async () => {
		const tools = memoryTools({});
		const { judge, outcome } = run([], { tools });
		assert.equal(expectKind(await outcome, 'failed').reason, 'noEvidence');
		assert.equal(judge.requests.length, 0);
	});

	test('evidence beyond the budget is dropped and cannot be cited', async () => {
		const { outcome } = run([answer('conclusion', service, 4), answer('conclusion', service, 4)], {
			budget: { maxEvidenceChars: 10 },
		});
		const result = expectKind(await outcome, 'failed');
		assert.equal(result.reason, 'noEvidence');
	});
});

suite('pipeline: hybrid (N > 0)', () => {
	test('the model may choose steps after the recipe, and cite what they found', async () => {
		const { judge, outcome } = run(
			[step({ kind: 'readRange', file: events, startLine: 1, endLine: 2 }), answer('conclusion', events, 2)],
			{ strategy: { recipe: DEFAULT_RECIPE, modelSteps: 1 }, model: TOOL_USER },
		);
		const result = expectKind(await outcome, 'explained');
		assert.equal(result.provenance.strategy, 'hybrid');
		assert.deepEqual(
			judge.requests.map((r) => r.stepsAllowed),
			[1, 0],
		);
		assert.equal(result.steps.length, 2);
	});

	test('recipe steps count toward the tool budget but not toward N', async () => {
		const { judge, tools, outcome } = run([answer('conclusion', service, 4)], {
			strategy: { recipe: CONVENTIONS_RECIPE, modelSteps: 2 },
			model: TOOL_USER,
			budget: { maxToolCalls: 3 },
		});
		expectKind(await outcome, 'explained');
		assert.equal(tools.calls.length, 3);
		assert.equal(judge.requests[0]?.stepsAllowed, 0);
	});

	test('model-directed starts with no evidence and gathers its own', async () => {
		const { outcome } = run(
			[step({ kind: 'enclosingScope', file: service, line: 4 }), answer('conclusion', service, 4)],
			{
				strategy: { recipe: EMPTY_RECIPE, modelSteps: 2 },
				model: TOOL_USER,
			},
		);
		const result = expectKind(await outcome, 'explained');
		assert.equal(result.provenance.strategy, 'modelDirected');
	});
});

suite('pipeline: cancellation and deadline', () => {
	const hang = (_r: unknown, signal: AbortSignal) =>
		new Promise<JudgeReply>((_resolve, reject) => {
			signal.addEventListener('abort', () => {
				reject(new Error('aborted'));
			});
		});

	test('cancelling keeps completed steps and is not a failure', async () => {
		const controller = new AbortController();
		const { outcome } = run(
			[
				(r, signal) => {
					controller.abort();
					return hang(r, signal);
				},
			],
			{ signal: controller.signal },
		);
		const result = expectKind(await outcome, 'cancelled');
		assert.equal(result.steps.length, 1);
	});

	test('the deadline fails the investigation', async () => {
		const result = expectKind(await run([hang], { budget: { deadlineMs: 20 } }).outcome, 'failed');
		assert.equal(result.reason, 'deadline');
	});

	test('a tool that ignores its signal times out as a failed step', async () => {
		const tools = memoryTools(FILES, { search: () => new Promise(() => undefined) });
		const { outcome } = run([answer('conclusion', service, 4)], {
			strategy: { recipe: CONVENTIONS_RECIPE, modelSteps: 0 },
			tools,
			budget: { toolTimeoutMs: 10 },
		});
		const result = expectKind(await outcome, 'explained');
		assert.equal(result.steps.find((s) => s.kind === 'search')?.status, 'failed');
	});

	test('a judge error is a failed investigation', async () => {
		assert.equal(expectKind(await run([]).outcome, 'failed').reason, 'judgeError');
	});
});

suite('pipeline: strategy and provenance', () => {
	test('without mechanics evidence the model chooses no steps', () => {
		const strategy = selectStrategy('T201', ruffRecipes, { id: 'm', modelSteps: 4 });
		assert.equal(strategy.modelSteps, 0);
		assert.equal(strategy.recipe, CONVENTIONS_RECIPE);
	});

	test('with mechanics evidence N is the model profile', () => {
		assert.equal(selectStrategy('T201', ruffRecipes, TOOL_USER).modelSteps, 2);
	});

	test('smell types without a recipe use the default recipe', () => {
		assert.equal(selectStrategy('PLR5501', ruffRecipes, MODEL).recipe, DEFAULT_RECIPE);
	});
});

suite('ruff recipes: T201', () => {
	test("reads the print site, finds the project's logger, searches for its uses and reads around a call", async () => {
		const { tools, judge, outcome } = run([answer('conclusion', events, 2)], {
			strategy: { recipe: CONVENTIONS_RECIPE, modelSteps: 0 },
		});
		expectKind(await outcome, 'explained');
		assert.deepEqual(tools.calls, [
			{ kind: 'enclosingScope', file: service, line: 4 },
			{ kind: 'listFiles', glob: '**/{README,Readme,readme}*' },
			{ kind: 'search', query: 'getLogger' },
			{ kind: 'search', query: 'log.' },
			{ kind: 'readRange', file: events, startLine: 2, endLine: 8 },
		]);
		assert.match(judge.requests[0]?.prompt.user ?? '', /2: log = logging\.getLogger\("app"\)/);
	});
});

suite('explanation prompt (explanation/v3f)', () => {
	const done = (request: StepRequest, result: Partial<ToolResult>): CompletedStep => ({
		origin: 'recipe',
		request,
		result: { status: 'ok', completeness: 'complete', truncated: false, summary: '', evidence: [], ...result },
	});
	const scope = done(
		{ kind: 'enclosingScope', file: service, line: 4 },
		{
			summary: 'service.py:3-5 (process)',
			evidence: [{ file: service, startLine: 3, endLine: 5, text: FILES[service].split('\n').slice(2, 5).join('\n') }],
		},
	);
	const lookup = done(
		{ kind: 'definition', file: service, line: 4, symbol: 'emit' },
		{ status: 'noProvider', completeness: 'unknown', summary: 'No language provider for "emit"' },
	);
	const search = done(
		{ kind: 'search', query: 'log.' },
		{ summary: '1 match', evidence: [{ file: events, startLine: 5, endLine: 5, text: '    log.debug(msg)' }] },
	);
	const around = done(
		{ kind: 'readRange', file: events, startLine: 4, endLine: 5 },
		{
			summary: 'events.py:4-5',
			evidence: [{ file: events, startLine: 4, endLine: 5, text: 'def emit(msg):\n    log.debug(msg)' }],
		},
	);
	const prompt = (steps: CompletedStep[], stepsAllowed = 0) => {
		const built = buildJudgementPrompt(finding, undefined, steps, stepsAllowed);
		assert.ok(built, 'a Ruff finding needs no documentation');
		return built;
	};

	// The SHA-256 of system-ruff-v3f.txt as frozen for the
	// evaluation. The evaluation sent the file with
	// trimEnd(), which drops only its final newline, so the embedded text plus
	// that newline must hash to the frozen file's hash.
	const FROZEN_V3F_SHA256 = '17001d6c0a8b9fdcd0fc9fa9d2c6d40f036325c039b468144d4eb0f24e9c1633';

	test('the system prompt is the evaluated v3f text, byte for byte', () => {
		const { system } = prompt([scope]);
		assert.equal(system, EXPLANATION_SYSTEM_PROMPT);
		assert.equal(system, system.trimEnd());
		assert.equal(createHash('sha256').update(`${system}\n`, 'utf8').digest('hex'), FROZEN_V3F_SHA256);
	});

	test('carries its version and asks for Markdown', () => {
		const built = prompt([scope]);
		assert.equal(built.version, EXPLANATION_PROMPT_VERSION);
		assert.equal(EXPLANATION_PROMPT_VERSION, 'explanation/v3f');
		assert.equal(built.answerFormat, 'markdown');
	});

	test('the finding, then the flagged code, then the additional context with provenance', () => {
		const { user } = prompt([scope, search, around]);
		assert.equal(
			user,
			[
				'### Finding\nT201 (print) at service.py:4\n`print` found',
				'### Flagged code\nservice.py:3-5\n3: def process(x):\n4:     print("processing", x)\n5:     return x * 2',
				[
					'### Additional context',
					'events.py:5-5 (search for "log.")\n5:     log.debug(msg)',
					'',
					'events.py:4-5 (around a match for "log.")\n4: def emit(msg):\n5:     log.debug(msg)',
				].join('\n'),
			].join('\n\n'),
		);
	});

	test('sends no documentation and no step labels', () => {
		const { system, user } = prompt([scope, lookup, search]);
		assert.doesNotMatch(user, /Documentation|Checks for `print`|## Evidence/);
		assert.doesNotMatch(user, /### (search|readRange|enclosingScope|definition):/);
		assert.doesNotMatch(system + user, /investigation step/);
	});

	test('a lookup that could not run is listed before the additional context, not inside it', () => {
		const { user } = prompt([scope, lookup, around]);
		const [before = '', context = ''] = user.split('### Additional context\n');
		assert.match(before, /\n\n### Steps that showed no source\n- definition: could not run \(noProvider\)\n\n$/);
		assert.doesNotMatch(context, /No language provider|incomplete/);
		assert.match(context, /^events\.py:4-5 \(reference\)\n4: def emit\(msg\)/);
	});

	test('an empty search and a listing are results, listed without a warning', () => {
		const { user } = prompt([
			scope,
			done({ kind: 'search', query: 'logger.' }, { status: 'empty', summary: '0 matches for "logger."' }),
			done({ kind: 'listFiles', glob: '*.md' }, { summary: '1 file match *.md: README.md' }),
		]);
		assert.match(
			user,
			/\n### Steps that showed no source\n- search: 0 matches for "logger\."\n- listFiles: 1 file match \*\.md: README\.md$/,
		);
	});

	test('evidence that may not be all there is is marked partial, and part-shown lines too', () => {
		const truncated = done(
			{ kind: 'search', query: 'log' },
			{
				completeness: 'partial',
				truncated: true,
				summary: '40 matches',
				evidence: [{ file: events, startLine: 2, endLine: 2, text: 'x', cutLastLine: true }],
			},
		);
		const { user } = prompt([scope, truncated]);
		assert.match(
			user,
			/\nevents\.py:2-2 \(search for "log"; partial: completeness partial, truncated\)\n2: x \[partial line\]/,
		);
	});

	test('without an enclosing scope first, every span is additional context', () => {
		const { user } = prompt([around]);
		assert.doesNotMatch(user, /Flagged code/);
		assert.match(user, /### Additional context\nevents\.py:4-5 \(reference\)/);
	});

	test('provenance names what found a span, never why', () => {
		const readme = path.join(folder, 'README.md');
		const { user } = prompt([
			scope,
			done(
				{ kind: 'search', query: 'def emit(' },
				{ evidence: [{ file: events, startLine: 4, endLine: 4, text: 'def emit(msg):' }] },
			),
			done(
				{ kind: 'enclosingScope', file: events, line: 4 },
				{ evidence: [{ file: events, startLine: 4, endLine: 5, text: 'a\nb' }] },
			),
			done(
				{ kind: 'enclosingScope', file: events, line: 5, scope: 'class' },
				{ evidence: [{ file: events, startLine: 1, endLine: 1, text: 'c' }] },
			),
			done(
				{ kind: 'readRange', file: readme, startLine: 1, endLine: 1 },
				{ evidence: [{ file: readme, startLine: 1, endLine: 1, text: '# app' }] },
			),
			done(
				{ kind: 'readRange', file: service, startLine: 1, endLine: 2 },
				{ evidence: [{ file: service, startLine: 1, endLine: 2, text: 'import events\n' }] },
			),
		]);
		for (const label of [
			'events.py:4-4 (search for "def emit(")',
			'events.py:4-5 (definition of emit)',
			'events.py:1-1 (enclosing class)',
			'README.md:1-1 (nearest README)',
			'service.py:1-2 (reference)',
		]) {
			assert.ok(user.includes(`\n${label}\n`), label);
		}
	});

	test('a scope read around the finding below the first step is the enclosing scope', () => {
		const { user } = prompt([
			done({ kind: 'listFiles', glob: '*.md' }, { summary: 'none' }),
			done(
				{ kind: 'enclosingScope', file: service, line: 4 },
				{ evidence: [{ file: service, startLine: 3, endLine: 5, text: 'a\nb\nc' }] },
			),
			done(
				{ kind: 'readRange', file: service, startLine: 2, endLine: 4 },
				{ evidence: [{ file: service, startLine: 2, endLine: 4, text: 'a\nb\nc' }] },
			),
		]);
		assert.match(user, /\nservice\.py:3-5 \(enclosing scope\)\n/);
		assert.match(user, /\nservice\.py:2-4 \(lines above the finding\)\n/);
	});

	test('a file outside the workspace folder keeps its path', () => {
		const outside = path.resolve('/elsewhere/lib.py');
		const { user } = prompt([
			scope,
			done({ kind: 'search', query: 'x' }, { evidence: [{ file: outside, startLine: 1, endLine: 1, text: 'x' }] }),
		]);
		assert.ok(user.includes(`\n${outside}:1-1 (search for "x")\n`));
	});

	test('a model that may choose steps is told how many', () => {
		assert.doesNotMatch(prompt([scope]).user, /more investigation step/);
		assert.match(
			prompt([scope], 2).user,
			/\n\nYou may request up to 2 more investigation step\(s\) before answering\.$/,
		);
	});
});

suite('judgement prompt (judgement/v5): findings of analyzers without the v3f prompt', () => {
	const done = (request: StepRequest, result: Partial<ToolResult>): CompletedStep => ({
		origin: 'recipe',
		request,
		result: { status: 'ok', completeness: 'complete', truncated: false, summary: '', evidence: [], ...result },
	});
	const lookup = done(
		{ kind: 'definition', file: service, line: 4, symbol: 'emit' },
		{ status: 'noProvider', completeness: 'unknown', summary: 'No language provider for "emit"' },
	);
	const recovered = done(
		{ kind: 'readRange', file: events, startLine: 4, endLine: 5 },
		{
			summary: 'events.py:4-5',
			evidence: [{ file: events, startLine: 4, endLine: 5, text: 'def emit(msg):\n    log.debug(msg)' }],
		},
	);
	const prompt = (steps: CompletedStep[]) => {
		const built = buildJudgementPrompt(otherFinding, documentation, steps, 0);
		assert.ok(built);
		return built;
	};

	test('sends the documentation and step-labelled evidence, not the v3f prompt', () => {
		const { system, user } = prompt([recovered]);
		assert.notEqual(system, EXPLANATION_SYSTEM_PROMPT);
		assert.match(system, /^You explain one code smell finding using only the evidence provided\./);
		assert.match(user, /^## Finding\nFeatureEnvy \(Feature Envy\) at /);
		assert.ok(user.includes(`## Documentation (Ruff 0.17.6)\n${documentation.markdown}`));
		assert.doesNotMatch(user, /### Flagged code|### Additional context/);
	});

	test('carries its version', () => {
		assert.equal(prompt([recovered]).version, JUDGEMENT_PROMPT_VERSION);
		assert.equal(JUDGEMENT_PROMPT_VERSION, 'judgement/v5');
	});

	test('a lookup that could not run is listed before the evidence, not inside it', () => {
		const { user } = prompt([lookup, recovered]);
		const [before = '', evidence = ''] = user.split('## Evidence\n');
		const other = before.split('## Steps that showed no source\n')[1];
		assert.match(evidence, /### readRange: events\.py:4-5\n.*:4-5\n4: def emit\(msg\)/);
		assert.doesNotMatch(evidence, /No language provider|incomplete/);
		assert.equal(other, '- definition: could not run (noProvider)\n\n');
	});

	test('an empty search and a listing are results, listed without a warning', () => {
		const { user } = prompt([
			recovered,
			done({ kind: 'search', query: 'logger.' }, { status: 'empty', summary: '0 matches for "logger."' }),
			done({ kind: 'listFiles', glob: '*.md' }, { summary: '1 file match *.md: README.md' }),
		]);
		assert.match(
			user,
			/\n- search: 0 matches for "logger\."\n- listFiles: 1 file match \*\.md: README\.md\n\n## Evidence\n/,
		);
	});

	test('evidence that may not be all there is is marked partial', () => {
		const truncated = done(
			{ kind: 'search', query: 'log' },
			{
				completeness: 'partial',
				truncated: true,
				summary: '40 matches',
				evidence: [{ file: events, startLine: 2, endLine: 2, text: 'x', cutLastLine: true }],
			},
		);
		const { user } = prompt([truncated]);
		assert.match(user, /### search: 40 matches \[partial: completeness partial, truncated\]/);
		assert.match(user, /2: x \[partial line\]/);
	});

	test('without steps that showed no source there is no such section', () => {
		assert.doesNotMatch(prompt([recovered]).user, /showed no source/);
	});
});

suite('explanation prompt per analyzer', () => {
	test('the v3f analyzer is the Ruff adapter', () => {
		assert.equal(V3F_ANALYZER, RUFF_ID);
		assert.equal(finding.smellType.analyzer, RUFF_ID);
	});

	test('a Ruff finding is explained with explanation/v3f and needs no documentation', async () => {
		const { judge, outcome } = run([answer('conclusion', service, 4)], { documentation: null });
		const result = expectKind(await outcome, 'explained');
		assert.equal(result.provenance.promptVersion, EXPLANATION_PROMPT_VERSION);
		assert.equal(judge.requests[0]?.prompt.version, EXPLANATION_PROMPT_VERSION);
		assert.equal(judge.requests[0]?.prompt.system, EXPLANATION_SYSTEM_PROMPT);
	});

	test('documentation given for a Ruff finding is not sent', async () => {
		const { judge, outcome } = run([answer('conclusion', service, 4)]);
		expectKind(await outcome, 'explained');
		assert.doesNotMatch(judge.requests[0]?.prompt.user ?? '', /Checks for `print`|Documentation/);
	});

	test('a Reek finding gets explanation/v3f reworded for Reek and Ruby, without documentation', async () => {
		const { judge, outcome } = run([answer('conclusion', service, 4)], {
			finding: reekFinding,
			documentation: null,
		});
		const result = expectKind(await outcome, 'explained');
		assert.equal(result.provenance.promptVersion, EXPLANATION_PROMPT_VERSION);
		const prompt = judge.requests[0]?.prompt;
		assert.ok(prompt);
		assert.equal(prompt.version, 'explanation/v3f');
		assert.equal(prompt.answerFormat, 'markdown');
		assert.notEqual(prompt.system, EXPLANATION_SYSTEM_PROMPT);
		assert.match(prompt.system, /^Explain one Reek finding to a Ruby developer /);
		assert.match(prompt.system, /`- example\.rb:12-15`/);
		assert.doesNotMatch(prompt.system, /Ruff|Python|example\.py/);
		assert.equal(
			prompt.system,
			EXPLANATION_SYSTEM_PROMPT.replaceAll('Ruff', 'Reek')
				.replaceAll('Python', 'Ruby')
				.replaceAll('example.py', 'example.rb'),
		);
		assert.match(prompt.user, /### Flagged code/);
	});

	test('documentation given for a Reek finding is not sent', async () => {
		const { judge, outcome } = run([answer('conclusion', service, 4)], { finding: reekFinding });
		expectKind(await outcome, 'explained');
		assert.doesNotMatch(judge.requests[0]?.prompt.user ?? '', /Checks for `print`|Documentation/);
	});

	test('a finding of an analyzer without the v3f prompt gets judgement/v5 with its documentation', async () => {
		const { judge, outcome } = run([answer('conclusion', service, 4)], { finding: otherFinding });
		const result = expectKind(await outcome, 'explained');
		assert.equal(result.provenance.promptVersion, JUDGEMENT_PROMPT_VERSION);
		const prompt = judge.requests[0]?.prompt;
		assert.ok(prompt);
		assert.equal(prompt.version, 'judgement/v5');
		assert.notEqual(prompt.system, EXPLANATION_SYSTEM_PROMPT);
		assert.match(prompt.user, /\n## Documentation \(Ruff 0\.17\.6\)\n# print \(T201\)/);
		assert.match(prompt.user, /\n## Evidence\n### enclosingScope: /);
	});

	test('a finding of an analyzer without the v3f prompt and without documentation fails before any step or model call', async () => {
		const { judge, tools, outcome } = run([answer('conclusion', service, 4)], {
			finding: otherFinding,
			documentation: null,
		});
		const result = expectKind(await outcome, 'failed');
		assert.equal(result.reason, 'judgeError');
		assert.match(result.detail, /No Example documentation/);
		assert.equal(tools.calls.length, 0);
		assert.equal(judge.requests.length, 0);
	});

	test('the prompt version per analyzer', () => {
		assert.equal(promptVersionFor(finding), 'explanation/v3f');
		assert.equal(promptVersionFor(reekFinding), 'explanation/v3f');
		assert.equal(promptVersionFor(otherFinding), 'judgement/v5');
	});
});

suite('explanation prompt: how paths are shown', () => {
	test('relative to the workspace folder, with forward slashes', () => {
		assert.equal(promptPath('/work/app/pkg/lib.py', '/work/app', path.posix), 'pkg/lib.py');
		assert.equal(promptPath('C:\\Work\\App\\pkg\\lib.py', 'C:\\Work\\App', path.win32), 'pkg/lib.py');
	});

	test('absolute when the label would not resolve back to the same path (Windows case)', () => {
		assert.equal(promptPath('C:\\work\\App\\lib.py', 'C:\\Work\\App', path.win32), 'C:\\work\\App\\lib.py');
		assert.equal(promptPath('c:\\Work\\App\\lib.py', 'C:\\Work\\App', path.win32), 'c:\\Work\\App\\lib.py');
	});

	test('absolute outside the workspace folder', () => {
		assert.equal(promptPath('/elsewhere/lib.py', '/work/app', path.posix), '/elsewhere/lib.py');
		assert.equal(promptPath('D:\\lib.py', 'C:\\Work\\App', path.win32), 'D:\\lib.py');
	});

	test('absolute when the answer reader would not read the label back whole', () => {
		assert.equal(promptPath('/work/app/ report.py', '/work/app', path.posix), '/work/app/ report.py');
		assert.equal(promptPath('/work/app/report.py ', '/work/app', path.posix), '/work/app/report.py ');
		assert.equal(promptPath('/work/app/my report.py', '/work/app', path.posix), 'my report.py');
	});

	test('every label the prompt shows is cited back to the span it labels', () => {
		const spaced = path.join(folder, ' report.py');
		const plain = path.join(folder, 'report.py');
		const outside = path.resolve('/elsewhere/lib.py');
		const spans = [
			{ file: service, startLine: 3, endLine: 5, text: 'a\nb\nc' },
			{ file: spaced, startLine: 1, endLine: 1, text: 'x' },
			{ file: plain, startLine: 1, endLine: 1, text: 'y' },
			{ file: outside, startLine: 2, endLine: 2, text: 'z' },
		];
		const steps: CompletedStep[] = spans.map((span, index) => ({
			origin: 'recipe',
			request:
				index === 0 ? { kind: 'enclosingScope', file: service, line: 4 } : { kind: 'search', query: `q${index}` },
			result: { status: 'ok', completeness: 'complete', truncated: false, summary: '', evidence: [span] },
		}));
		const user = buildJudgementPrompt(finding, undefined, steps, 0)?.user ?? '';
		const labels = spans.map((span) => `${promptPath(span.file, folder)}:${span.startLine}-${span.endLine}`);
		assert.deepEqual(labels, ['service.py:3-5', `${spaced}:1-1`, 'report.py:1-1', `${outside}:2-2`]);
		for (const label of labels) {
			assert.ok(user.includes(`\n${label}`), label);
		}
		const read = parseMarkdownAnswer(
			['## Verdict', 'conclusion', '## Why', 'Because.', '## Evidence', ...labels.map((label) => `- ${label}`)].join(
				'\n',
			),
		);
		assert.ok(read.ok, read.ok ? '' : read.problem);
		const provenance = provenanceOf({ recipe: DEFAULT_RECIPE, modelSteps: 0 }, MODEL, EXPLANATION_PROMPT_VERSION);
		const check = checkAnswer(read.answer, finding, spans, provenance);
		assert.ok(check.ok, check.ok ? '' : check.problem);
		assert.deepEqual(
			check.explanation.evidence.map((reference) => reference.file),
			spans.map((span) => span.file),
		);
	});
});
