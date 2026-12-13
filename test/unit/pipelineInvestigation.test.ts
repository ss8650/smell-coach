import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type {
	Finding,
	InvestigationProgress,
	InvestigationRequest,
	InvestigationResult,
	SmellDocumentation,
	SnapshotService,
	SuggestionBasis,
	SuggestionOutcome,
} from '../../src/domain';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';
import {
	API_KEY_ENV,
	API_KEY_SECRET,
	apiKeyFrom,
	providerJudges,
	resolveProvider,
	type ResolvedProvider,
} from '../../src/investigation/judges';
import {
	createPipelineInvestigation,
	PIPELINE_PRODUCER,
	type PipelineInvestigationDeps,
} from '../../src/investigation/pipelineInvestigation';
import {
	SCREENING_BUDGET,
	type Judge,
	type JudgeReply,
	type ModelProfile,
	type StepRequest,
	type ToolSurface,
} from '../../src/pipeline';
import { memoryTools, scriptedJudge, type ScriptedReply } from '../../src/pipeline/testing/memory';
import { ruffRecipes } from '../../src/ruff/recipes';
import { contentHash, SourceSnapshots } from '../../src/snapshots';

// Offline only: the in-memory tool surface and a scripted judge, or a fake
// fetch for the judge factory. No request leaves the process.

const folder = path.resolve('/work/project');
const service = path.join(folder, 'service.py');
const events = path.join(folder, 'events.py');

const ORIGINAL: Readonly<Record<string, string>> = {
	[service]: ['import events', '', 'def process(x):', '    print("processing", x)', '    return x * 2', ''].join('\n'),
	[events]: ['import logging', 'log = logging.getLogger("app")', '', 'def emit(msg):', '    log.debug(msg)', ''].join(
		'\n',
	),
};
const original = (file: string): string => ORIGINAL[file] ?? '';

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

const MODEL: ModelProfile = { id: 'scripted' };
const TOOL_USER: ModelProfile = { id: 'scripted-tools', mechanicsEvidence: 'test', modelSteps: 1 };

const conclusion = (file: string, startLine: number): JudgeReply => ({
	kind: 'answer',
	answer: {
		kind: 'conclusion',
		text: 'Debug output; the project logs through events.log.',
		citations: [{ file, startLine, endLine: startLine }],
		uncertainty: '',
	},
});
const decline: JudgeReply = {
	kind: 'answer',
	answer: {
		kind: 'decline',
		text: 'This is a CLI; printing is its output.',
		citations: [{ file: service, startLine: 4, endLine: 4 }],
		uncertainty: '',
	},
};
const LOGGED = '    events.emit(f"processing {x}")';
const logEdit: JudgeReply = {
	kind: 'answer',
	answer: {
		kind: 'edits',
		reason: 'Log through the project logger instead.',
		edits: [{ file: service, startLine: 4, endLine: 4, replacement: LOGGED }],
	},
};

interface SetupOptions extends Partial<PipelineInvestigationDeps> {
	readonly profile?: ModelProfile;
}

