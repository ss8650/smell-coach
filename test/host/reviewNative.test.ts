// Native review through the real Refactor Preview UI. Native preview controls need
// window focus, so these run only with SMELL_COACH_NATIVE_PREVIEW=1, hands-off.
import * as assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import type { ReviewOutcome } from '../../src/domain';
import { observedAcceptance, observedEdits } from '../../src/review';
import { previewReady, waitFor } from './helpers';
import { EVIDENCE, TARGETS, reviewHarness } from './reviewHarness';

const enabled = process.env.SMELL_COACH_NATIVE_PREVIEW === '1';

(enabled ? suite : suite.skip)('Native Refactor Preview review', () => {
	let h: Awaited<ReturnType<typeof reviewHarness>>;
	let autoSave: unknown;
	setup(async () => {
		const config = vscode.workspace.getConfiguration('files');
		autoSave = config.inspect('autoSave')?.globalValue;
		await config.update('autoSave', 'off', vscode.ConfigurationTarget.Global);
		h = await reviewHarness();
	});
	teardown(async () => {
		await vscode.commands.executeCommand('refactorPreview.discard');
		await h.dispose();
		await vscode.workspace.getConfiguration('files').update('autoSave', autoSave, vscode.ConfigurationTarget.Global);
	});

	const text = async (name: string) => (await vscode.workspace.openTextDocument(h.uri(name))).getText();

	// Opens the review and checks the preview is up while nothing is written.
	async function open() {
		const request = await h.request();
		const pending = h.reviewer.review(request);
		await previewReady();
		const tab = vscode.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.find((entry) => entry.label.startsWith('Refactor Preview'));
		assert.equal(tab?.label, 'Refactor Preview (2 files)');
		for (const name of TARGETS) {
			assert.equal(await readFile(h.file(name), 'utf8'), h.sources[name]);
			assert.equal(await text(name), h.sources[name]);
		}
		return { change: request.validation.request.change, pending };
	}
	const observed = (outcome: ReviewOutcome) => {
		if (outcome.kind !== 'observed') assert.fail(JSON.stringify(outcome));
		return outcome;
	};

	test('full acceptance in Refactor Preview applies and saves both files', async () => {
		const { change, pending } = await open();
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		await vscode.commands.executeCommand('list.focusLast');
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		await vscode.commands.executeCommand('refactorPreview.apply');
		const outcome = observed(await pending);
		assert.equal(observedAcceptance(change, outcome), 'all');
		for (const name of TARGETS) assert.equal(await readFile(h.file(name), 'utf8'), h.proposals[name]);
		assert.deepEqual([...h.saves].sort(), [...TARGETS]);
	});

	test('partial acceptance in Refactor Preview, then native Undo', async () => {
		const { change, pending } = await open();
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		await vscode.commands.executeCommand('refactorPreview.apply');
		const outcome = observed(await pending);
		assert.equal(observedAcceptance(change, outcome), 'some');
		const [applied] = [...observedEdits(change, outcome.files)].find(([, state]) => state === 'proposed') ?? [];
		assert.ok(applied);
		const name = basename(applied);
		assert.equal(await readFile(applied, 'utf8'), h.proposals[name]);
		assert.deepEqual(h.saves, [name]);
		await vscode.window.showTextDocument(vscode.Uri.file(applied));
		await vscode.commands.executeCommand('undo');
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(applied));
		assert.equal(document.getText(), h.sources[name]);
		assert.equal(document.isDirty, true);
		assert.equal(await readFile(applied, 'utf8'), h.proposals[name]);
		await waitFor(
			h.reviewer.onDidChangeSavedOutcome,
			() => h.reviewer.savedOutcome?.kind === 'outdated',
			'the outdated outcome after Undo',
		);
	});

	test('discarding Refactor Preview applies nothing', async () => {
		const { change, pending } = await open();
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		await vscode.commands.executeCommand('refactorPreview.discard');
		const outcome = observed(await pending);
		assert.equal(outcome.nativeAccepted, false);
		assert.equal(observedAcceptance(change, outcome), 'none');
	});

	test('deleting evidence while Refactor Preview is open blocks acceptance', async () => {
		const { pending } = await open();
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		await rm(h.file(EVIDENCE));
		await vscode.commands.executeCommand('refactorPreview.apply');
		assert.equal((await pending).kind, 'stale');
		for (const name of TARGETS) assert.equal(await text(name), h.sources[name]);
	});
});
