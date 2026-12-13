// The VS Code tool surface against a real Python language provider: the
// pinned Basedpyright of .vscode-test.provider.mjs on
// test/fixtures/provider-workspace. The provider-free host tests
// (test/host/investigationTools.test.ts) cover the fallbacks; these cover
// what the tools make of real provider answers. The suite fails, rather than
// skips, when the provider never becomes ready.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Finding } from '../../src/domain';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';
import { createVscodeTools } from '../../src/investigationTools';
import {
	SCREENING_BUDGET,
	type CompletedStep,
	type StepRequest,
	type ToolResult,
	type ToolSurface,
} from '../../src/pipeline';
import { CALLERS_RECIPE } from '../../src/ruff/recipes';

const PROVIDER_ID = 'detachhead.basedpyright';
const READY_DEADLINE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

suite('Investigation tools (VS Code, Basedpyright)', () => {
	let folder: string;
	let tools: ToolSurface;
	const file = (name: string) => path.join(folder, name);
	const run = (request: StepRequest): Promise<ToolResult> => tools.run(request, new AbortController().signal);

	suiteSetup(async function () {
		this.timeout(READY_DEADLINE_MS + 30_000);
		const first = vscode.workspace.workspaceFolders?.[0];
		assert.ok(first, 'The provider fixture workspace is not open');
		folder = first.uri.fsPath;
		tools = createVscodeTools(folder);
		await providerReady(folder);
	});

	test('definition of a call goes to the method in its own file and line', async () => {
		const result = await run({ kind: 'definition', file: file('consumer_a.py'), line: 4, symbol: 'magnitude' });
		assert.equal(result.status, 'ok', result.summary);
		assert.equal(result.completeness, 'unknown');
		const [span] = result.evidence;
		assert.ok(span, result.summary);
		assert.equal(span.file, file('report.py'), result.summary);
		assert.equal(span.startLine, 2, result.summary);
		assert.ok(span.text.startsWith('    def magnitude(self, value):'), span.text);
		assert.ok(result.summary.includes('report.py:2'), result.summary);
	});

	test('references to a method include its callers in other files', async () => {
		const result = await run({ kind: 'references', file: file('report.py'), line: 2, symbol: 'magnitude' });
		assert.equal(result.status, 'ok', result.summary);
		assert.equal(result.completeness, 'unknown');
		const found = result.evidence.map((span) => `${path.basename(span.file)}:${span.startLine}`);
		assert.ok(found.includes('consumer_a.py:4'), found.join(', '));
		assert.ok(found.includes('consumer_b.py:4'), found.join(', '));
		const caller = result.evidence.find((span) => span.file === file('consumer_a.py'));
		assert.equal(caller?.text, '    return Report().magnitude(value)');
	});

	test('a name with no definition is empty, not noProvider', async () => {
		const result = await run({
			kind: 'definition',
			file: file('unresolved.py'),
			line: 2,
			symbol: 'undefined_helper',
		});
		assert.equal(result.status, 'empty', result.summary);
		assert.equal(result.completeness, 'unknown');
	});

	test('a definition outside the workspace folder is outOfScope and shows no text', async () => {
		// abs is defined in the provider's bundled typeshed stubs.
		const result = await run({ kind: 'definition', file: file('report.py'), line: 3, symbol: 'abs' });
		assert.equal(result.status, 'outOfScope', result.summary);
		assert.deepEqual(result.evidence, []);
		assert.ok(result.summary.includes('outside the workspace folder'), result.summary);
	});

	test('enclosingScope shows the innermost method, ending where the next one starts', async () => {
		const result = await run({ kind: 'enclosingScope', file: file('report.py'), line: 3 });
		assert.equal(result.status, 'ok', result.summary);
		assert.equal(result.completeness, 'complete');
		assert.deepEqual(
			result.evidence.map(({ startLine, endLine, text }) => ({ startLine, endLine, text })),
			[{ startLine: 2, endLine: 3, text: '    def magnitude(self, value):\n        return abs(value)' }],
		);
		assert.ok(result.summary.includes('(magnitude)'), result.summary);
	});

	test('enclosingScope with scope class shows the whole class, both packed methods', async () => {
		const result = await run({ kind: 'enclosingScope', file: file('report.py'), line: 4, scope: 'class' });
		assert.equal(result.status, 'ok', result.summary);
		const [span] = result.evidence;
		assert.ok(span, result.summary);
		assert.equal(span.startLine, 1, result.summary);
		assert.equal(span.endLine, 5, result.summary);
		assert.ok(span.text.startsWith('class Report:\n    def magnitude'), span.text);
		assert.ok(span.text.endsWith('        return value * 2'), span.text);
	});

	test('enclosingScope with scope class outside any class is empty', async () => {
		const result = await run({ kind: 'enclosingScope', file: file('report.py'), line: 9, scope: 'class' });
		assert.equal(result.status, 'empty', result.summary);
	});

	test('the callers recipe gathers the method, its class and two callers', async () => {
		const report = file('report.py');
		const target: Finding = {
			id: 'f',
			smellType: SAMPLE_SMELL_TYPES.PLR6301,
			message: 'Method `magnitude` could be a function, class method, or static method',
			file: report,
			workspaceFolder: folder,
			range: { start: { line: 2, column: 9 }, end: { line: 2, column: 18 } },
			analyzerFix: 'none',
		};
		const done: CompletedStep[] = [];
		for (let request = CALLERS_RECIPE.next(target, done); request; request = CALLERS_RECIPE.next(target, done)) {
			assert.ok(done.length < SCREENING_BUDGET.maxToolCalls, 'the recipe exceeds the screening budget');
			done.push({ origin: 'recipe', request, result: await run(request) });
		}
		assert.deepEqual(
			done.map((step) => step.request),
			[
				{ kind: 'enclosingScope', file: report, line: 2 },
				{ kind: 'enclosingScope', file: report, line: 2, scope: 'class' },
				{ kind: 'references', file: report, line: 2, symbol: 'magnitude' },
				// Provider references are never complete, so a text search follows.
				{ kind: 'search', query: 'magnitude' },
				{ kind: 'readRange', file: file('consumer_a.py'), startLine: 1, endLine: 7 },
				{ kind: 'readRange', file: file('consumer_b.py'), startLine: 1, endLine: 7 },
			],
		);
		assert.ok(
			done.every((step) => step.result.status === 'ok'),
			done.map((s) => `${s.request.kind}: ${s.result.status}`).join('; '),
		);
		assert.ok(done[1]?.result.evidence[0]?.text.startsWith('class Report:'));
	});
});