// Each judge the service creates gets the next script; the last one repeats.
function setup(scripts: readonly (readonly ScriptedReply[])[], options: SetupOptions = {}) {
	const files: Record<string, string> = { ...ORIGINAL };
	const tools = memoryTools(files);
	const snapshots = new SourceSnapshots((file) => {
		if (!Object.hasOwn(files, file)) return Promise.reject(new Error(`${file} not found`));
		const content = files[file] ?? '';
		return Promise.resolve({ content, saved: Buffer.from(content), dirty: false });
	});
	const judges: ReturnType<typeof scriptedJudge>[] = [];
	const folders: string[] = [];
	const { profile = MODEL, ...overrides } = options;
	const investigation = createPipelineInvestigation({
		toolsFor: (workspaceFolder) => {
			folders.push(workspaceFolder);
			return tools;
		},
		createJudge: () => {
			const judge = scriptedJudge(profile, scripts[Math.min(judges.length, scripts.length - 1)] ?? []);
			judges.push(judge);
			return Promise.resolve(judge);
		},
		model: () => profile,
		recipesFor: () => ruffRecipes,
		snapshots,
		readText: (file) => Promise.resolve(files[file] ?? ''),
		...overrides,
	});
	const progress: InvestigationProgress[] = [];
	const edit = (file: string, text: string) => {
		files[file] = text;
		snapshots.invalidate(file);
	};
	const request = async (
		operation: 'explain' | 'suggest',
		extra: { id?: string; finding?: Finding; basedOn?: SuggestionBasis } = {},
	): Promise<InvestigationRequest> => {
		const target = extra.finding ?? finding;
		const dependencies = await snapshots.capture([target.file]);
		const base = { id: extra.id ?? 'r1', finding: target, documentation, dependencies };
		return operation === 'explain'
			? { ...base, operation }
			: { ...base, operation, ...(extra.basedOn ? { basedOn: extra.basedOn } : {}) };
	};
	const run = async (req?: InvestigationRequest, signal = new AbortController().signal) =>
		investigation.run(req ?? (await request('explain')), signal, (value) => progress.push(value));
	return { investigation, tools, judges, folders, progress, run, request, snapshots, edit, files };
}

function expectKind<K extends InvestigationResult['kind']>(
	result: InvestigationResult,
	kind: K,
): Extract<InvestigationResult, { kind: K }> {
	assert.equal(result.kind, kind, JSON.stringify(result, null, 1));
	return result as Extract<InvestigationResult, { kind: K }>;
}

function expectOutcome<K extends SuggestionOutcome['kind']>(
	result: InvestigationResult & { kind: 'suggestion' },
	kind: K,
): Extract<SuggestionOutcome, { kind: K }> {
	assert.equal(result.outcome.kind, kind, JSON.stringify(result.outcome, null, 1));
	return result.outcome as Extract<SuggestionOutcome, { kind: K }>;
}

