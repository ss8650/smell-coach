import * as assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import * as vscode from 'vscode';
import { pythonWorkspace } from '../shared/python';
import { nativeFreshnessProbe } from './nativeFreshnessProbe';
import { previewReady } from './helpers';

const before = 'print("before")\n';
const after = 'value = 2\n';
const enabled = process.env.SMELL_COACH_NATIVE_PREVIEW === '1';

(enabled ? suite : suite.skip)('Native guarded review matrix', () => {
	let fixture: Awaited<ReturnType<typeof pythonWorkspace>>;
	let guard: Awaited<ReturnType<typeof nativeFreshnessProbe>> | undefined;
	let settings: { auto: unknown; delay: unknown; refactoring: unknown };
	const uri = (name: string) => vscode.Uri.file(fixture.file(name));
	setup(async () => {
		fixture = await pythonWorkspace({ 'a.py': before, 'b.py': before, 'evidence.py': 'value = 1\n' });
		const config = vscode.workspace.getConfiguration('files');
		settings = {
			auto: config.inspect('autoSave')?.globalValue,
			delay: config.inspect('autoSaveDelay')?.globalValue,
			refactoring: config.inspect('refactoring.autoSave')?.globalValue,
		};
		await config.update('autoSave', 'off', vscode.ConfigurationTarget.Global);
	});
	teardown(async () => {
		await vscode.commands.executeCommand('refactorPreview.discard');
		guard?.dispose();
		guard = undefined;
		for (const document of vscode.workspace.textDocuments) {
			if (document.uri.fsPath.startsWith(fixture.root) && document.isDirty) {
				await vscode.window.showTextDocument(document);
				await vscode.commands.executeCommand('workbench.action.files.revert');
			}
		}
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		const config = vscode.workspace.getConfiguration('files');
		await config.update('autoSave', settings.auto, vscode.ConfigurationTarget.Global);
		await config.update('autoSaveDelay', settings.delay, vscode.ConfigurationTarget.Global);
		await config.update('refactoring.autoSave', settings.refactoring, vscode.ConfigurationTarget.Global);
		await fixture.dispose();
	});

	async function start(names = ['a.py'], stillValid?: () => boolean) {
		guard = await nativeFreshnessProbe(['a.py', 'b.py', 'evidence.py'].map(uri), stillValid);
		const edit = guard.workspaceEdit();
		for (const name of names)
			edit.set(uri(name), [
				[
					vscode.TextEdit.replace(new vscode.Range(0, 0, 1, 0), after),
					{ needsConfirmation: true, label: 'Suggested change' },
				],
			]);
		const pending = vscode.workspace.applyEdit(edit);
		await previewReady();
		const tab = vscode.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.find((tab) => tab.label.startsWith('Refactor Preview'));
		assert.equal(tab?.label, `Refactor Preview (${names.length} ${names.length === 1 ? 'file' : 'files'})`);
		for (const name of names) {
			assert.equal(await readFile(fixture.file(name), 'utf8'), before);
			const document = await vscode.workspace.openTextDocument(uri(name));
			assert.equal(document.getText(), before);
			assert.equal(document.isDirty, false);
		}
		return { pending };
	}

	test('partial acceptance changes one real buffer, preserves disk, and supports Undo', async () => {
		const { pending } = await start(['a.py', 'b.py']);
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		await vscode.commands.executeCommand('refactorPreview.apply');
		assert.equal(await pending, true);
		const a = await vscode.workspace.openTextDocument(uri('a.py'));
		const b = await vscode.workspace.openTextDocument(uri('b.py'));
		assert.equal(a.getText(), after);
		assert.equal(a.isDirty, true);
		assert.equal(b.getText(), before);
		assert.equal(b.isDirty, false);
		assert.equal(await readFile(a.uri.fsPath, 'utf8'), before);
		await vscode.window.showTextDocument(a);
		await vscode.commands.executeCommand('undo');
		assert.equal(a.getText(), before);
	});

	test('a superseded finding or validation blocks acceptance even with unchanged files', async () => {
		let valid = true;
		const { pending } = await start(['a.py'], () => valid);
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		valid = false;
		await vscode.commands.executeCommand('refactorPreview.apply');
		assert.equal(await pending, false);
		assert.equal(await readFile(fixture.file('a.py'), 'utf8'), before);
		assert.equal((await vscode.workspace.openTextDocument(uri('a.py'))).getText(), before);
	});

	test('accepting no text edits leaves source unchanged', async () => {
		const { pending } = await start();
		await vscode.commands.executeCommand('refactorPreview.apply');
		const nativeAccepted = await pending;
		const a = await vscode.workspace.openTextDocument(uri('a.py'));
		assert.equal(a.getText(), before);
		assert.equal(a.isDirty, false);
		console.log('native preview no-text acceptance', JSON.stringify({ nativeAccepted }));
	});

	test('discard with a live guard leaves source unchanged', async () => {
		const { pending } = await start();
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		await vscode.commands.executeCommand('refactorPreview.discard');
		assert.equal(await pending, false);
		assert.equal(await readFile(fixture.file('a.py'), 'utf8'), before);
	});

	test('saving one accepted file leaves the other buffer and disk distinguishable', async () => {
		const { pending } = await start(['a.py', 'b.py']);
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		await vscode.commands.executeCommand('list.focusLast');
		await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
		await vscode.commands.executeCommand('refactorPreview.apply');
		assert.equal(await pending, true);
		const a = await vscode.workspace.openTextDocument(uri('a.py'));
		const b = await vscode.workspace.openTextDocument(uri('b.py'));
		assert.equal(a.getText(), after);
		assert.equal(b.getText(), after);
		assert.equal(a.isDirty, true);
		assert.equal(b.isDirty, true);
		await a.save();
		assert.equal(a.isDirty, false);
		assert.equal(b.isDirty, true);
		assert.equal(await readFile(a.uri.fsPath, 'utf8'), after);
		assert.equal(await readFile(b.uri.fsPath, 'utf8'), before);
	});

	for (const name of ['a.py', 'evidence.py']) {
		for (const mutation of ['dirty', 'deleted', 'external', 'recreated'] as const) {
			test(`${name} ${mutation} blocks acceptance without restoring files`, async () => {
				const { pending } = await start();
				await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
				if (mutation === 'dirty') {
					const change = new vscode.WorkspaceEdit();
					change.insert(uri(name), new vscode.Position(0, 0), '# newer\n');
					await vscode.workspace.applyEdit(change);
				} else if (mutation === 'external') await writeFile(fixture.file(name), '# external\n');
				else {
					await rm(fixture.file(name));
					if (mutation === 'recreated') await writeFile(fixture.file(name), name === 'a.py' ? before : 'value = 1\n');
				}
				await vscode.commands.executeCommand('refactorPreview.apply');
				assert.equal(await pending, false);
				if (!(name === 'a.py' && mutation === 'deleted')) {
					const a = await vscode.workspace.openTextDocument(uri('a.py'));
					assert.notEqual(a.getText(), after);
					if (name === 'a.py' && mutation === 'dirty') assert.equal(a.getText(), '# newer\n' + before);
				}
				if (mutation === 'external') assert.equal(await readFile(fixture.file(name), 'utf8'), '# external\n');
				if (mutation === 'deleted') await assert.rejects(readFile(fixture.file(name)), { code: 'ENOENT' });
			});
		}
	}

	for (const refactoring of [true, false]) {
		for (const auto of ['off', 'afterDelay'] as const) {
			test(`normal save semantics: autoSave=${auto}, refactoring.autoSave=${refactoring}`, async () => {
				const config = vscode.workspace.getConfiguration('files');
				await config.update('autoSave', auto, vscode.ConfigurationTarget.Global);
				await config.update('autoSaveDelay', 100, vscode.ConfigurationTarget.Global);
				await config.update('refactoring.autoSave', refactoring, vscode.ConfigurationTarget.Global);
				const { pending } = await start();
				await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
				await vscode.commands.executeCommand('refactorPreview.apply');
				assert.equal(await pending, true);
				const a = await vscode.workspace.openTextDocument(uri('a.py'));
				if (auto === 'afterDelay') {
					for (let n = 0; n < 100 && a.isDirty; n++) await new Promise((resolve) => setTimeout(resolve, 25));
					assert.equal(a.isDirty, false);
					assert.equal(await readFile(a.uri.fsPath, 'utf8'), after);
				} else {
					assert.equal(a.isDirty, true);
					assert.equal(await readFile(a.uri.fsPath, 'utf8'), before);
				}
			});
		}
	}
});
