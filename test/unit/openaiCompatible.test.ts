import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { Finding, SmellDocumentation } from '../../src/domain';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';
import {
	DEFAULT_RECIPE,
	runInvestigation,
	SCREENING_BUDGET,
	type JudgementRequest,
	type ModelProfile,
} from '../../src/pipeline';
import { memoryTools } from '../../src/pipeline/testing/memory';
import {
	createOpenAICompatibleJudge,
	decodeAnswer,
	STEP_TOOLS,
	type OpenAICompatibleConfig,
} from '../../src/providers/openaiCompatible';

// Offline only: every response below is handwritten in the Chat Completions
// shape; no request leaves the process.

interface Sent {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly body: {
		model: string;
		messages: { role: string; content: string | null; tool_calls?: unknown[]; tool_call_id?: string }[];
		tools?: unknown[];
		temperature?: number;
		seed?: number;
		[key: string]: unknown;
	};
}

type Responder = (sent: Sent, signal: AbortSignal) => Promise<Response> | Response;

function fakeFetch(responders: readonly Responder[]) {
	const sent: Sent[] = [];
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const entry: Sent = {
			url: input instanceof Request ? input.url : input.toString(),
			headers: init?.headers as Record<string, string>,
			body: JSON.parse(init?.body as string) as Sent['body'],
		};
		const responder = responders.at(sent.length);
		sent.push(entry);
		if (!responder) {
			throw new Error('No response scripted');
		}
		return responder(entry, init?.signal ?? new AbortController().signal);
	}) as typeof globalThis.fetch;
	return { fetch, sent };
}

const chat = (message: Record<string, unknown>, status = 200): Responder => {
	return () =>
		new Response(JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, message, finish_reason: 'stop' }] }), {
			status,
			headers: { 'Content-Type': 'application/json' },
		});
};
const text = (content: string) => chat({ role: 'assistant', content });
const toolCall = (name: string, args: unknown, id = 'call_1') =>
	chat({
		role: 'assistant',
		content: null,
		tool_calls: [
			{ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } },
		],
	});

const PROFILE: ModelProfile = { id: 'test:model' };

function judgeWith(responders: readonly Responder[], config: Partial<OpenAICompatibleConfig> = {}) {
	const { fetch, sent } = fakeFetch(responders);
	const judge = createOpenAICompatibleJudge({
		baseUrl: 'http://127.0.0.1:9/v1/',
		model: 'test-model',
		profile: PROFILE,
		headers: { Authorization: 'Bearer test-secret-value' },
		temperature: 0,
		seed: 7,
		timeoutMs: 5_000,
		fetch,
		...config,
	});
	return { judge, sent };
}

const request = (overrides: Partial<JudgementRequest> = {}): JudgementRequest => ({
	prompt: { version: 'p', system: 'SYSTEM', user: 'USER', answerFormat: 'json' },
	stepsAllowed: 0,
	...overrides,
});
const signal = () => new AbortController().signal;

const ANSWER = {
	kind: 'conclusion',
	text: 't',
	citations: [{ file: 'a.py', startLine: 1, endLine: 1 }],
	uncertainty: '',
};