suite('pipeline investigation: explain', () => {
	test('an explanation carries the request id, steps, provenance and a basis', async () => {
		const { run, investigation, folders, request } = setup([[conclusion(service, 4)]]);
		const req = await request('explain');
		const result = expectKind(await run(req), 'explained');
		assert.equal(investigation.producer, PIPELINE_PRODUCER);
		assert.equal(result.requestId, 'r1');
		assert.equal(result.explanation.kind, 'conclusion');
		assert.ok(result.steps.length > 0);
		assert.deepEqual(folders, [folder]);
		assert.equal(result.provenance.strategy, 'codeDirected');
		assert.equal(result.provenance.model, 'scripted');
		assert.deepEqual(result.provenance, investigation.provenanceFor(req));
		assert.ok(result.basis);
		assert.equal(result.basis.explanation, result.explanation);
		assert.ok(result.basis.evidence.length > 0);
	});

	test('the model call is shown as a step after the recipe steps', async () => {
		const { run, progress } = setup([[conclusion(service, 4)]]);
		const result = expectKind(await run(), 'explained');
		const last = result.steps.at(-1);
		assert.equal(last?.kind, 'other');
		assert.equal(last.target, 'scripted');
		assert.equal(last.status, 'succeeded');
		assert.ok(progress.some((p) => p.steps.at(-1)?.kind === 'other' && p.steps.at(-1)?.status === 'running'));
		assert.ok(progress.every((p) => p.requestId === 'r1'));
		assert.deepEqual(progress.at(-1)?.steps, result.steps);
	});

	test('the dependencies are snapshots of the source and every evidence file', async () => {
		const { run, snapshots, edit } = setup([[conclusion(events, 2)]]);
		const result = expectKind(await run(), 'explained');
		const files = result.dependencies.files.map((snapshot) => snapshot.file).sort();
		assert.deepEqual(files, [events, service].sort());
		assert.equal(result.basis?.dependencies, result.dependencies);
		assert.equal(await snapshots.isCurrent(result.dependencies), true);
		// An edit to evidence that is not the selected source outdates it.
		edit(events, `${original(events)}# changed\n`);
		assert.equal(await snapshots.isCurrent(result.dependencies), false);
	});

	test("the strategy uses the adapter's recipe for the finding's smell type", async () => {
		const { run, tools } = setup([[conclusion(events, 2)]]);
		const result = expectKind(await run(), 'explained');
		assert.equal(result.provenance.recipe, 'ruff/conventions');
		assert.ok(tools.calls.some((call) => call.kind === 'search'));
	});

	test('a smell type without a recipe uses the default recipe', async () => {
		const other: Finding = { ...finding, smellType: { ...finding.smellType, code: 'X999' } };
		const { run, request } = setup([[conclusion(service, 4)]]);
		const result = expectKind(await run(await request('explain', { finding: other })), 'explained');
		assert.equal(result.provenance.recipe, 'default');
	});

	test('a model with mechanics evidence gets model-chosen steps', async () => {
		const search: StepRequest = { kind: 'search', query: 'log.debug' };
		const { run, judges } = setup([[{ kind: 'step', request: search }, conclusion(events, 5)]], {
			profile: TOOL_USER,
		});
		const result = expectKind(await run(), 'explained');
		assert.equal(result.provenance.strategy, 'hybrid');
		assert.equal(result.provenance.modelSteps, 1);
		assert.ok((judges[0]?.requests[0]?.stepsAllowed ?? 0) > 0);
	});

	test('a decline has no basis', async () => {
		const result = expectKind(await setup([[decline]]).run(), 'explained');
		assert.equal(result.explanation.kind, 'decline');
		assert.equal(result.basis, undefined);
	});

	test('a fresh judge per investigation', async () => {
		const { run, judges, request } = setup([[conclusion(service, 4)]]);
		await run(await request('explain', { id: 'a' }));
		await run(await request('explain', { id: 'b' }));
		assert.equal(judges.length, 2);
		assert.notEqual(judges[0], judges[1]);
	});

	test('an invalid answer after repair is a failed investigation with its reason', async () => {
		const bad: JudgeReply = { kind: 'answer', answer: 'not json' };
		const result = expectKind(await setup([[bad, bad]]).run(), 'failed');
		assert.equal(result.reason, 'invalidAnswer');
	});

	test('a judge error is a failed investigation, not a rejection', async () => {
		const result = expectKind(await setup([[]]).run(), 'failed');
		assert.equal(result.reason, 'judgeError');
		assert.match(result.detail, /Script exhausted/);
	});

	test('a judge that cannot be created fails with its message, with no steps run', async () => {
		const { run, tools } = setup([], {
			createJudge: () => Promise.reject(new Error('No API key is set.')),
		});
		const result = expectKind(await run(), 'failed');
		assert.equal(result.reason, 'judgeError');
		assert.equal(result.detail, 'No API key is set.');
		assert.deepEqual(tools.calls, []);
	});
});

