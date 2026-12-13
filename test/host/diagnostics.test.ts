// Diagnostics and the "Show smell documentation" code action, in the
// extension host. Each test runs its own feature on its own FakeFindingsStore
// over files in a temporary folder, so the extension's own instance (on the
// fixture workspace) never shows up in these assertions.
import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS, DIAGNOSTIC_SOURCE } from '../../src/contributions';
import type { Finding } from '../../src/domain';
import { FakeFindingsStore, sampleFindings } from '../../src/domain/testing/fakeFindingsStore';
import {
	createDiagnostics,
	EXPLAIN_TITLE,
	SHOW_DOCUMENTATION_TITLE,
	SUGGEST_CHANGE_TITLE,
	type DiagnosticsFeature,
} from '../../src/diagnostics';
import { emptyApplicationState } from '../../src/application/standIn';

// Long enough for every sample finding's range (the last is on line 18).
const SOURCE = Array.from({ length: 25 }, (_, i) => `x${i} = print(${i})  # line ${i + 1}`).join('\n');

suite('Diagnostics', () => {
	let folder: string;
	let findings: Finding[];
	let store: FakeFindingsStore;
	let feature: DiagnosticsFeature;

	const uriOf = (name: string) => vscode.Uri.file(path.join(folder, name));
	const published = (name: string) => feature.controller.collection.get(uriOf(name)) ?? [];

	// Deleting through a WorkspaceEdit moves the file to the trash, which the
	// headless test host doesn't have.
	const files = () => vscode.workspace.getConfiguration('files');
	let enableTrash: boolean | undefined;
	suiteSetup(async () => {
		enableTrash = files().inspect<boolean>('enableTrash')?.globalValue;
		await files().update('enableTrash', false, vscode.ConfigurationTarget.Global);
	});
	suiteTeardown(async () => {
		await files().update('enableTrash', enableTrash, vscode.ConfigurationTarget.Global);
	});

	setup(() => {
		folder = mkdtempSync(path.join(tmpdir(), 'smell-coach-diagnostics-'));
		findings = sampleFindings(folder);
		for (const file of new Set(findings.map((f) => f.file))) {
			writeFileSync(file, SOURCE);
		}
		store = new FakeFindingsStore({ findings });
		feature = createDiagnostics(store);
	});

	teardown(async () => {
		feature.dispose();
		store.dispose();
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		rmSync(folder, { recursive: true, force: true });
	});

	test('publishes needs-judgement findings only, as Information from SmellCoach', () => {
		const all = [...published('print_usage.py'), ...published('no_self_use.py'), ...published('complexity.py')];
		assert.deepEqual(all.map((d) => d.code).sort(), ['C901', 'PLR6301', 'T201', 'T201']);
		for (const diagnostic of all) {
			assert.equal(diagnostic.severity, vscode.DiagnosticSeverity.Information);
			assert.equal(diagnostic.source, DIAGNOSTIC_SOURCE);
		}
		// complexity.py's PLR5501 has a safe analyzer fix, so only C901 is there.
		assert.deepEqual(
			published('complexity.py').map((d) => d.code),
			['C901'],
		);
		const [first] = published('print_usage.py');
		assert.ok(first);
		assert.deepEqual([first.range.start.line, first.range.start.character, first.range.end.character], [4, 4, 9]);
		assert.equal(first.message, '`print` found');
		// The editor sees them too.
		assert.equal(vscode.languages.getDiagnostics(uriOf('print_usage.py')).length, 2);
	});

	test('updates and clears with store changes', () => {
		store.setFindings(findings.filter((f) => f.file.endsWith('print_usage.py')));
		assert.equal(published('print_usage.py').length, 2);
		assert.equal(published('no_self_use.py').length, 0);
		assert.equal(published('complexity.py').length, 0);

		store.setFindings(findings.map((f) => (f.id === 'sample-1' ? { ...f, analyzerFix: 'safe' as const } : f)));
		assert.equal(published('print_usage.py').length, 1);
		assert.equal(published('no_self_use.py').length, 1);

		store.setFindings([]);
		assert.equal(feature.controller.collection.has(uriOf('print_usage.py')), false);
	});

	test('leaves unchanged files alone on a store change', () => {
		const before = published('no_self_use.py')[0];
		store.setFindings(findings.filter((f) => f.id !== 'sample-1'));
		assert.equal(published('print_usage.py').length, 1);
		// Same diagnostic object: the file was not republished.
		assert.equal(published('no_self_use.py')[0], before);
	});

	test('clears a file deleted in VS Code, until it is created again', async () => {
		const edit = new vscode.WorkspaceEdit();
		edit.deleteFile(uriOf('print_usage.py'));
		assert.ok(await vscode.workspace.applyEdit(edit));
		assert.equal(published('print_usage.py').length, 0);
		// A store change from before the store dropped the file doesn't bring it back.
		store.setFindings([...findings]);
		assert.equal(published('print_usage.py').length, 0);
		assert.equal(published('no_self_use.py').length, 1);

		const create = new vscode.WorkspaceEdit();
		create.createFile(uriOf('print_usage.py'), { contents: new TextEncoder().encode(SOURCE) });
		assert.ok(await vscode.workspace.applyEdit(create));
		assert.equal(published('print_usage.py').length, 2);
	});

	test('clears a removed workspace folder, until it is added again', () => {
		feature.controller.clearWorkspaceFolder(folder);
		assert.equal(published('print_usage.py').length, 0);
		assert.equal(published('complexity.py').length, 0);
		feature.controller.restore(uriOf('print_usage.py').fsPath);
		assert.equal(published('print_usage.py').length, 0);
		feature.controller.restoreWorkspaceFolder(folder);
		assert.equal(published('print_usage.py').length, 2);
	});

	// Code actions for the whole of a line, so they see every diagnostic on it.
	const actionsAt = async (name: string, line: number) => {
		const uri = uriOf(name);
		await vscode.window.showTextDocument(uri);
		const range = new vscode.Range(line, 0, line + 1, 0);
		return vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', uri, range);
	};

	test('offers "Show smell documentation" on our diagnostics, for the right finding', async () => {
		const actions = (await actionsAt('print_usage.py', 4)).filter((a) => a.title === SHOW_DOCUMENTATION_TITLE);
		assert.equal(actions.length, 1);
		const [action] = actions;
		assert.ok(action);
		assert.equal(action.kind?.value, vscode.CodeActionKind.QuickFix.value);
		assert.ok(action.command);
		assert.equal(action.command.command, COMMANDS.showDocumentation);
		const args = (action.command.arguments ?? []) as Finding[];
		assert.deepEqual(
			args.map((f) => f.id),
			['sample-1'],
		);
		// vscode.executeCodeActionProvider doesn't return an action's diagnostics, so
		// the action's link to our diagnostic is checked through its finding.

		const second = (await actionsAt('print_usage.py', 8)).find((a) => a.title === SHOW_DOCUMENTATION_TITLE);
		assert.equal((second?.command?.arguments?.[0] as Finding | undefined)?.id, 'sample-2');
	});

	test('keeps the right finding after unsaved edits move identical diagnostics', async () => {
		const editor = await vscode.window.showTextDocument(uriOf('print_usage.py'));
		assert.ok(
			await editor.edit((edit) => {
				edit.insert(new vscode.Position(0, 0), '\n'.repeat(4));
			}),
		);
		store.setFindings([...findings]);
		const actions = await actionsAt('print_usage.py', 8);
		const action = actions.find((candidate) => candidate.command?.command === COMMANDS.showDocumentation);
		assert.equal((action?.command?.arguments?.[0] as Finding | undefined)?.id, 'sample-1');
		const second = (await actionsAt('print_usage.py', 12)).find(
			(candidate) => candidate.command?.command === COMMANDS.showDocumentation,
		);
		assert.equal((second?.command?.arguments?.[0] as Finding | undefined)?.id, 'sample-2');
		const oldPosition = await actionsAt('print_usage.py', 4);
		assert.equal(
			oldPosition.filter((candidate) => candidate.command?.command === COMMANDS.showDocumentation).length,
			0,
		);
		await vscode.commands.executeCommand('undo');
		const restored = (await actionsAt('print_usage.py', 4)).find(
			(candidate) => candidate.command?.command === COMMANDS.showDocumentation,
		);
		assert.equal((restored?.command?.arguments?.[0] as Finding | undefined)?.id, 'sample-1');
	});

	test('restoring one file keeps deleted siblings cleared', () => {
		feature.controller.clear(folder);
		feature.controller.restore(uriOf('print_usage.py').fsPath);
		assert.equal(published('print_usage.py').length, 2);
		assert.equal(published('no_self_use.py').length, 0);
		store.setFindings([...findings]);
		assert.equal(published('complexity.py').length, 0);
	});

	test('recreating a directory restores only files that exist', () => {
		rmSync(folder, { recursive: true, force: true });
		feature.controller.clear(folder);
		mkdirSync(folder);
		writeFileSync(uriOf('print_usage.py').fsPath, SOURCE);
		feature.controller.restore(folder);
		assert.equal(published('print_usage.py').length, 2);
		assert.equal(published('no_self_use.py').length, 0);
		assert.equal(published('complexity.py').length, 0);
		store.setFindings([...findings]);
		assert.equal(published('no_self_use.py').length, 0);
	});

	test('offers nothing where there is no SmellCoach diagnostic', async () => {
		const collection = vscode.languages.createDiagnosticCollection('someoneElse');
		try {
			const uri = uriOf('complexity.py');
			const other = new vscode.Diagnostic(
				new vscode.Range(17, 8, 17, 10),
				'Use `elif`',
				vscode.DiagnosticSeverity.Hint,
			);
			other.source = 'Ruff';
			other.code = 'PLR5501';
			collection.set(uri, [other]);
			// Line 17 holds only PLR5501, which is safely fixable and so has no diagnostic of ours.
			const actions = await actionsAt('complexity.py', 17);
			assert.deepEqual(
				actions.filter((a) => a.command?.command === COMMANDS.showDocumentation),
				[],
			);
		} finally {
			collection.dispose();
		}
	});

	test('offers Explain and Suggest change beside the documentation while the application is available', async () => {
		const titles = async () =>
			(await actionsAt('print_usage.py', 4))
				.filter((a) => (a.command?.arguments?.[0] as Finding | undefined)?.id === 'sample-1')
				.map((a) => `${a.title} → ${a.command?.command ?? ''}`);
		assert.deepEqual(await titles(), [`${SHOW_DOCUMENTATION_TITLE} → ${COMMANDS.showDocumentation}`]);
		feature.dispose();
		feature = createDiagnostics(store, { state: { ...emptyApplicationState(), available: true } });
		assert.deepEqual(await titles(), [
			`${SHOW_DOCUMENTATION_TITLE} → ${COMMANDS.showDocumentation}`,
			`${EXPLAIN_TITLE} → ${COMMANDS.explain}`,
			`${SUGGEST_CHANGE_TITLE} → ${COMMANDS.suggestChange}`,
		]);
	});

	test('runs the panel command with the finding', async () => {
		const action = (await actionsAt('no_self_use.py', 4)).find((a) => a.title === SHOW_DOCUMENTATION_TITLE);
		const command = action?.command;
		assert.ok(command);
		const args = (command.arguments ?? []) as unknown[];
		// The panel's command is registered by the extension; running it must not fail.
		await vscode.commands.executeCommand(command.command, ...args);
	});
});
