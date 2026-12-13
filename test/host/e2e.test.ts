// End to end, in the extension host: the extension as shipped, with its real
// analysis service, on the fixture workspace and its pinned .venv Ruff 0.17.6.
// Nothing here builds its own store, tree or panel; activate() hands back the
// extension's own instances (SmellCoachInternals).
import * as assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DIAGNOSTIC_SOURCE, SETTINGS } from '../../src/contributions';
import { fixability, type Finding } from '../../src/domain';
import type { SmellCoachInternals } from '../../src/extension';
import type { TreeNode } from '../../src/tree/model';
import { itemLabel, nextEvent, waitFor } from './helpers';

const EXTENSION_ID = 'smell-coach.smell-coach';

const ourDiagnostics = (file: string): vscode.Diagnostic[] =>
	vscode.languages.getDiagnostics(vscode.Uri.file(file)).filter((d) => d.source === DIAGNOSTIC_SOURCE);

suite('End to end', () => {
	let api: SmellCoachInternals;
	let folder: string;
	const file = (name: string) => path.join(folder, name);
	const inFile = (name: string): readonly Finding[] => api.store.findings.filter((f) => f.file === file(name));

	const treeRows = (): { label: string; description: string | boolean | undefined; children: string[] }[] =>
		api.tree.getChildren().map((node: TreeNode) => {
			const item = api.tree.getTreeItem(node);
			return {
				label: itemLabel(item),
				description: item.description,
				children: api.tree.getChildren(node).map((child) => {
					const row = api.tree.getTreeItem(child);
					return `${itemLabel(row)} | ${String(row.description)}`;
				}),
			};
		});

	suiteSetup(async () => {
		const extension = vscode.extensions.getExtension<SmellCoachInternals>(EXTENSION_ID);
		assert.ok(extension, `${EXTENSION_ID} not found`);
		const internals = await extension.activate();
		assert.ok(internals, 'activate() returned no internals in test mode');
		api = internals;
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(workspaceFolder, 'no workspace folder open');
		folder = workspaceFolder.uri.fsPath;
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		await waitFor(api.store.onDidChange, () => api.store.status.kind === 'ready', 'the activation scan');
	});

	teardown(async () => {
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('the tree fills in from a real Ruff scan', () => {
		assert.deepEqual(api.store.status, { kind: 'ready', analysedFileCount: 4 });
		api.tree.filter = 'all';
		assert.deepEqual(treeRows(), [
			{
				label: 'complexity.py',
				description: '2',
				children: [
					'`classify` is too complex (11 > 10) (C901) | Ln 4',
					'Too many return statements (11 > 6) (PLR0911) | Ln 4',
				],
			},
			{
				label: 'no_self_use.py',
				description: '1',
				children: ['Method `total` could be a function, class method, or static method (PLR6301) | Ln 5'],
			},
			{
				label: 'print_usage.py',
				description: '2',
				children: ['`print` found (T201) | Ln 5', '`print` found (T201) | Ln 9'],
			},
			{ label: 'syntax_error.py', description: "Can't analyse: syntax error at Ln 4", children: [] },
		]);
		assert.equal(api.tree.model.count, 5);
	});

	test('clicking a finding opens the panel with its Ruff documentation and keeps focus in the editor', async () => {
		const [finding] = inFile('no_self_use.py');
		assert.ok(finding, 'PLR6301 not reported');
		// The row's own command, as a click runs it.
		api.tree.filter = 'all';
		const fileNode = api.tree.getChildren().find((node) => itemLabel(api.tree.getTreeItem(node)) === 'no_self_use.py');
		assert.ok(fileNode, 'no no_self_use.py row');
		const rows = api.tree.getChildren(fileNode).map((node) => api.tree.getTreeItem(node));
		assert.equal(rows.length, 1);
		const [{ command }] = rows;
		assert.ok(command, 'the finding row has no command');
		const shown = nextEvent(
			api.panel.onDidRender,
			(rendered) => rendered.documentationState === 'ready',
			'the panel to render the documentation',
		);
		await vscode.commands.executeCommand(command.command, ...((command.arguments ?? []) as unknown[]));
		const summary = await shown;
		assert.equal(summary.heading, 'no-self-use PLR6301');
		assert.equal(summary.location, 'no_self_use.py:5');
		assert.equal(summary.fixability, "Ruff can't safely fix this, so it needs your judgement.");
		assert.equal(summary.documentationLabel, 'Ruff 0.17.6 documentation');
		assert.equal(summary.outdatedNotice, null);

		const editor = vscode.window.activeTextEditor;
		assert.ok(editor, 'focus is not in an editor');
		assert.equal(editor.document.uri.fsPath, finding.file);
		assert.equal(editor.selection.start.line, finding.range.start.line - 1);
		const webviewPanel = api.panel.webviewPanel;
		assert.ok(webviewPanel, 'the panel is not open');
		assert.notEqual(webviewPanel.viewColumn, editor.viewColumn);
	});

	test('a save rescans the file, and the tree follows', async () => {
		const name = 'e2e_rescan.py';
		const row = () => treeRows().find((r) => r.label === name);
		writeFileSync(file(name), 'def hello():\n    print("hello")\n');
		try {
			await waitFor(api.store.onDidChange, () => inFile(name).length === 1, 'the new file to be analysed');
			assert.deepEqual(api.store.fileState(file(name)), { kind: 'analysed' });
			assert.equal(api.store.savedAnalysis(file(name))?.status, 'complete');
			assert.equal(row()?.description, '1');

			const document = await vscode.workspace.openTextDocument(file(name));
			const editor = await vscode.window.showTextDocument(document);
			await editor.edit((edit) => {
				edit.insert(new vscode.Position(2, 0), '    print("again")\n');
			});
			await waitFor(
				api.store.onDidChange,
				() => api.store.fileState(file(name))?.kind === 'unsaved',
				'the unsaved state',
			);
			assert.equal(row()?.description, '1 · unsaved changes');
			assert.equal(inFile(name).length, 1, 'reanalysed while unsaved');

			await document.save();
			await waitFor(api.store.onDidChange, () => inFile(name).length === 2, 'the save to rescan the file');
			assert.deepEqual(api.store.fileState(file(name)), { kind: 'analysed' });
			assert.equal(api.store.savedAnalysis(file(name))?.status, 'complete');
			assert.deepEqual(api.store.status, { kind: 'ready', analysedFileCount: 5 });
			assert.equal(row()?.description, '2');
			assert.equal(ourDiagnostics(file(name)).length, 2);
		} finally {
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			rmSync(file(name), { force: true });
		}
		await waitFor(
			api.store.onDidChange,
			() => api.store.fileState(file(name)) === undefined,
			'the deleted file to be forgotten',
		);
		assert.equal(row(), undefined);
		assert.deepEqual(inFile(name), []);
	});

	test('diagnostics appear only for findings that need judgement', async () => {
		// Every demo finding in the fixture needs judgement: one diagnostic each.
		const published = (name: string) =>
			ourDiagnostics(file(name))
				.map((d) => `${String(typeof d.code === 'object' ? d.code.value : d.code)} Ln ${d.range.start.line + 1}`)
				.sort();
		const found = (name: string) =>
			inFile(name)
				.map((f) => `${f.smellType.code} Ln ${f.range.start.line}`)
				.sort();
		for (const name of ['complexity.py', 'no_self_use.py', 'print_usage.py']) {
			assert.deepEqual(published(name), found(name), name);
		}
		assert.ok(
			ourDiagnostics(file('print_usage.py')).every((d) => d.severity === vscode.DiagnosticSeverity.Information),
		);

		// F401 (unused import) has a safe fix: it shows in the tree with no diagnostic.
		const name = 'e2e_safe_fix.py';
		const settings = () => vscode.workspace.getConfiguration(SETTINGS.section);
		writeFileSync(file(name), 'import os\n\n\ndef hello():\n    print("hello")\n');
		try {
			await settings().update(SETTINGS.extraSmellTypes, ['F401'], vscode.ConfigurationTarget.Global);
			await waitFor(
				api.store.onDidChange,
				() => inFile(name).some((f) => f.smellType.code === 'F401'),
				'the F401 finding in the new file',
			);
			const unused = inFile(name).find((f) => f.smellType.code === 'F401');
			const print = inFile(name).find((f) => f.smellType.code === 'T201');
			assert.ok(unused && print);
			assert.equal(fixability(unused), 'canFix');
			assert.equal(fixability(print), 'needsJudgement');
			assert.deepEqual(published(name), [`T201 Ln ${print.range.start.line}`]);

			// Only the rescan for the reset setting drops F401 while the file exists.
			await settings().update(SETTINGS.extraSmellTypes, undefined, vscode.ConfigurationTarget.Global);
			await waitFor(
				api.store.onDidChange,
				() => api.store.status.kind === 'ready' && !inFile(name).some((f) => f.smellType.code === 'F401'),
				'the rescan without F401',
			);
			assert.deepEqual(found(name), [`T201 Ln ${print.range.start.line}`]);
		} finally {
			await settings().update(SETTINGS.extraSmellTypes, undefined, vscode.ConfigurationTarget.Global);
			rmSync(file(name), { force: true });
		}
		await waitFor(
			api.store.onDidChange,
			() => api.store.fileState(file(name)) === undefined,
			'the deleted file to be forgotten',
		);
		assert.deepEqual(ourDiagnostics(file(name)), []);
	});
});
