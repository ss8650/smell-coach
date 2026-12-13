// Exercise the real pipeline and Ruff checks with a fake model transport.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS, SETTINGS } from '../../src/contributions';
import type { ApplicationViewState, Finding } from '../../src/domain';
import type { SmellCoachInternals, TestTransport } from '../../src/extension';
import { API_KEY_ENV } from '../../src/investigation/judges';
import { waitFor } from './helpers';

const EXTENSION_ID = 'smell-coach.smell-coach';

interface Exchange {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly system: string;
}

suite('Model pipeline in the extension', () => {
	let api: SmellCoachInternals;
	let transport: TestTransport;
	let finding: Finding;
	let file: string;
	const exchanges: Exchange[] = [];

	const state = (): ApplicationViewState => api.application.state;
	const changed = (what: string, condition: () => boolean) =>
		waitFor(api.application.onDidChange, condition, what, 15_000);

	const scripted: typeof globalThis.fetch = (input, init) => {
		const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
			messages: { content: string }[];
		};
		const system = body.messages[0]?.content ?? '';
		exchanges.push({
			url: input instanceof Request ? input.url : input.toString(),
			headers: { ...(init?.headers as Record<string, string>) },
			system,
		});
		const content = system.includes('"kind": "edits"')
			? JSON.stringify({
					kind: 'edits',
					reason: 'Nothing in `total` uses `self`, so it can be a static method.',
					edits: [
						{
							file,
							startLine: 5,
							endLine: 6,
							replacement: '    @staticmethod\n    def total(prices):\n        return sum(prices)',
						},
					],
				})
			: [
					'## Verdict',
					'conclusion',
					'## What it means here',
					'`total` never reads `self`; it only sums its argument.',
					'## Evidence',
					`- ${file}:5-6`,
					'## Uncertain',
					'Callers outside this file were not checked.',
				].join('\n');
		return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }));
	};

	suiteSetup(async () => {
		const extension = vscode.extensions.getExtension<SmellCoachInternals>(EXTENSION_ID);
		assert.ok(extension);
		const internals = await extension.activate();
		assert.ok(internals.transport, 'the pipeline is not composed in the test host');
		api = internals;
		transport = internals.transport;
		await waitFor(api.store.onDidChange, () => api.store.status.kind === 'ready', 'the activation scan');
		const found = api.store.findings.find((entry) => entry.smellType.code === 'PLR6301');
		assert.ok(found, 'no PLR6301 finding in the fixture');
		finding = found;
		file = finding.file;
		assert.equal(path.basename(file), 'no_self_use.py');
	});

	setup(() => {
		exchanges.length = 0;
		transport.fetch = undefined;
		// A fresh selection, so no earlier result is reused.
		const other = api.store.findings.find((entry) => entry.smellType.code === 'T201');
		assert.ok(other);
		api.application.select(other);
		api.application.select(finding);
	});

	teardown(async () => {
		transport.fetch = undefined;
		await vscode.workspace
			.getConfiguration(SETTINGS.section)
			.update(SETTINGS.modelProvider, undefined, vscode.ConfigurationTarget.Global);
	});

	test('the application is available, and the key commands are registered', async () => {
		assert.equal(state().available, true);
		const commands = await vscode.commands.getCommands(true);
		assert.ok(commands.includes(COMMANDS.setApiKey));
		assert.ok(commands.includes(COMMANDS.clearApiKey));
	});

	test('Explain, then Suggest change, end to end against a scripted model', async () => {
		transport.fetch = scripted;
		await api.application.explain();
		const explanation = state().explanation;
		assert.equal(explanation.kind, 'completed', JSON.stringify(explanation));
		assert.equal(explanation.current, true);
		assert.equal(explanation.result.kind, 'conclusion');
		assert.deepEqual(explanation.result.evidence, [{ file, startLine: 5, endLine: 6 }]);
		assert.equal(explanation.result.provenance.model, 'ollama:qwen2.5-coder:3b@http://127.0.0.1:11434/v1');
		assert.equal(explanation.result.provenance.recipe, 'ruff/callers');
		assert.ok(explanation.dependencies.files.some((snapshot) => snapshot.file === file));

		await api.application.suggest();
		const suggestion = state().suggestion;
		assert.equal(suggestion.kind, 'completed', JSON.stringify(suggestion));
		assert.equal(suggestion.result.kind, 'suggested');
		await changed('the checks to pass', () => state().canPreview);
		assert.equal(state().validation?.status, 'passed');

		assert.deepEqual(
			exchanges.map((exchange) => exchange.url),
			['http://127.0.0.1:11434/v1/chat/completions', 'http://127.0.0.1:11434/v1/chat/completions'],
		);
		assert.ok(exchanges.every((exchange) => !('Authorization' in exchange.headers)));
	});

	test('editing evidence outdates the explanation', async () => {
		transport.fetch = scripted;
		await api.application.explain();
		assert.equal(state().explanation.kind, 'completed');
		const document = await vscode.workspace.openTextDocument(file);
		const editor = await vscode.window.showTextDocument(document);
		try {
			await editor.edit((edit) => {
				edit.insert(new vscode.Position(0, 0), '# edited\n');
			});
			await changed('the explanation to be outdated', () => {
				const view = state().explanation;
				return view.kind === 'completed' && !view.current;
			});
		} finally {
			await vscode.commands.executeCommand('workbench.action.files.revert');
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		}
	});

	test('an unreachable Ollama is a failed investigation that says what to do', async () => {
		await api.application.explain();
		const explanation = state().explanation;
		assert.equal(explanation.kind, 'failed', JSON.stringify(explanation));
		assert.match(explanation.message, /Ollama isn't reachable at http:\/\/127\.0\.0\.1:11434\/v1/);
		assert.match(explanation.message, /ollama pull qwen2\.5-coder:3b/);
	});

	test('the hosted preset without a key says to set one and calls nothing', async function () {
		// The development fallback would supply a key.
		if (process.env[API_KEY_ENV]) this.skip();
		transport.fetch = scripted;
		await vscode.workspace
			.getConfiguration(SETTINGS.section)
			.update(SETTINGS.modelProvider, 'hosted', vscode.ConfigurationTarget.Global);
		await api.application.explain();
		const explanation = state().explanation;
		assert.equal(explanation.kind, 'failed', JSON.stringify(explanation));
		assert.match(explanation.message, /SmellCoach: Set API Key/);
		assert.equal(exchanges.length, 0);
	});
});