// Waits until Basedpyright answers the three provider commands with known
// fixture results (see the readiness research). Activation alone
// doesn't mean the workspace is analysed, and an answer from a provider still
// starting up looks like no provider at all.
async function providerReady(folder: string): Promise<void> {
	const settings = vscode.workspace.getConfiguration('basedpyright');
	assert.equal(settings.get('importStrategy'), 'useBundled', 'The fixture settings are not applied');
	const report = vscode.Uri.file(path.join(folder, 'report.py'));
	const consumer = vscode.Uri.file(path.join(folder, 'consumer_a.py'));
	const document = await vscode.workspace.openTextDocument(report);
	await vscode.window.showTextDocument(document);
	assert.equal(document.languageId, 'python');
	const extension = vscode.extensions.getExtension(PROVIDER_ID);
	assert.ok(extension, `${PROVIDER_ID} is not installed in the test host; run scripts/setup-provider.mjs`);
	await extension.activate();

	const checks = {
		symbols: async () => {
			const symbols = await request<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', report);
			return symbols?.some((symbol) => symbol.name === 'Report') ?? false;
		},
		definition: async () => {
			const found = await request<(vscode.Location | vscode.LocationLink)[]>(
				'vscode.executeDefinitionProvider',
				consumer,
				new vscode.Position(3, 20),
			);
			return found?.some((l) => uriOf(l).fsPath === report.fsPath && rangeOf(l).start.line === 1) ?? false;
		},
		references: async () => {
			const found = await request<vscode.Location[]>(
				'vscode.executeReferenceProvider',
				report,
				new vscode.Position(1, 8),
			);
			return found?.some((l) => l.uri.fsPath === consumer.fsPath && l.range.start.line === 3) ?? false;
		},
	};
	const pending = new Set(Object.keys(checks) as (keyof typeof checks)[]);
	const deadline = Date.now() + READY_DEADLINE_MS;
	while (pending.size > 0) {
		for (const name of [...pending]) {
			if (await checks[name]().catch(() => false)) {
				pending.delete(name);
			}
		}
		if (pending.size === 0) {
			break;
		}
		if (Date.now() > deadline) {
			throw new Error(
				`${PROVIDER_ID} was not ready after ${READY_DEADLINE_MS / 1000} s; no known answer from: ${[...pending].join(', ')}`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
}

// One provider request, given up after REQUEST_TIMEOUT_MS so a slow request
// can't hold the bootstrap past its deadline.
async function request<T>(command: string, ...args: unknown[]): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => {
			resolve(undefined);
		}, REQUEST_TIMEOUT_MS);
	});
	try {
		return await Promise.race([vscode.commands.executeCommand<T>(command, ...args), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

const uriOf = (location: vscode.Location | vscode.LocationLink) =>
	'targetUri' in location ? location.targetUri : location.uri;
const rangeOf = (location: vscode.Location | vscode.LocationLink) =>
	'targetUri' in location ? (location.targetSelectionRange ?? location.targetRange) : location.range;