suite('openaiCompatible: request', () => {
	test('sends system and user messages to /chat/completions with the configured options', async () => {
		const { judge, sent } = judgeWith([text(JSON.stringify(ANSWER))], { extraBody: { reasoning_effort: 'none' } });
		await judge.judge(request(), signal());
		const [first] = sent;
		assert.equal(first.url, 'http://127.0.0.1:9/v1/chat/completions');
		assert.equal(first.headers.Authorization, 'Bearer test-secret-value');
		assert.equal(first.headers['Content-Type'], 'application/json');
		assert.deepEqual(first.body.messages, [
			{ role: 'system', content: 'SYSTEM' },
			{ role: 'user', content: 'USER' },
		]);
		assert.equal(first.body.model, 'test-model');
		assert.equal(first.body.temperature, 0);
		assert.equal(first.body.seed, 7);
		assert.equal(first.body.stream, false);
		assert.equal(first.body.reasoning_effort, 'none');
		assert.equal(judge.model, PROFILE);
	});

	test('sends max_tokens by default', async () => {
		const { judge, sent } = judgeWith([text('{}')], { maxTokens: 800 });
		await judge.judge(request(), signal());
		assert.equal(sent[0]?.body.max_tokens, 800);
		assert.equal('max_completion_tokens' in (sent[0]?.body ?? {}), false);
	});

	test('a reasoning model gets max_completion_tokens and no temperature or seed', async () => {
		const { fetch, sent } = fakeFetch([text('{}')]);
		const judge = createOpenAICompatibleJudge({
			baseUrl: 'http://127.0.0.1:9/v1',
			model: 'test-model',
			profile: PROFILE,
			maxTokens: 8000,
			maxTokensField: 'max_completion_tokens',
			timeoutMs: 5_000,
			fetch,
		});
		await judge.judge(request(), signal());
		const body = sent[0]?.body ?? {};
		assert.equal(body.max_completion_tokens, 8000);
		assert.equal('max_tokens' in body, false);
		assert.equal('temperature' in body, false);
		assert.equal('seed' in body, false);
	});

	test('advertises no tools when no steps are allowed', async () => {
		const { judge, sent } = judgeWith([text('{}')]);
		await judge.judge(request({ stepsAllowed: 0 }), signal());
		assert.equal(sent[0]?.body.tools, undefined);
	});

	test('advertises every step kind as a flat, strict function tool when steps are allowed', async () => {
		const { judge, sent } = judgeWith([text('{}')]);
		await judge.judge(request({ stepsAllowed: 2 }), signal());
		assert.deepEqual(sent[0]?.body.tools, STEP_TOOLS);
		const names = STEP_TOOLS.map((t) => t.function.name).sort();
		assert.deepEqual(names, [
			'definition',
			'enclosingClass',
			'enclosingScope',
			'listFiles',
			'readRange',
			'references',
			'search',
		]);
		for (const tool of STEP_TOOLS) {
			const { parameters } = tool.function;
			assert.equal(parameters.additionalProperties, false);
			assert.deepEqual([...parameters.required].sort(), Object.keys(parameters.properties).sort());
		}
	});
});

suite('openaiCompatible: usage', () => {
	const withUsage = (usage: unknown): Responder => {
		return () =>
			new Response(
				JSON.stringify({
					choices: [{ message: { role: 'assistant', content: JSON.stringify(ANSWER) } }],
					usage,
				}),
				{ status: 200 },
			);
	};

	test('reports the token counts of each response', async () => {
		const seen: unknown[] = [];
		const { judge } = judgeWith([withUsage({ prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 })], {
			onUsage: (usage) => seen.push(usage),
		});
		await judge.judge(request(), signal());
		assert.deepEqual(seen, [{ promptTokens: 120, completionTokens: 30 }]);
	});

	test('reports reasoning tokens when the server breaks them out', async () => {
		const seen: unknown[] = [];
		const { judge } = judgeWith(
			[withUsage({ prompt_tokens: 120, completion_tokens: 300, completion_tokens_details: { reasoning_tokens: 256 } })],
			{ onUsage: (usage) => seen.push(usage) },
		);
		await judge.judge(request(), signal());
		assert.deepEqual(seen, [{ promptTokens: 120, completionTokens: 300, reasoningTokens: 256 }]);
	});

	test('reports usage even when the response has no message', async () => {
		const seen: unknown[] = [];
		const body = { choices: [], usage: { prompt_tokens: 9, completion_tokens: 2 } };
		const { judge } = judgeWith([() => new Response(JSON.stringify(body))], { onUsage: (usage) => seen.push(usage) });
		await assert.rejects(judge.judge(request(), signal()), /no message/);
		assert.deepEqual(seen, [{ promptTokens: 9, completionTokens: 2 }]);
	});

	test('reports nothing when the server sends no usable counts', async () => {
		const seen: unknown[] = [];
		const { judge } = judgeWith([withUsage(undefined), withUsage({ prompt_tokens: '1', completion_tokens: 2 })], {
			onUsage: (usage) => seen.push(usage),
		});
		await judge.judge(request(), signal());
		await judge.judge(request(), signal());
		assert.deepEqual(seen, []);
	});
});