suite('pipeline investigation: suggest change', () => {
	async function explained(s: ReturnType<typeof setup>) {
		return expectKind(await s.run(await s.request('explain', { id: 'e' })), 'explained');
	}

	test('builds on a current basis with one model call, and maps edits to the whole file', async () => {
		const s = setup([[conclusion(service, 4)], [logEdit]]);
		const { basis } = await explained(s);
		assert.ok(basis);
		const req = await s.request('suggest', { basedOn: basis });
		const result = expectKind(await s.run(req), 'suggestion');
		assert.equal(s.judges.length, 2);
		const { change } = expectOutcome(result, 'suggested');
		const [edit] = change.edits;
		assert.equal(change.edits.length, 1);
		assert.equal(edit.file, service);
		assert.equal(edit.originalHash, contentHash(original(service)));
		assert.equal(edit.replacement, original(service).replace('    print("processing", x)', LOGGED));
		assert.deepEqual(edit.checks, []);
		assert.deepEqual(change.evidence, basis.explanation.evidence);
		assert.equal(result.provenance.basedOn, basis.explanation.provenance);
		assert.deepEqual(result.provenance, s.investigation.provenanceFor(req));
		// The basis's snapshots cover the source and evidence the edit rests on.
		assert.ok(result.dependencies.files.some((snapshot) => snapshot.file === service));
		assert.equal(await s.snapshots.isCurrent(result.dependencies), true);
	});

	test('without a basis it explains first, then suggests', async () => {
		const s = setup([[conclusion(service, 4)], [logEdit]]);
		const result = expectKind(await s.run(await s.request('suggest')), 'suggestion');
		assert.equal(result.outcome.kind, 'suggested');
		assert.equal(s.judges.length, 2);
		assert.ok(result.steps.some((step) => step.kind !== 'other'));
	});

	test('a basis whose evidence changed is not used: the code is investigated again', async () => {
		const s = setup([[conclusion(service, 4)], [conclusion(service, 4)], [logEdit]]);
		const { basis } = await explained(s);
		assert.ok(basis);
		s.edit(events, `${original(events)}# changed\n`);
		const result = expectKind(await s.run(await s.request('suggest', { basedOn: basis })), 'suggestion');
		assert.equal(result.outcome.kind, 'suggested');
		assert.equal(s.judges.length, 3);
		assert.equal(await s.snapshots.isCurrent(result.dependencies), true);
	});

	test('an edit to the source during the model call fails it rather than offer a stale change', async () => {
		const s = setup([[conclusion(service, 4)]]);
		const { basis } = await explained(s);
		assert.ok(basis);
		const editing: ScriptedReply = () => {
			s.edit(service, original(service).replace('return x * 2', 'return x * 3'));
			return Promise.resolve(logEdit);
		};
		const investigation = createPipelineInvestigation({
			toolsFor: () => s.tools,
			createJudge: () => Promise.resolve(scriptedJudge(MODEL, [editing])),
			model: () => MODEL,
			recipesFor: () => ruffRecipes,
			snapshots: s.snapshots,
			readText: (file) => Promise.resolve(s.files[file] ?? ''),
		});
		const req = await s.request('suggest', { basedOn: basis });
		const result = expectKind(await investigation.run(req, new AbortController().signal, () => undefined), 'failed');
		assert.equal(result.reason, 'invalidAnswer');
		assert.match(result.detail, /service\.py changed/);
	});

	test('complexity rules reach suggestion generation', async () => {
		for (const code of ['C901', 'PLR0911', 'PLR0912', 'PLR0915']) {
			const complex: Finding = {
				...finding,
				smellType: { ...SAMPLE_SMELL_TYPES.C901, code },
				message: '`process` needs simplification',
			};
			const s = setup([[conclusion(service, 4)], [logEdit]]);
			const result = expectKind(await s.run(await s.request('suggest', { finding: complex })), 'suggestion');
			assert.equal(result.outcome.kind, 'suggested', code);
			assert.equal(s.judges.length, 2, code);
			assert.ok(s.tools.calls.length > 0, code);
		}
	});

	test('a decline gets no change, without a suggestion call', async () => {
		const s = setup([[decline], [logEdit]]);
		const result = expectKind(await s.run(await s.request('suggest')), 'suggestion');
		assert.equal(s.judges.length, 1);
		assert.deepEqual(expectOutcome(result, 'noChange').evidence, [{ file: service, startLine: 4, endLine: 4 }]);
	});

	test('the model judging no change is a no-change result', async () => {
		const none: JudgeReply = { kind: 'answer', answer: { kind: 'none', reason: 'Printing is the output here.' } };
		const s = setup([[conclusion(service, 4)], [none]]);
		const result = expectKind(await s.run(await s.request('suggest')), 'suggestion');
		assert.equal(result.outcome.kind, 'noChange');
	});
});

