// The documentation panel in the extension host, on the fixture workspace.
// The fake store serves recorded `ruff rule` output (Ruff 0.17.6). Every
// assertion on what the page shows comes from the webview's own 'rendered'
// report, read back from its DOM, so it also proves that the nonce'd external
// script ran under the panel's CSP.
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS } from '../../src/contributions';
import type { Finding } from '../../src/domain';
import { FakeFindingsStore, sampleFindings } from '../../src/domain/testing/fakeFindingsStore';
import { DocumentationPanel, PANEL_VIEW_TYPE } from '../../src/panel/controller';
import type { RenderedSummary } from '../../src/panel/messages';
import { nextEvent } from './helpers';

const EXTENSION_ID = 'smell-coach.smell-coach';
const OUTDATED = 'Line numbers may have moved. Save to rescan.';
const RECORDED = path.resolve(__dirname, '../../../test/fixtures/panel');

const recordedDocs = new Map(
	['T201', 'PLR6301', 'C901'].map((code) => [code, readFileSync(path.join(RECORDED, `ruff-rule-${code}.md`), 'utf8')]),
);

const rendered = (panel: DocumentationPanel, matches: (s: RenderedSummary) => boolean): Promise<RenderedSummary> =>
	nextEvent(panel.onDidRender, matches, 'the panel to render the expected view');

const documentationTabs = (): vscode.Tab[] =>
	vscode.window.tabGroups.all
		.flatMap((group) => group.tabs)
		.filter((tab) => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(PANEL_VIEW_TYPE));