suite('openaiCompatible: replies', () => {
	test('extracts explanation and suggestion objects from prose, fences and nested JSON strings', async () => {
		for (const answer of [ANSWER, { kind: 'none', reason: 'Keep {this} and \"that\".' }]) {
			const json = JSON.stringify(answer);
			for (const raw of [
				`Here is the answer:\n\`\`\`json\n${json}\n\`\`\`\nDone.`,
				`Here is the answer:\n\`\`\`\n${json}\n\`\`\`\nDone.`,
				`Here is the answer: ${json} Done. {"ignored": true}`,
				`Prose {"ignored": true}\n\`\`\`json\n${json}\n\`\`\``,
			]) {
				const { judge } = judgeWith([text(raw)]);
				assert.deepEqual(await judge.judge(request(), signal()), { kind: 'answer', answer });
			}
		}
		for (const raw of ['Prose {broken} {"kind":"none"}', 'Prose \n\`\`\`json\n{broken}\n\`\`\`']) {
			assert.equal(decodeAnswer(raw), raw);
		}
	});

	test('a JSON text reply is an answer', async () => {
		const { judge } = judgeWith([text(JSON.stringify(ANSWER))]);
		assert.deepEqual(await judge.judge(request(), signal()), { kind: 'answer', answer: ANSWER });
	});

	test('a single ```json fence is unwrapped', async () => {
		const { judge } = judgeWith([text('```json\n' + JSON.stringify(ANSWER, null, 1) + '\n```')]);
		assert.deepEqual(await judge.judge(request(), signal()), { kind: 'answer', answer: ANSWER });
	});

	test('prose around a fence is unwrapped', () => {
		const raw = 'Here you go:\n```json\n{}\n```';
		assert.deepEqual(decodeAnswer(raw), {});
	});

	test('a Markdown answer is passed on as its text, even when it holds JSON', async () => {
		const raw = '## Verdict\nconclusion\n## Why\n```json\n{"kind": "decline"}\n```\n## Evidence\n- a.py:1';
		const { judge } = judgeWith([text(raw)]);
		const markdown = request({ prompt: { version: 'p', system: 'S', user: 'U', answerFormat: 'markdown' } });
		assert.deepEqual(await judge.judge(markdown, signal()), { kind: 'answer', answer: raw });
	});

	test('unparseable text is passed on raw for the pipeline to reject', async () => {
		const { judge } = judgeWith([text('I think it is fine.')]);
		assert.deepEqual(await judge.judge(request(), signal()), { kind: 'answer', answer: 'I think it is fine.' });
	});

	test('a tool call is a step request', async () => {
		const { judge } = judgeWith([toolCall('readRange', { file: 'a.py', startLine: 1, endLine: 3 })]);
		assert.deepEqual(await judge.judge(request({ stepsAllowed: 1 }), signal()), {
			kind: 'step',
			request: { kind: 'readRange', file: 'a.py', startLine: 1, endLine: 3 },
		});
	});

	test('an enclosingClass call is an enclosingScope request with scope class', async () => {
		const { judge } = judgeWith([toolCall('enclosingClass', { file: 'a.py', line: 4 })]);
		assert.deepEqual(await judge.judge(request({ stepsAllowed: 1 }), signal()), {
			kind: 'step',
			request: { kind: 'enclosingScope', file: 'a.py', line: 4, scope: 'class' },
		});
	});

	test('a tool call with bad arguments is an invalid answer, explained in the repair turn', async () => {
		const { judge, sent } = judgeWith([
			toolCall('readRange', { file: 'a.py', startLine: '1', endLine: 3 }, 'call_x'),
			text('{}'),
		]);
		const reply = await judge.judge(request({ stepsAllowed: 1 }), signal());
		assert.equal(reply.kind, 'answer');
		assert.match(String((reply as { answer: unknown }).answer), /startLine/);
		await judge.judge(request({ stepsAllowed: 1, repair: 'The answer is not a JSON object.' }), signal());
		const messages = sent[1]?.body.messages ?? [];
		assert.deepEqual(
			messages.map((m) => m.role),
			['system', 'user', 'assistant', 'tool', 'user'],
		);
		assert.equal(messages[3]?.tool_call_id, 'call_x');
		assert.match(messages[3]?.content ?? '', /Not run: .*startLine/);
	});

	test('a malformed tool call is an invalid answer, not a failed response', async () => {
		for (const call of [{}, { id: 1, function: null }, { function: { name: 5 } }]) {
			const { judge } = judgeWith([chat({ role: 'assistant', tool_calls: [call] })]);
			const reply = await judge.judge(request({ stepsAllowed: 1 }), signal());
			assert.deepEqual(reply, { kind: 'answer', answer: 'Invalid tool call: Unknown tool "".' });
		}
	});

	test('an unknown tool is an invalid answer', async () => {
		const { judge } = judgeWith([toolCall('rm', { path: '/' })]);
		const reply = await judge.judge(request({ stepsAllowed: 1 }), signal());
		assert.equal(reply.kind, 'answer');
	});
});

