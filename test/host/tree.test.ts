// The Code Smells tree and the status bar in the extension host, on the
// fixture workspace, against FakeFindingsStore.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS, FOCUS_FINDINGS_VIEW } from '../../src/contributions';
import { FakeFindingsStore, SAMPLE_SYNTAX_ERROR_FILE } from '../../src/domain/testing/fakeFindingsStore';
import { FindingsStatusBar, STATUS_BAR_MENU_COMMAND } from '../../src/statusBar';
import { trackCurrentFile, updateView, type ViewHeader } from '../../src/tree';
import { FindingsTreeProvider, OPEN_FINDING_COMMAND, OPEN_LOCATION_COMMAND } from '../../src/tree/provider';
import { itemLabel, waitFor } from './helpers';

const EXTENSION_ID = 'smell-coach.smell-coach';

function workspaceFolder(): string {
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	assert.ok(folder, 'no workspace folder open');
	return folder;
}

suite('Code Smells tree', () => {
	let store: FakeFindingsStore;
	let provider: FindingsTreeProvider;
	const subscriptions: { dispose(): void }[] = [];

	suiteSetup(async () => {
		await vscode.extensions.getExtension(EXTENSION_ID)?.activate();
	});

	setup(async () => {
		// Other suites share this host: start without their editors and panels.
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		store = FakeFindingsStore.withSamples(workspaceFolder());
		provider = new FindingsTreeProvider(store);
		subscriptions.push(
			provider,
			store.onDidChange(() => {
				provider.refresh();
			}),
		);
	});

	teardown(async () => {
		for (const subscription of subscriptions.splice(0)) {
			subscription.dispose();
		}
		store.dispose();
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('renders the fake store grouped by file and sorted by line', () => {
		const roots = provider.getChildren();
		const files = roots.map((node) => provider.getTreeItem(node));
		assert.deepEqual(files.map(itemLabel), ['complexity.py', 'no_self_use.py', 'print_usage.py', 'syntax_error.py']);
		assert.deepEqual(
			files.map((item) => item.description),
			['2', '1', '2', "Can't analyse: syntax error at Ln 4"],
		);
		assert.equal(files[0]?.collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
		assert.equal(files[3]?.collapsibleState, vscode.TreeItemCollapsibleState.None);
		assert.equal(files[3]?.command?.command, OPEN_LOCATION_COMMAND);

		const [prints] = roots.filter((node) => node.kind === 'file' && node.label === 'print_usage.py');
		assert.ok(prints);
		const rows = provider.getChildren(prints).map((node) => provider.getTreeItem(node));
		assert.deepEqual(
			rows.map((item) => [itemLabel(item), item.description]),
			[
				['`print` found (T201)', 'Ln 5'],
				['`print` found (T201)', 'Ln 9 · sometimes'],
			],
		);
		assert.equal(rows[0]?.command?.command, OPEN_FINDING_COMMAND);
		const child = provider.getChildren(prints)[0];
		assert.ok(child);
		assert.equal(provider.getParent(child), prints);
	});

	test('filters, view title and badge', () => {
		const header: ViewHeader = {};
		updateView(header, provider);
		assert.equal(header.title, 'Code Smells');
		assert.deepEqual(header.badge, { value: 5, tooltip: '5 code smells' });

		provider.filter = 'needsJudgement';
		updateView(header, provider);
		assert.equal(header.title, 'Code Smells: Needs judgement');
		assert.deepEqual(header.badge, { value: 4, tooltip: '4 code smells that need judgement' });

		provider.filter = 'currentFile';
		provider.currentFile = path.join(workspaceFolder(), 'complexity.py');
		updateView(header, provider);
		assert.equal(header.title, 'Code Smells: Current file');
		assert.deepEqual(header.badge, { value: 2, tooltip: '2 code smells in the current file' });
		assert.deepEqual(
			provider
				.getChildren()
				.map((node) => provider.getTreeItem(node))
				.map(itemLabel),
			['complexity.py'],
		);
		assert.equal(header.message, '');
	});

	test('the tree follows the store, and failures go in the message', () => {
		let fired = 0;
		subscriptions.push(provider.onDidChangeTreeData(() => fired++));
		const header: ViewHeader = {};

		store.setFindings([]);
		store.setFileState(path.join(workspaceFolder(), SAMPLE_SYNTAX_ERROR_FILE), undefined);
		updateView(header, provider);
		assert.equal(header.message, 'No code smells found in 4 files.');
		assert.equal(header.badge, undefined);

		store.setStatus({ kind: 'analyzerFailed', workspaceFolder: workspaceFolder(), message: 'Ruff failed: exit 2' });
		updateView(header, provider);
		assert.equal(header.message, 'Ruff failed: exit 2');
		const [link] = provider.getChildren().map((node) => provider.getTreeItem(node));
		assert.equal(link.command?.command, COMMANDS.showOutput);
		assert.equal(fired, 3);
	});

	test('a click reveals the finding, runs showDocumentation and leaves focus in the editor', async () => {
		const [finding] = store.findings.filter((item) => item.smellType.code === 'PLR6301');
		assert.ok(finding);
		await vscode.commands.executeCommand(OPEN_FINDING_COMMAND, finding);
		const editor = vscode.window.activeTextEditor;
		assert.ok(editor, 'focus is not in an editor');
		assert.equal(editor.document.uri.fsPath, finding.file);
		assert.equal(editor.selection.start.line, finding.range.start.line - 1);
		assert.equal(editor.selection.start.character, finding.range.start.column - 1);
		assert.equal(editor.document.lineAt(editor.selection.start.line).text.trim().startsWith('def total'), true);
	});

	test('a syntax-error row opens the file at the error', async () => {
		const file = path.join(workspaceFolder(), SAMPLE_SYNTAX_ERROR_FILE);
		await vscode.commands.executeCommand(OPEN_LOCATION_COMMAND, file, 4);
		const editor = vscode.window.activeTextEditor;
		assert.equal(editor?.document.uri.fsPath, file);
		assert.equal(editor.selection.start.line, 3);
	});

	test('the filter commands run', async () => {
		await vscode.commands.executeCommand(COMMANDS.filterCurrentFile);
		await vscode.commands.executeCommand(COMMANDS.filterNeedsJudgement);
		await vscode.commands.executeCommand(COMMANDS.filterAll);
	});

	test('Current file survives panel focus and clears when its tab closes', async () => {
		const file = path.join(workspaceFolder(), 'print_usage.py');
		await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
		provider.filter = 'currentFile';
		subscriptions.push(trackCurrentFile(provider));
		assert.equal(provider.model.count, 2);

		const panelFocused = waitFor(
			vscode.window.onDidChangeActiveTextEditor,
			() => vscode.window.activeTextEditor === undefined,
			'the webview panel to take focus from the editor',
		);
		const panel = vscode.window.createWebviewPanel('currentFileTest', 'Test panel', vscode.ViewColumn.Beside);
		subscriptions.push(panel);
		await panelFocused;
		assert.equal(provider.currentFile, file);
		assert.equal(provider.model.count, 2);

		const tab = vscode.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.find(({ input }) => input instanceof vscode.TabInputText && input.uri.fsPath === file);
		assert.ok(tab);
		const cleared = waitFor(
			provider.onDidChangeTreeData,
			() => provider.currentFile === undefined,
			'Current file to clear after its last tab closed',
		);
		await vscode.window.tabGroups.close(tab);
		await cleared;
		assert.equal(provider.currentFile, undefined);
		assert.equal(provider.model.count, 0);
		assert.equal(provider.model.message, 'Open a file to see its code smells.');
	});

	test('Current file stays selected while another tab for that file remains open', async () => {
		const file = path.join(workspaceFolder(), 'print_usage.py');
		const document = await vscode.workspace.openTextDocument(file);
		await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.One, preview: false });
		await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Two, preview: false });
		provider.filter = 'currentFile';
		subscriptions.push(trackCurrentFile(provider));
		const tabs = vscode.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.filter(({ input }) => input instanceof vscode.TabInputText && input.uri.fsPath === file);
		assert.equal(tabs.length, 2);
		await vscode.window.tabGroups.close(tabs[0]);
		assert.equal(provider.currentFile, file);
		assert.equal(provider.model.count, 2);
	});
});

suite('Status bar', () => {
	test('shows the store count, focuses the tree and warns on failure', async () => {
		const store = FakeFindingsStore.withSamples(workspaceFolder());
		const statusBar = new FindingsStatusBar(store);
		const background = (): vscode.ThemeColor | undefined => statusBar.item.backgroundColor;
		try {
			assert.equal(statusBar.item.text, `$(lightbulb) ${store.findings.length}`);
			assert.equal(statusBar.item.command, STATUS_BAR_MENU_COMMAND);
			assert.equal(background(), undefined);

			store.setFindings(store.findings.slice(1));
			assert.equal(statusBar.item.text, '$(lightbulb) 4');

			store.setStatus({ kind: 'analyzerMissing', workspaceFolder: workspaceFolder(), message: 'Not installed.' });
			assert.equal(statusBar.item.text, '$(warning) 4');
			assert.equal(background()?.id, 'statusBarItem.warningBackground');

			await vscode.commands.executeCommand(FOCUS_FINDINGS_VIEW);
		} finally {
			statusBar.dispose();
			store.dispose();
		}
	});
});
