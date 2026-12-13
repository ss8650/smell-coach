// The extension runs real analysis and validation against prepared investigation results.
// Native Refactor Preview needs window focus. Simulated acceptance uses the same freshness guard.
import * as assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS } from '../../src/contributions';
import type { ApplicationViewState, Finding } from '../../src/domain';
import type { SmellCoachInternals } from '../../src/extension';
import { previewReady, waitFor } from '../host/helpers';

const EXTENSION_ID = 'smell-coach.smell-coach';
const FIXTURE = path.resolve(__dirname, '../../../test/fixtures/scenarios/integration');
const native = process.env.SMELL_COACH_NATIVE_PREVIEW === '1';

suite('Complete review flow (fixture development composition)', () => {
	let api: SmellCoachInternals;
	let development: NonNullable<SmellCoachInternals['development']>;
	const file = (name: string) => path.join(development.root, name);
	const uri = (name: string) => vscode.Uri.file(file(name));
	const disk = (name: string) => readFile(file(name), 'utf8');
	const prepared = (name: string) => readFile(path.join(FIXTURE, name), 'utf8');
	const state = (): ApplicationViewState => api.application.state;
	const until = (condition: (state: ApplicationViewState) => boolean, what: string, timeoutMs = 15_000) =>
		waitFor(api.application.onDidChange, () => condition(state()), what, timeoutMs);
	const finding = (name: string): Finding => {
		const found = api.store.findings.find((entry) => entry.file === file(name) && entry.smellType.code === 'T201');
		assert.ok(found, `no T201 finding in ${name}`);
		return found;
	};
	const runs = () => development.runs.length;

	// Save events can arrive after analysis and invalidate snapshots taken in the meantime.
	function settled(name: string, quietMs = 750): Promise<void> {
		return new Promise((resolve) => {
			let timer = setTimeout(done, quietMs);
			const subscription = api.snapshots.onDidInvalidate((changed) => {
				if (changed !== file(name)) return;
				clearTimeout(timer);
				timer = setTimeout(done, quietMs);
			});
			function done() {
				subscription.dispose();
				resolve();
			}
		});
	}

	async function restore(name: string): Promise<void> {
		const document = await vscode.workspace.openTextDocument(uri(name));
		const text = await prepared(name);
		if (document.getText() !== text) {
			const edit = new vscode.WorkspaceEdit();
			edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), text);
			await vscode.workspace.applyEdit(edit);
		}
		if (document.isDirty) await document.save();
		await waitFor(
			api.store.onDidChange,
			() =>
				api.store.savedAnalysis(file(name))?.status === 'complete' &&
				api.store.fileState(file(name))?.kind === 'analysed',
			`${name} analysed again`,
		);
		await settled(name);
	}

	suiteSetup(async () => {
		const extension = vscode.extensions.getExtension<SmellCoachInternals>(EXTENSION_ID);
		assert.ok(extension, `${EXTENSION_ID} not found`);
		const internals = await extension.activate();
		assert.ok(internals.development, 'the fixture development composition is not active');
		api = internals;
		development = internals.development;
		await waitFor(api.store.onDidChange, () => api.store.status.kind === 'ready', 'the activation scan');
		assert.equal(state().available, true);
	});

	setup(() => {
		development.controls.stepDelayMs = 0;
		delete development.controls.ignoreCancellation;
		delete development.controls.acceptance;
	});

	teardown(async () => {
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('progress shows each step, and Cancel keeps the completed ones', async () => {
		development.controls.stepDelayMs = 300;
		const orders = finding('orders.py');
		const running = vscode.commands.executeCommand(COMMANDS.explain, orders);
		await until(
			({ explanation }) => explanation.kind === 'running' && explanation.steps.some((s) => s.status === 'succeeded'),
			'a completed step while running',
		);
		await vscode.commands.executeCommand(COMMANDS.cancelInvestigation);
		await running;
		const { explanation } = state();
		assert.equal(explanation.kind, 'cancelled');
		assert.ok(explanation.steps.length > 0);
		assert.equal(explanation.steps[0]?.status, 'succeeded');
		assert.ok(explanation.steps.every((step) => step.status !== 'running'));
	});

	test('switching findings cancels the run, and its late reply never shows', async () => {
		development.controls.stepDelayMs = 150;
		development.controls.ignoreCancellation = true;
		const before = runs();
		const running = vscode.commands.executeCommand(COMMANDS.explain, finding('orders.py'));
		await until(
			({ explanation }) => explanation.kind === 'running' && explanation.steps.length > 0,
			'the orders explanation to start its steps',
		);
		await vscode.commands.executeCommand(COMMANDS.showDocumentation, finding('cli.py'));
		await running;
		assert.equal(runs(), before + 1);
		assert.equal(state().finding?.file, file('cli.py'));
		assert.equal(state().explanation.kind, 'idle');
	});

	test('Suggest change and Explain are independent; real checks pass; evidence opens natively', async () => {
		const orders = finding('orders.py');
		await vscode.commands.executeCommand(COMMANDS.showDocumentation, orders);
		await vscode.commands.executeCommand(COMMANDS.suggestChange, orders);
		assert.equal(state().suggestion.kind, 'completed');
		const first = development.runs.at(-1);
		assert.ok(first?.operation === 'suggest' && first.basedOn === undefined);
		await until(({ validation }) => validation !== undefined, 'real candidate checks', 30_000);
		const validation = state().validation;
		assert.equal(validation?.status, 'passed', JSON.stringify(validation?.checks));
		assert.deepEqual(
			validation.checks.map((check) => [check.id, check.status]),
			[
				['syntax', 'passed'],
				['selectedFindingRemoved', 'passed'],
				['noNewSelectedSmell', 'passed'],
			],
		);
		assert.equal(state().canPreview, true);

		await vscode.commands.executeCommand(COMMANDS.explain, orders);
		const { explanation } = state();
		assert.ok(explanation.kind === 'completed' && explanation.result.kind === 'conclusion');
		assert.match(explanation.result.text, /logger/);
		assert.notEqual(explanation.result.uncertainty, '');
		const cited = explanation.result.evidence.find((evidence) => evidence.file === file('log_setup.py'));
		assert.ok(cited);
		await vscode.commands.executeCommand(COMMANDS.revealEvidence, cited);
		const editor = vscode.window.activeTextEditor;
		assert.equal(editor?.document.uri.fsPath, file('log_setup.py'));
		assert.equal(editor.selection.start.line, cited.startLine - 1);

		await vscode.commands.executeCommand(COMMANDS.suggestChange, orders);
		const second = development.runs.at(-1);
		assert.ok(second?.operation === 'suggest' && second.basedOn?.explanation === explanation.result);
		assert.equal(await disk('orders.py'), await prepared('orders.py'));
	});

	test('a decline and a no-change are results with evidence, not errors', async () => {
		const cli = finding('cli.py');
		await vscode.commands.executeCommand(COMMANDS.explain, cli);
		const { explanation } = state();
		assert.ok(explanation.kind === 'completed' && explanation.result.kind === 'decline');
		assert.ok(explanation.result.evidence.length > 0);
		await vscode.commands.executeCommand(COMMANDS.suggestChange, cli);
		const { suggestion } = state();
		assert.ok(suggestion.kind === 'completed' && suggestion.result.kind === 'noChange');
		assert.ok(suggestion.result.evidence.length > 0);
		assert.equal(state().validation, undefined);
		assert.equal(state().canPreview, false);
	});

	test('session reuse, and an evidence-only change invalidating it', async () => {
		const orders = finding('orders.py');
		await vscode.commands.executeCommand(COMMANDS.explain, orders);
		await vscode.commands.executeCommand(COMMANDS.suggestChange, orders);
		await vscode.commands.executeCommand(COMMANDS.showDocumentation, finding('cli.py'));
		const before = runs();
		await vscode.commands.executeCommand(COMMANDS.showDocumentation, orders);
		await until(({ explanation }) => explanation.kind === 'completed', 'the restored explanation');
		await vscode.commands.executeCommand(COMMANDS.explain, orders);
		assert.equal(runs(), before);
		await until(({ canPreview }) => canPreview, 'the restored, checked suggestion', 30_000);

		// log_setup.py is evidence only: no edit targets it.
		const evidence = await vscode.workspace.openTextDocument(uri('log_setup.py'));
		const edit = new vscode.WorkspaceEdit();
		edit.insert(evidence.uri, new vscode.Position(0, 0), '# note\n');
		await vscode.workspace.applyEdit(edit);
		await until(
			({ explanation, suggestion }) =>
				explanation.kind === 'completed' &&
				!explanation.current &&
				suggestion.kind === 'completed' &&
				!suggestion.current,
			'results outdated by the evidence edit',
		);
		assert.equal(state().canPreview, false);
		await assert.rejects(Promise.resolve(api.application.preview()), /current suggested change/);
		await restore('log_setup.py');
		await vscode.commands.executeCommand(COMMANDS.explain, orders);
		assert.equal(runs(), before + 1);
		const { explanation } = state();
		assert.ok(explanation.kind === 'completed' && explanation.current);
	});

	test('a real check failure blocks Preview change', async () => {
		const inventory = finding('inventory.py');
		await vscode.commands.executeCommand(COMMANDS.suggestChange, inventory);
		assert.ok(state().suggestion.kind === 'completed');
		await until(({ validation }) => validation !== undefined, 'real candidate checks', 30_000);
		const validation = state().validation;
		assert.equal(validation?.status, 'failed');
		const syntax = validation.checks.find((check) => check.id === 'syntax');
		assert.equal(syntax?.status, 'failed');
		assert.match(syntax.detail ?? '', /inventory\.py line 5/);
		assert.equal(state().canPreview, false);
		await vscode.commands.executeCommand(COMMANDS.previewChange, inventory);
		assert.equal(state().review, undefined);
		assert.equal(await disk('inventory.py'), await prepared('inventory.py'));
	});

	test('acceptance saves the edit and the real analysis reports the finding gone', async () => {
		development.controls.acceptance = 'all';
		const orders = finding('orders.py');
		try {
			await vscode.commands.executeCommand(COMMANDS.suggestChange, orders);
			await until(({ canPreview }) => canPreview, 'a checked suggestion', 30_000);
			assert.equal(await disk('orders.py'), await prepared('orders.py'));
			await vscode.commands.executeCommand(COMMANDS.previewChange, orders);
			const { review } = state();
			assert.ok(review?.kind === 'observed' && review.nativeAccepted, JSON.stringify(review));
			const document = await vscode.workspace.openTextDocument(uri('orders.py'));
			const suggestedText = await prepared('suggested/orders.py');
			assert.equal(document.getText(), suggestedText);
			assert.equal(document.isDirty, false);
			assert.equal(await disk('orders.py'), suggestedText);
			await until(({ savedOutcome }) => savedOutcome?.kind === 'complete', 'the saved outcome');
			const outcome = state().savedOutcome;
			assert.ok(outcome?.kind === 'complete');
			assert.equal(outcome.comparison.selected, 'gone');
			assert.deepEqual(outcome.comparison.introduced, []);
			assert.ok(!api.store.findings.some((entry) => entry.file === file('orders.py')));
		} finally {
			await restore('orders.py');
		}
	});

	(native ? suite : suite.skip)('in native Refactor Preview (SMELL_COACH_NATIVE_PREVIEW=1)', () => {
		teardown(async () => {
			await vscode.commands.executeCommand('refactorPreview.discard');
			await restore('orders.py');
		});

		async function openPreview() {
			const orders = finding('orders.py');
			await vscode.commands.executeCommand(COMMANDS.suggestChange, orders);
			await until(({ canPreview }) => canPreview, 'a checked suggestion', 30_000);
			const previewing = vscode.commands.executeCommand(COMMANDS.previewChange, orders);
			await previewReady();
			const document = await vscode.workspace.openTextDocument(uri('orders.py'));
			assert.equal(document.getText(), await prepared('orders.py'));
			assert.equal(document.isDirty, false);
			assert.equal(await disk('orders.py'), await prepared('orders.py'));
			return { previewing, document };
		}

		test('accepting saves the edit and Undo outdates the outcome', async () => {
			const { previewing, document } = await openPreview();
			await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
			await vscode.commands.executeCommand('refactorPreview.apply');
			await previewing;
			const { review } = state();
			assert.ok(review?.kind === 'observed' && review.nativeAccepted, JSON.stringify(review));
			const suggestedText = await prepared('suggested/orders.py');
			assert.equal(document.getText(), suggestedText);
			assert.equal(document.isDirty, false);
			assert.equal(await disk('orders.py'), suggestedText);
			await vscode.window.showTextDocument(document);
			await vscode.commands.executeCommand('undo');
			await until(({ savedOutcome }) => savedOutcome?.kind === 'outdated', 'the outdated outcome');
			assert.equal(document.getText(), await prepared('orders.py'));
			assert.equal(document.isDirty, true);
			assert.equal(await disk('orders.py'), suggestedText);
		});

		test('discarding leaves the source unchanged', async () => {
			const { previewing, document } = await openPreview();
			await vscode.commands.executeCommand('refactorPreview.discard');
			await previewing;
			const { review } = state();
			assert.ok(review?.kind === 'observed' && !review.nativeAccepted, JSON.stringify(review));
			assert.equal(document.getText(), await prepared('orders.py'));
			assert.equal(await disk('orders.py'), await prepared('orders.py'));
		});
	});
});