suite('openaiCompatible: repair', () => {
	test('the repair replays the last reply and adds the note as a user message', async () => {
		const { judge, sent } = judgeWith([text('not json'), text(JSON.stringify(ANSWER))]);
		await judge.judge(request(), signal());
		await judge.judge(request({ repair: '"kind" must be "conclusion" or "decline".' }), signal());
		assert.deepEqual(sent[1]?.body.messages, [
			{ role: 'system', content: 'SYSTEM' },
			{ role: 'user', content: 'USER' },
			{ role: 'assistant', content: 'not json' },
			{ role: 'user', content: 'Your last reply was not accepted: "kind" must be "conclusion" or "decline".' },
		]);
	});

	test('a refused step is answered with a tool message before the repair note', async () => {
		const { judge, sent } = judgeWith([toolCall('search', { query: 'x' }, 'call_7'), text('{}')]);
		await judge.judge(request(), signal());
		await judge.judge(request({ repair: 'No more investigation steps are allowed.' }), signal());
		const messages = sent[1]?.body.messages ?? [];
		assert.deepEqual(
			messages.map((m) => m.role),
			['system', 'user', 'assistant', 'tool', 'user'],
		);
		assert.deepEqual(messages[3], { role: 'tool', tool_call_id: 'call_7', content: 'Not run.' });
	});
});