suite('pipeline investigation: cancellation', () => {
	test('an already cancelled signal runs nothing', async () => {
		const { run, tools, judges, request } = setup([[conclusion(service, 4)]]);
		const controller = new AbortController();
		controller.abort();
		expectKind(await run(await request('explain'), controller.signal), 'cancelled');
		assert.equal(judges.length, 0);
		assert.deepEqual(tools.calls, []);
	});

	test('cancelling during judgement keeps the completed steps', async () => {
		const controller = new AbortController();
		const hang: ScriptedReply = (_request, signal) =>
			new Promise<JudgeReply>((_resolve, reject) => {
				controller.abort();
				signal.addEventListener('abort', () => {
					reject(new Error('aborted'));
				});
			});
		const { run, request } = setup([[hang]]);
		const result = expectKind(await run(await request('explain'), controller.signal), 'cancelled');
		const toolSteps = result.steps.filter((step) => step.kind !== 'other');
		assert.ok(toolSteps.length > 0);
		assert.ok(toolSteps.every((step) => step.status === 'succeeded'));
		assert.equal(result.provenance.recipe, 'ruff/conventions');
	});

	test('cancelling while the judge is being created is cancelled, not failed', async () => {
		const controller = new AbortController();
		const { run, request } = setup([], {
			createJudge: () => {
				controller.abort();
				return Promise.reject(new Error('aborted'));
			},
		});
		expectKind(await run(await request('explain'), controller.signal), 'cancelled');
	});

	test('a judge factory that ignores cancellation does not hold the run past it', async () => {
		const controller = new AbortController();
		const { run, request } = setup([], {
			createJudge: () => {
				setTimeout(() => {
					controller.abort();
				}, 5);
				return new Promise<Judge>(() => undefined);
			},
		});
		expectKind(await run(await request('explain'), controller.signal), 'cancelled');
	});

	test('the deadline covers judge creation', async () => {
		const { run } = setup([], {
			budget: { ...SCREENING_BUDGET, deadlineMs: 20 },
			createJudge: () => new Promise<Judge>(() => undefined),
		});
		const result = expectKind(await run(), 'failed');
		assert.equal(result.reason, 'deadline');
		assert.deepEqual(result.steps, []);
	});
});

