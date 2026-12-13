// The finding panel's Explain and Suggest change states, in the
// extension host, on prepared application states from
// test/fixtures/scenarios/panel. ApplicationStandIn stands in for the real
// application; no investigation, validation or review implementation is
// imported. Every assertion on the page comes from the webview's own
// 'rendered' report, read back from its DOM under the panel's CSP.
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { ApplicationStandIn } from '../../src/application/standIn';
import type { Finding } from '../../src/domain';
import { FakeFindingsStore, sampleFindings } from '../../src/domain/testing/fakeFindingsStore';
import { DocumentationPanel } from '../../src/panel/controller';
import type { RenderedSummary } from '../../src/panel/messages';
import { revealEvidence } from '../../src/panel/navigation';
import { explained, idle, preparedEvidence, running, suggested } from '../unit/panelStates';
import { nextEvent } from './helpers';

const EXTENSION_ID = 'smell-coach.smell-coach';
// Every control the page may offer. No Apply, no scenario selector.
const KNOWN_ACTIONS = new Set([
	'revealLocation',
	'retryDocumentation',
	'explain',
	'suggest',
	'cancel',
	'preview',
	'revealEvidence',
]);

suite('Finding panel: Explain and Suggest change', () => {
	let extensionUri: vscode.Uri;
	let store: FakeFindingsStore;
	let printFinding: Finding;
	let complexityFinding: Finding;
	let application: ApplicationStandIn;
	let panel: DocumentationPanel;
	const calls: string[] = [];

	const rendered = (matches: (s: RenderedSummary) => boolean, what: string) =>
		nextEvent(panel.onDidRender, matches, what);
	const openFile = (finding: Finding) =>
		vscode.window.showTextDocument(vscode.Uri.file(finding.file), { viewColumn: vscode.ViewColumn.One });

	suiteSetup(async () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension);
		await extension.activate();
		extensionUri = extension.extensionUri;
		const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		assert.ok(folder);
		const findings = sampleFindings(folder);
		[printFinding, , , complexityFinding] = findings as [Finding, Finding, Finding, Finding];
		store = new FakeFindingsStore({
			findings,
			documentation: new Map([['T201', '## What it does\n\nChecks for `print`.']]),
		});
	});

	setup(() => {
		calls.length = 0;
		application = new ApplicationStandIn(idle(printFinding), {
			explain: () => (calls.push('explain'), Promise.resolve()),
			suggest: () => (calls.push('suggest'), Promise.resolve()),
			cancel: () => calls.push('cancel'),
			preview: () => (calls.push('preview'), Promise.resolve()),
		});
		panel = new DocumentationPanel(extensionUri, store, application);
	});

	teardown(async () => {
		panel.dispose();
		application.dispose();
		for (const document of vscode.workspace.textDocuments.filter((d) => d.isDirty)) {
			await vscode.window.showTextDocument(document);
			await vscode.commands.executeCommand('workbench.action.files.revert');
		}
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	// Shows the print finding with its documentation, then applies a state.
	async function showWith(
		state: Parameters<ApplicationStandIn['setState']>[0],
		ready: (s: RenderedSummary) => boolean,
	) {
		await openFile(printFinding);
		const documented = rendered((s) => s.documentationState === 'ready', 'the documentation');
		await panel.show(printFinding);
		await documented;
		const drawn = rendered(ready, 'the prepared state');
		application.setState(state);
		return drawn;
	}

	test('shows documentation and the two actions before any investigation', async () => {
		await openFile(printFinding);
		const drawn = rendered((s) => s.documentationState === 'ready', 'the documentation');
		await panel.show(printFinding);
		const summary = await drawn;
		assert.equal(summary.documentationLabel, 'Ruff 0.17.6 documentation');
		assert.equal(summary.documentationOpen, true);
		assert.deepEqual(summary.actions, ['revealLocation', 'explain', 'suggest']);
		assert.equal(summary.explanation, null);
	});

	test('a finished explanation becomes the main content, with evidence and documentation one click away', async () => {
		const summary = await showWith(explained(printFinding), (s) => s.explanation === 'conclusion');
		assert.deepEqual(summary.evidence, ['print_usage.py:4–5', 'print_usage.py:9']);
		assert.equal(summary.documentationLabel, 'Ruff 0.17.6 documentation');
		assert.equal(summary.documentationOpen, false);
		assert.deepEqual(summary.actions, ['revealLocation', 'explain', 'suggest', 'revealEvidence']);
		assert.equal(summary.announcement, 'Explanation ready.');

		// The steps of the run behind it stay listed, when the panel opened
		// mid-run and when the same finding is shown again.
		const ran = running(printFinding, 'explanation');
		const listed = () => panel.view?.investigation?.explanation?.steps.length;
		panel.dispose();
		application.setState(ran);
		panel = new DocumentationPanel(extensionUri, store, application);
		await panel.show(printFinding);
		application.setState(explained(printFinding));
		const count = ran.explanation.kind === 'running' ? ran.explanation.steps.length : 0;
		assert.ok(count > 0);
		assert.equal(listed(), count);
		await panel.show(printFinding);
		assert.equal(listed(), count);
	});

	test('progress offers Cancel, and a cancelled run keeps its completed steps without a result', async () => {
		const progress = await showWith(running(printFinding, 'explanation'), (s) => s.explanation === 'running');
		assert.deepEqual(progress.actions, ['revealLocation', 'cancel']);
		assert.equal(progress.announcement, 'Explaining…');

		const steps = running(printFinding, 'explanation').explanation;
		assert.equal(steps.kind, 'running');
		const cancelled = rendered((s) => s.explanation === 'cancelled', 'the cancelled state');
		application.setState({ ...idle(printFinding), explanation: { kind: 'cancelled', steps: steps.steps.slice(0, 2) } });
		const summary = await cancelled;
		assert.deepEqual(summary.notices, ['Explain was cancelled. Nothing was concluded from the steps that ran.']);
		assert.equal(summary.documentationOpen, true);
		assert.equal(summary.announcement, 'Explain cancelled.');

		const failed = rendered((s) => s.suggestion === 'failed', 'the failed state');
		application.setState({
			...idle(printFinding),
			suggestion: { kind: 'failed', message: 'The investigation ran out of time.', steps: [] },
		});
		assert.deepEqual((await failed).notices, ['The investigation ran out of time.Try Suggest change again.']);
	});

	test('Preview change is offered only when the application allows it; there is no Apply', async () => {
		const blocked = await showWith(
			suggested(printFinding, ['passed', 'failed', 'notRun']),
			(s) => s.suggestion === 'suggested',
		);
		assert.deepEqual(blocked.checks, [
			'Python syntax: Passed',
			'Selected finding removed: Failed',
			'No new findings of the selected smell type: Not run',
		]);
		assert.equal(blocked.actions.includes('preview'), false);

		const allowed = rendered((s) => s.actions.includes('preview'), 'an enabled Preview change');
		application.setState(suggested(printFinding));
		const summary = await allowed;
		assert.deepEqual(
			summary.actions.filter((action) => !KNOWN_ACTIONS.has(action)),
			[],
		);
		assert.equal(summary.announcement, 'Suggested change ready. All required checks passed.');
	});

	test('outdated results say so and block preview', async () => {
		const summary = await showWith(
			suggested(printFinding, undefined, { canPreview: true, current: false }),
			(s) => s.suggestion === 'suggested',
		);
		assert.equal(summary.actions.includes('preview'), false);
		assert.ok(
			summary.notices.includes('The code changed since this suggestion. Suggest change again before previewing.'),
		);
	});

	test('selecting, saving and rescanning start no investigation', async () => {
		const editor = await openFile(printFinding);
		await panel.show(printFinding);
		assert.equal(application.state.finding, printFinding);
		await editor.edit((edit) => {
			edit.insert(new vscode.Position(0, 0), ' ');
		});
		await editor.edit((edit) => {
			edit.delete(new vscode.Range(0, 0, 0, 1));
		});
		await editor.document.save();
		store.setFindings([...store.findings]);
		await panel.show(complexityFinding);
		assert.deepEqual(calls, []);
	});

	test('follows a finding selected by a tree or diagnostic action, leaving focus in the editor', async () => {
		await openFile(printFinding);
		await panel.show(printFinding);
		// What the registered Explain command does before it explains.
		const followed = rendered((s) => s.heading === 'complex-structure C901', 'the selected finding');
		application.select(complexityFinding);
		await followed;
		assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, printFinding.file);
		// Dismissed mid-investigation, the panel stays closed through progress;
		// only a new selection brings it back.
		const dismiss = (): void => {
			panel.webviewPanel?.dispose();
		};
		const progress = rendered((s) => s.explanation === 'running', 'Explain running');
		application.setState(running(complexityFinding, 'explanation'));
		await progress;
		dismiss();
		application.setState(running(complexityFinding, 'explanation'));
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(panel.webviewPanel, undefined);
		// Explain started again from the tree, or another finding, reopens it.
		application.setState(idle(complexityFinding));
		const restarted = rendered((s) => s.explanation === 'running', 'Explain started again');
		application.setState(running(complexityFinding, 'explanation'));
		await restarted;
		dismiss();
		const reopened = rendered((s) => s.heading === 'print T201', 'the next selected finding');
		application.select(printFinding);
		await reopened;
		// A rescan reports the finding again with a new message and end: the
		// same id, but another report. Following it drops the old warning.
		const refreshed = (from: Finding, note: string): Finding => ({
			...from,
			message: `${from.message} (${note})`,
			range: { start: from.range.start, end: { ...from.range.end, column: from.range.end.column + 1 } },
		});
		const originalFindings = store.findings;
		const rescan = (finding: Finding) => {
			store.setFindings(originalFindings.map((f) => (f === printFinding ? finding : f)));
		};
		try {
			const report = refreshed(printFinding, 'rescanned');
			const stale = rendered((s) => s.outdatedNotice !== null, 'the old report outdated');
			rescan(report);
			await stale;
			const current = rendered((s) => s.outdatedNotice === null, 'the refreshed report');
			application.select(report);
			await current;
			// Showing a refreshed report explicitly selects it in the application.
			const again = refreshed(report, 'again');
			rescan(again);
			await panel.show(again);
			assert.equal(application.state.finding, again);
			assert.equal(panel.view?.outdated, false);
		} finally {
			store.setFindings(originalFindings);
		}
		// A panel opened on a run already in progress, then dismissed before
		// its next step, stays closed: that run is not a new start.
		panel.dispose();
		application.setState(running(printFinding, 'explanation'));
		panel = new DocumentationPanel(extensionUri, store, application);
		await panel.show(printFinding);
		dismiss();
		application.setState(running(printFinding, 'explanation'));
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(panel.webviewPanel, undefined);
	});

	test('evidence opens the cited lines in a text editor, not over the panel', async () => {
		await openFile(printFinding);
		await panel.show(printFinding);
		const [evidence] = preparedEvidence(printFinding);
		assert.ok(evidence);
		const editor = await revealEvidence(evidence);
		assert.equal(vscode.window.activeTextEditor, editor);
		assert.equal(editor.document.uri.fsPath, printFinding.file);
		assert.deepEqual(
			[editor.selection.start.line, editor.selection.end.line, editor.selection.end.character],
			[3, 4, editor.document.lineAt(4).text.length],
		);
		assert.notEqual(editor.viewColumn, panel.webviewPanel?.viewColumn);
		// With the panel the only group, the file opens beside it, not over it.
		const texts = vscode.window.tabGroups.all.flatMap((group) =>
			group.tabs.filter((tab) => tab.input instanceof vscode.TabInputText),
		);
		await vscode.window.tabGroups.close(texts);
		assert.equal(vscode.window.tabGroups.all.length, 1);
		const beside = await revealEvidence(evidence);
		assert.notEqual(beside.viewColumn, panel.webviewPanel?.viewColumn);
		assert.equal(panel.webviewPanel?.visible, true);
	});

	test('renders the same in light, dark and high-contrast themes', async () => {
		const workbench = vscode.workspace.getConfiguration('workbench');
		const original = workbench.inspect<string>('colorTheme')?.globalValue;
		try {
			const first = await showWith(suggested(printFinding), (s) => s.suggestion === 'suggested');
			for (const theme of [
				'Default Light Modern',
				'Default Dark Modern',
				'Default High Contrast',
				'Default High Contrast Light',
			]) {
				await workbench.update('colorTheme', theme, vscode.ConfigurationTarget.Global);
				// A theme change reloads nothing; redraw the same state.
				const again = rendered((s) => s.suggestion === 'suggested', `the panel in ${theme}`);
				application.setState(suggested(printFinding));
				const summary = await again;
				assert.deepEqual([summary.checks, summary.actions], [first.checks, first.actions], theme);
			}
		} finally {
			await workbench.update('colorTheme', original, vscode.ConfigurationTarget.Global);
		}
	});
});