suite('openaiCompatible: failures', () => {
	test('an HTTP error throws, with header values redacted', async () => {
		const { judge } = judgeWith([chat({ error: 'bad key test-secret-value' }, 401)]);
		await assert.rejects(judge.judge(request(), signal()), (error: Error) => {
			assert.match(error.message, /HTTP 401/);
			assert.doesNotMatch(error.message, /test-secret-value/);
			return true;
		});
	});

	test('a key echoed across the error-text cut is redacted whole, not cut to a prefix', async () => {
		const echo: Responder = () => new Response(`${'x'.repeat(290)}test-secret-value`, { status: 401 });
		const { judge } = judgeWith([echo]);
		await assert.rejects(judge.judge(request(), signal()), (error: Error) => {
			assert.doesNotMatch(error.message, /test-secr/);
			return true;
		});
	});

	test('a response without a message throws', async () => {
		const { judge } = judgeWith([() => new Response(JSON.stringify({ choices: [] }))]);
		await assert.rejects(judge.judge(request(), signal()), /no message/);
	});

	test('aborting the signal aborts the request', async () => {
		const hang: Responder = (_sent, requestSignal) =>
			new Promise((_resolve, reject) => {
				requestSignal.addEventListener('abort', () => {
					reject(requestSignal.reason as Error);
				});
			});
		const { judge } = judgeWith([hang]);
		const controller = new AbortController();
		const pending = judge.judge(request(), controller.signal);
		controller.abort();
		await assert.rejects(pending, { name: 'AbortError' });
	});

	test('the per-request timeout aborts a hung request', async () => {
		const hang: Responder = (_sent, requestSignal) =>
			new Promise((_resolve, reject) => {
				requestSignal.addEventListener('abort', () => {
					reject(requestSignal.reason as Error);
				});
			});
		const { judge } = judgeWith([hang], { timeoutMs: 10 });
		await assert.rejects(judge.judge(request(), signal()), { name: 'TimeoutError' });
	});
});

suite('openaiCompatible: runInvestigation round-trip', () => {
	const folder = path.resolve('/work/project');
	const service = path.join(folder, 'service.py');
	const events = path.join(folder, 'events.py');
	const files = {
		[service]: ['import events', '', 'def process(x):', '    print("processing", x)', '    return x * 2', ''].join(
			'\n',
		),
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

	test('recipe, a model-chosen step, a repair and a cited answer', async () => {
		const cited = [
			'## Verdict',
			'conclusion',
			'## What it means here',
			'Debug output; the project logs through events.log.',
			'## Evidence',
			`- ${events}:2-2`,
		].join('\n');
		const { judge, sent } = judgeWith(
			[
				toolCall('readRange', { file: events, startLine: 1, endLine: 2 }),
				text('Sure! It is debug output.'),
				text(cited),
			],
			{ profile: { id: 'test:tools', mechanicsEvidence: 'test', modelSteps: 1 } },
		);
		const tools = memoryTools(files);
		const outcome = await runInvestigation({
			finding,
			documentation,
			strategy: { recipe: DEFAULT_RECIPE, modelSteps: 1 },
			tools,
			judge,
			budget: SCREENING_BUDGET,
		});
		assert.equal(outcome.kind, 'explained', JSON.stringify(outcome));
		assert.equal(outcome.formatRepairs, 1);
		assert.equal(
			outcome.explanation.kind === 'conclusion' && outcome.explanation.text,
			cited.split('\n').slice(2, 4).join('\n'),
		);
		assert.equal(outcome.provenance.model, 'test:tools');
		assert.deepEqual(tools.calls, [
			{ kind: 'enclosingScope', file: service, line: 4 },
			{ kind: 'readRange', file: events, startLine: 1, endLine: 2 },
		]);
		// Tools only while a step is allowed.
		assert.deepEqual(
			sent.map((s) => s.body.tools !== undefined),
			[true, false, false],
		);
		// The step's evidence reaches the model through the rebuilt prompt.
		assert.match(sent[1]?.body.messages[1]?.content ?? '', /2: log = logging\.getLogger\("app"\)/);
		assert.equal(sent[1]?.body.messages.length, 2);
		assert.deepEqual(
			sent[2]?.body.messages.map((m) => m.role),
			['system', 'user', 'assistant', 'user'],
		);
	});

	test('an HTTP error fails the investigation as a judge error', async () => {
		const { judge } = judgeWith([chat({}, 500)]);
		const outcome = await runInvestigation({
			finding,
			documentation,
			strategy: { recipe: DEFAULT_RECIPE, modelSteps: 0 },
			tools: memoryTools(files),
			judge,
			budget: SCREENING_BUDGET,
		});
		assert.equal(outcome.kind, 'failed');
		assert.equal(outcome.reason, 'judgeError');
	});
});