suite('pipeline investigation: evidence and its snapshots', () => {
	// Tools that run `after` once a step returns evidence from `file`.
	const touching = (s: ReturnType<typeof setup>, file: string, after: () => void): ToolSurface => ({
		run: async (request, signal) => {
			const result = await s.tools.run(request, signal);
			if (result.evidence.some((span) => span.file === file)) after();
			return result;
		},
	});

	test('a file found by a search and changed before its capture fails, and the model never sees it', async () => {
		let edited = false;
		const s = setup([[conclusion(events, 2)]], {
			toolsFor: () =>
				touching(s, events, () => {
					if (edited) return;
					edited = true;
					// Changed after the search read it, before the snapshot: the
					// line it found is not what the snapshot has.
					s.files[events] = original(events).replace('getLogger("app")', 'getLogger("other")');
				}),
		});
		const result = expectKind(await s.run(), 'failed');
		assert.equal(result.reason, 'noEvidence');
		assert.match(result.detail, /events\.py changed while it was being read/);
		assert.equal(s.judges[0]?.requests.length ?? 0, 0);
	});

	test('a named file changed between its capture and the read fails', async () => {
		// service.py is captured with the request; the tool then reads a newer text.
		const s = setup([[conclusion(service, 4)]], {
			toolsFor: () => ({
				run: (request, signal) => {
					s.files[service] = original(service).replace('return x * 2', 'return x * 3');
					return s.tools.run(request, signal);
				},
			}),
		});
		const result = expectKind(await s.run(), 'failed');
		assert.equal(result.reason, 'noEvidence');
		assert.match(result.detail, /service\.py changed/);
	});

	test('a file whose snapshot cannot be captured fails the investigation, rather than drop the dependency', async () => {
		const s = setup([[conclusion(events, 2)]]);
		const snapshots: SnapshotService = {
			onDidInvalidate: s.snapshots.onDidInvalidate,
			isCurrent: (set) => s.snapshots.isCurrent(set),
			capture: (files) =>
				files.includes(events) ? Promise.reject(new Error('disk on fire')) : s.snapshots.capture(files),
			dispose: () => undefined,
		};
		const broken = setup([[conclusion(events, 2)]], { snapshots });
		const result = expectKind(await broken.run(), 'failed');
		assert.equal(result.reason, 'noEvidence');
		assert.match(result.detail, /events\.py couldn't be snapshotted: disk on fire/);
		assert.equal(broken.judges[0]?.requests.length ?? 0, 0);
	});

	test('evidence from outside the workspace folder fails the investigation', async () => {
		const outside = path.resolve('/elsewhere/other.py');
		const s = setup([[conclusion(service, 4)]], {
			toolsFor: () => ({
				run: () =>
					Promise.resolve({
						status: 'ok',
						completeness: 'complete',
						truncated: false,
						summary: 'one line',
						evidence: [{ file: outside, startLine: 1, endLine: 1, text: 'x = 1' }],
					}),
			}),
		});
		const result = expectKind(await s.run(), 'failed');
		assert.match(result.detail, /outside the workspace folder/);
	});

	test('a cut last line only needs to start the line it cuts', async () => {
		const s = setup([[conclusion(service, 3)]], {
			toolsFor: () => ({
				run: () =>
					Promise.resolve({
						status: 'ok',
						completeness: 'complete',
						truncated: true,
						summary: 'a preview',
						evidence: [
							{ file: service, startLine: 3, endLine: 3, text: 'def process(x):' },
							{ file: service, startLine: 4, endLine: 4, text: '    print(', cutLastLine: true },
						],
					}),
			}),
		});
		expectKind(await s.run(), 'explained');
	});

	test('a leading byte order mark and CRLF line ends are not a change', async () => {
		const s = setup([[conclusion(service, 1)]], {
			toolsFor: () => ({
				run: () =>
					Promise.resolve({
						status: 'ok',
						completeness: 'complete',
						truncated: false,
						summary: 'the head',
						// Shown with the mark, as a raw read would; the lines LF-joined.
						evidence: [{ file: service, startLine: 1, endLine: 2, text: '\uFEFFimport events\n' }],
					}),
			}),
		});
		s.edit(service, `\uFEFF${original(service).replaceAll('\n', '\r\n')}`);
		expectKind(await s.run(), 'explained');
	});

	test('a span that does not read as the file does fails', async () => {
		const s = setup([[conclusion(service, 3)]], {
			toolsFor: () => ({
				run: () =>
					Promise.resolve({
						status: 'ok',
						completeness: 'complete',
						truncated: false,
						summary: 'a stale line',
						evidence: [{ file: service, startLine: 5, endLine: 5, text: '    return x * 3' }],
					}),
			}),
		});
		const result = expectKind(await s.run(), 'failed');
		assert.match(result.detail, /service\.py changed/);
	});

	test('a model setting changed after provenanceFor() fails rather than file the answer under another model', async () => {
		const s = setup([[conclusion(service, 4)]], {
			model: () => MODEL,
			createJudge: () => Promise.resolve(scriptedJudge({ id: 'other' }, [conclusion(service, 4)])),
		});
		const result = expectKind(await s.run(), 'failed');
		assert.equal(result.reason, 'judgeError');
		assert.match(result.detail, /model settings changed/);
	});
});

suite('pipeline investigation: provider settings and judges', () => {
	const KEY = 'sk-test-0123456789';
	const local = resolveProvider({ provider: 'local', baseUrl: '', model: '' });
	const hosted = resolveProvider({ provider: 'hosted', baseUrl: '', model: '' });
	const notJson = () =>
		Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'not json' } }] }), { status: 200 }));

	function fakeFetch(respond: () => Promise<Response> = notJson) {
		const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
		const fetch = ((input: string | URL | Request, init?: RequestInit) => {
			calls.push({
				url: input instanceof Request ? input.url : input.toString(),
				headers: { ...(init?.headers as Record<string, string>) },
				body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>,
			});
			return respond();
		}) as typeof globalThis.fetch;
		return { fetch, calls };
	}

	test('only OpenAI reasoning models get max_completion_tokens', () => {
		const field = (model: string) =>
			resolveProvider({ provider: 'hosted', baseUrl: '', model }).options.maxTokensField ?? 'max_tokens';
		for (const model of ['gpt-6-luna', 'gpt-5-mini', 'o3-mini']) {
			assert.strictEqual(field(model), 'max_completion_tokens', model);
		}
		for (const model of ['gpt-4o-mini', 'llama-3.1-70b', 'mistral-large', 'claude-compatible']) {
			assert.notStrictEqual(field(model), 'max_completion_tokens', model);
		}
	});

	async function judgeOnce(judge: Judge): Promise<void> {
		await judge.judge(
			{ prompt: { version: 'v', system: 's', user: 'u', answerFormat: 'json' }, stepsAllowed: 0 },
			new AbortController().signal,
		);
	}

	const create = (provider: ResolvedProvider, key: string | undefined, fetch: typeof globalThis.fetch) =>
		providerJudges(
			() => provider,
			() => Promise.resolve(key),
			fetch,
		)(new AbortController().signal);

	async function problemOf(provider: ResolvedProvider, respond: () => Promise<Response>): Promise<string> {
		const judge = await create(provider, KEY, fakeFetch(respond).fetch);
		try {
			await judgeOnce(judge);
		} catch (error) {
			return (error as Error).message;
		}
		throw new Error('expected the judge to fail');
	}

	test('the presets: local qwen2.5-coder:3b on Ollama, hosted gpt-6-luna on OpenAI', () => {
		assert.equal(local.baseUrl, 'http://127.0.0.1:11434/v1');
		assert.equal(local.model, 'qwen2.5-coder:3b');
		assert.equal(local.profile.id, 'ollama:qwen2.5-coder:3b@http://127.0.0.1:11434/v1');
		assert.equal(local.needsKey, false);
		assert.equal(hosted.baseUrl, 'https://api.openai.com/v1');
		assert.equal(hosted.model, 'gpt-6-luna');
		assert.equal(hosted.needsKey, true);
		assert.equal(hosted.options.maxTokensField, 'max_completion_tokens');
		const custom = resolveProvider({
			provider: 'local',
			baseUrl: ' http://box:11434/v1/ ',
			model: ' qwen2.5-coder:7b ',
		});
		assert.equal(custom.baseUrl, 'http://box:11434/v1');
		assert.equal(custom.model, 'qwen2.5-coder:7b');
	});

	test('the endpoint is part of the model identity, normalized and without credentials', () => {
		const at = (baseUrl: string) => resolveProvider({ provider: 'local', baseUrl, model: '' }).profile.id;
		assert.notEqual(at('http://box:11434/v1'), local.profile.id);
		assert.equal(at('HTTP://Box:11434/v1/'), 'ollama:qwen2.5-coder:3b@http://box:11434/v1');
		assert.equal(at('http://127.0.0.1:11434/v1'), local.profile.id);
		const secret = at('https://user:hunter2@proxy.example/v1?token=abc');
		assert.equal(secret, 'ollama:qwen2.5-coder:3b@https://proxy.example/v1');
		const hostedElsewhere = resolveProvider({ provider: 'hosted', baseUrl: 'https://proxy.example/v1', model: '' });
		assert.notEqual(hostedElsewhere.profile.id, hosted.profile.id);
	});

	test('a different base URL gives a different provenance, so cached results are not reused', async () => {
		let baseUrl = 'http://127.0.0.1:11434/v1';
		const { investigation, request } = setup([[conclusion(service, 4)]], {
			model: () => resolveProvider({ provider: 'local', baseUrl, model: '' }).profile,
		});
		const req = await request('explain');
		const before = JSON.stringify(investigation.provenanceFor(req));
		baseUrl = 'http://box:11434/v1';
		assert.notEqual(JSON.stringify(investigation.provenanceFor(req)), before);
	});

	test('local sends no key, even when one is stored, with the request options of the evaluation', async () => {
		const { fetch, calls } = fakeFetch();
		await judgeOnce(await create(local, KEY, fetch));
		assert.equal(calls[0]?.url, 'http://127.0.0.1:11434/v1/chat/completions');
		assert.equal(calls[0].headers.Authorization, undefined);
		assert.equal(calls[0].body.model, 'qwen2.5-coder:3b');
		assert.equal(calls[0].body.temperature, 0);
	});

	test('hosted sends the key as a bearer token, and a fresh judge each time', async () => {
		const { fetch, calls } = fakeFetch();
		const factory = providerJudges(
			() => hosted,
			() => Promise.resolve(KEY),
			fetch,
		);
		const signal = new AbortController().signal;
		const first = await factory(signal);
		assert.notEqual(first, await factory(signal));
		assert.equal(first.model.id, 'openai:gpt-6-luna@https://api.openai.com/v1');
		await judgeOnce(first);
		assert.equal(calls[0]?.headers.Authorization, `Bearer ${KEY}`);
		assert.equal(calls[0].body.temperature, undefined);
	});

	test('hosted without a key says how to set one, and sends nothing', async () => {
		const { fetch, calls } = fakeFetch();
		await assert.rejects(create(hosted, undefined, fetch), /SmellCoach: Set API Key/);
		await assert.rejects(create(hosted, '  ', fetch), /SmellCoach: Set API Key/);
		assert.equal(calls.length, 0);
	});

	test('an unreachable Ollama says to start it and pull the model', async () => {
		const message = await problemOf(local, () => Promise.reject(new TypeError('fetch failed')));
		assert.match(message, /Ollama isn't reachable at http:\/\/127\.0\.0\.1:11434\/v1/);
		assert.match(message, /ollama pull qwen2\.5-coder:3b/);
	});

	test('a model Ollama lacks says to pull it', async () => {
		const body = JSON.stringify({ error: { message: 'model "qwen2.5-coder:3b" not found, try pulling it first' } });
		const message = await problemOf(local, () => Promise.resolve(new Response(body, { status: 404 })));
		assert.match(message, /doesn't have qwen2\.5-coder:3b\. Run `ollama pull qwen2\.5-coder:3b`/);
	});

	test('a refused key says to set a valid one, and the key never appears', async () => {
		const echo = JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } });
		const refused = await problemOf(hosted, () => Promise.resolve(new Response(echo, { status: 401 })));
		assert.match(refused, /refused the API key \(HTTP 401\)/);
		assert.ok(!refused.includes(KEY));
		const other = await problemOf(hosted, () => Promise.resolve(new Response(echo, { status: 500 })));
		assert.ok(!other.includes(KEY));
		assert.match(other, /\[redacted\]/);
	});

	test('an unreachable hosted provider names the URL', async () => {
		const message = await problemOf(hosted, () => Promise.reject(new TypeError('fetch failed')));
		assert.match(message, /provider at https:\/\/api\.openai\.com\/v1 isn't reachable/);
	});

	test('the key comes from secret storage first, then the environment when given', async () => {
		const stored = new Map<string, string>();
		const secrets = { get: (key: string) => Promise.resolve(stored.get(key)) };
		const env = { [API_KEY_ENV]: 'from-env' };
		assert.equal(await apiKeyFrom(secrets, env)(), 'from-env');
		assert.equal(await apiKeyFrom(secrets)(), undefined);
		stored.set(API_KEY_SECRET, 'from-secrets');
		assert.equal(await apiKeyFrom(secrets, env)(), 'from-secrets');
	});
});