suite('Documentation panel', () => {
	let extensionUri: vscode.Uri;
	let folder: string;
	let store: FakeFindingsStore;
	let panel: DocumentationPanel;
	let printFinding: Finding;
	let complexityFinding: Finding;
	let canFixFinding: Finding;

	suiteSetup(async () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension);
		await extension.activate();
		extensionUri = extension.extensionUri;
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		assert.ok(workspaceFolder);
		folder = workspaceFolder;
		const findings = sampleFindings(folder);
		[printFinding, , , complexityFinding, canFixFinding] = findings as [Finding, Finding, Finding, Finding, Finding];
		store = new FakeFindingsStore({ findings, documentation: recordedDocs });
	});

	setup(() => {
		panel = new DocumentationPanel(extensionUri, store);
	});

	teardown(async () => {
		panel.dispose();
		// Revert first: closing a dirty editor would wait on a save prompt.
		for (const document of vscode.workspace.textDocuments.filter((d) => d.isDirty)) {
			await vscode.window.showTextDocument(document);
			await vscode.commands.executeCommand('workbench.action.files.revert');
		}
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		store.setFileState(printFinding.file, { kind: 'analysed' });
	});

	const openFile = async (finding: Finding): Promise<vscode.TextEditor> =>
		vscode.window.showTextDocument(vscode.Uri.file(finding.file), { viewColumn: vscode.ViewColumn.One });

	test('shows the header and Ruff documentation for a finding', async () => {
		await openFile(printFinding);
		const shown = rendered(panel, (s) => s.documentationState === 'ready');
		await panel.show(printFinding);
		const summary = await shown;
		assert.equal(summary.heading, 'print T201');
		assert.equal(summary.location, 'print_usage.py:5');
		assert.equal(summary.fixability, "Ruff can't safely fix this, so it needs your judgement.");
		assert.equal(summary.documentationLabel, 'Ruff 0.17.6 documentation');
		assert.equal(summary.outdatedNotice, null);
	});

	test('reuses one panel across findings', async () => {
		await openFile(printFinding);
		const first = rendered(panel, (s) => s.heading === 'print T201' && s.documentationState === 'ready');
		await panel.show(printFinding);
		await first;
		const webviewPanel = panel.webviewPanel;
		assert.ok(webviewPanel);

		const second = rendered(panel, (s) => s.heading === 'complex-structure C901' && s.documentationState === 'ready');
		await panel.show(complexityFinding);
		const summary = await second;
		assert.equal(summary.location, 'complexity.py:4');
		assert.equal(panel.webviewPanel, webviewPanel);
		assert.equal(webviewPanel.title, 'complex-structure (C901)');
		assert.equal(documentationTabs().length, 1);
	});

	test('opens beside the editor and leaves focus in the editor', async () => {
		const editor = await openFile(printFinding);
		await panel.show(printFinding);
		assert.ok(panel.webviewPanel);
		assert.notEqual(panel.webviewPanel.viewColumn, editor.viewColumn);
		assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, printFinding.file);
	});

	test('shows the outdated notice while the file has unsaved changes', async () => {
		const editor = await openFile(printFinding);
		const fresh = rendered(panel, (s) => s.documentationState === 'ready');
		await panel.show(printFinding);
		assert.equal((await fresh).outdatedNotice, null);

		const dirty = rendered(panel, (s) => s.outdatedNotice !== null);
		await editor.edit((edit) => {
			edit.insert(new vscode.Position(0, 0), '\n');
		});
		assert.equal((await dirty).outdatedNotice, OUTDATED);

		const clean = rendered(panel, (s) => s.outdatedNotice === null);
		await vscode.commands.executeCommand('workbench.action.files.revert');
		await clean;
	});

	test('shows the outdated notice when the store says the file changed since analysis', async () => {
		await openFile(printFinding);
		await panel.show(printFinding);
		const outdated = rendered(panel, (s) => s.outdatedNotice !== null);
		store.setFileState(printFinding.file, { kind: 'unsaved' });
		assert.equal((await outdated).outdatedNotice, OUTDATED);
	});

	test('keeps a replaced or removed finding outdated until a current finding is selected', async () => {
		const originalFindings = store.findings;
		const moved: Finding = {
			...printFinding,
			id: 'moved-print',
			range: {
				start: { ...printFinding.range.start, line: 6 },
				end: { ...printFinding.range.end, line: 6 },
			},
		};
		try {
			await openFile(printFinding);
			const fresh = rendered(panel, (s) => s.documentationState === 'ready');
			await panel.show(printFinding);
			assert.equal((await fresh).outdatedNotice, null);

			store.setFileState(printFinding.file, { kind: 'unsaved' });
			store.setFindings(originalFindings.map((finding) => (finding === printFinding ? moved : finding)));
			const rescanned = rendered(panel, (s) => s.outdatedNotice === OUTDATED);
			store.setFileState(printFinding.file, { kind: 'analysed' });
			assert.equal((await rescanned).location, 'print_usage.py:5');
			assert.equal(panel.view?.outdated, true);

			const selected = rendered(panel, (s) => s.location === 'print_usage.py:6' && s.outdatedNotice === null);
			await panel.show(moved);
			await selected;

			const removed = rendered(panel, (s) => s.outdatedNotice === OUTDATED);
			store.setFindings(store.findings.filter((finding) => finding !== moved));
			assert.equal((await removed).location, 'print_usage.py:6');
		} finally {
			store.setFindings(originalFindings);
		}
	});

	test('says when the documentation is unavailable', async () => {
		await openFile(canFixFinding);
		const unavailable = rendered(panel, (s) => s.documentationState === 'unavailable');
		await panel.show(canFixFinding);
		const summary = await unavailable;
		assert.equal(summary.fixability, 'Ruff can fix this automatically.');
		assert.equal(summary.documentationLabel, null);
	});

	test('closing the panel resets it; the next finding opens a new one', async () => {
		await openFile(printFinding);
		await panel.show(printFinding);
		const first = panel.webviewPanel;
		assert.ok(first);
		first.dispose();
		assert.equal(panel.webviewPanel, undefined);

		const reopened = rendered(panel, (s) => s.heading === 'complex-structure C901');
		await panel.show(complexityFinding);
		await reopened;
		assert.ok(panel.webviewPanel);
		assert.notEqual(panel.webviewPanel, first);
	});

	test('the smellCoach.showDocumentation command opens the panel', async () => {
		await openFile(printFinding);
		await vscode.commands.executeCommand(COMMANDS.showDocumentation, printFinding);
		assert.equal(documentationTabs().length, 1);
		// A second call reuses it.
		await vscode.commands.executeCommand(COMMANDS.showDocumentation, complexityFinding);
		assert.equal(documentationTabs().length, 1);
	});
});
