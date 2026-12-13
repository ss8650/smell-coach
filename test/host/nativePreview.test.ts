import * as assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import * as vscode from 'vscode';
import { pythonWorkspace } from '../shared/python';
import { previewReady } from './helpers';
import { nativeFreshnessProbe } from './nativeFreshnessProbe';

const original = 'print("before")\n';
const enabled = process.env.SMELL_COACH_NATIVE_PREVIEW === '1';

(enabled ? suite : suite.skip)('Native preview freshness', () => {
	test('acceptance checks the production guard again after an external edit', async () => {
		const workspace = await pythonWorkspace({ 'target.py': original, 'evidence.py': 'value = 1\n' });
		const target = vscode.Uri.file(workspace.file('target.py'));
		const evidence = vscode.Uri.file(workspace.file('evidence.py'));
		let guard: Awaited<ReturnType<typeof nativeFreshnessProbe>> | undefined;
		let document: vscode.TextDocument | undefined;
		try {
			guard = await nativeFreshnessProbe([target, evidence]);
			document = await vscode.workspace.openTextDocument(target);
			await vscode.window.showTextDocument(document);
			const edit = guard.workspaceEdit();
			edit.set(target, [
				[
					vscode.TextEdit.replace(new vscode.Range(0, 0, 1, 0), 'value = 2\n'),
					{ needsConfirmation: true, label: 'Replace print' },
				],
			]);
			const pending = vscode.workspace.applyEdit(edit);
			await previewReady();
			await vscode.commands.executeCommand('refactorPreview.toggleCheckedState');
			const checksBeforeAcceptance = guard.statCalls;
			await writeFile(evidence.fsPath, 'value = 99\n');
			await vscode.commands.executeCommand('refactorPreview.apply');
			assert.equal(await pending, false);
			assert.ok(guard.statCalls > checksBeforeAcceptance, 'Native acceptance must consult the live guard.');
			assert.equal(document.getText(), original);
			assert.equal(await readFile(target.fsPath, 'utf8'), original);
		} finally {
			await vscode.commands.executeCommand('refactorPreview.discard');
			guard?.dispose();
			if (document?.isDirty) {
				await vscode.window.showTextDocument(document);
				await vscode.commands.executeCommand('workbench.action.files.revert');
			}
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			await workspace.dispose();
		}
	});
});
