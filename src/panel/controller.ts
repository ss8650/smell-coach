// Built from the webview patterns of the VS Code extension guide.
import * as vscode from 'vscode';
import type {
	ApplicationViewState,
	Finding,
	FindingApplication,
	FindingsStore,
	InvestigationStep,
	OperationView,
} from '../domain';
import { isOutdated } from '../domain';
import { panelHtml, type PanelResources } from './html';
import { dispatchIntention, isInvestigationAction } from './intentions';
import { investigationView, sameFinding, type RetainedSteps } from './investigationView';
import { parseWebviewMessage, type ActionMessage, type RenderedSummary, type UpdateMessage } from './messages';
import {
	loadingDocumentation,
	panelView,
	readyDocumentation,
	unavailableDocumentation,
	type DocumentationView,
	type PanelView,
} from './view';

export const PANEL_VIEW_TYPE = 'smellCoach.documentation';

// Keep codicon.css, codicon.ttf and the package LICENSE allowed by .vscodeignore.
const CODICONS_DIST = ['node_modules', '@vscode', 'codicons', 'dist'] as const;

interface Shown {
	readonly finding: Finding;
	documentation: DocumentationView;
	// Ignore documentation responses from superseded requests.
	readonly request: number;
}

const started = (previous: OperationView<unknown> | undefined, next: OperationView<unknown>): boolean =>
	next.kind === 'running' && previous?.kind !== 'running';

export class DocumentationPanel implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;
	private shown: Shown | undefined;
	private requests = 0;
	// Keep steps for completed results even when the panel was closed.
	private retained: RetainedSteps = {};
	private retainedFor: Finding | undefined;
	// Remember the last selection while closed so progress cannot reopen the panel.
	private followed: Finding | undefined;
	// The application state last seen, to tell a new start from progress.
	private seen: ApplicationViewState | undefined;
	private readonly renderedEmitter = new vscode.EventEmitter<RenderedSummary>();
	private readonly disposables: { dispose(): void }[] = [];

	readonly onDidRender = this.renderedEmitter.event;

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly store: FindingsStore,
		private readonly application?: FindingApplication,
	) {
		const refreshIf = (uri: vscode.Uri) => {
			if (this.shown?.finding.file === uri.fsPath) {
				this.update();
			}
		};
		this.disposables.push(
			this.renderedEmitter,
			store.onDidChange(() => {
				this.update();
			}),
			vscode.workspace.onDidChangeTextDocument((e) => {
				refreshIf(e.document.uri);
			}),
			vscode.workspace.onDidSaveTextDocument((d) => {
				refreshIf(d.uri);
			}),
			vscode.workspace.onDidCloseTextDocument((d) => {
				refreshIf(d.uri);
			}),
		);
		if (application !== undefined) {
			// An operation already in progress should not reopen the panel.
			this.seen = application.state;
			this.retain(application.state);
			this.disposables.push(
				application.onDidChange(() => {
					this.applicationChanged(application);
				}),
			);
		}
	}

	get webviewPanel(): vscode.WebviewPanel | undefined {
		return this.panel;
	}

	get view(): PanelView | undefined {
		return this.shown === undefined ? undefined : this.currentView(this.shown);
	}

	async show(finding: Finding): Promise<void> {
		await this.showFinding(finding, true);
	}

	private async showFinding(finding: Finding, focusEditor: boolean): Promise<void> {
		const shown: Shown = { finding, documentation: loadingDocumentation(finding), request: ++this.requests };
		this.shown = shown;
		this.followed = finding;
		if (this.application !== undefined && !sameFinding(this.application.state.finding, finding)) {
			this.application.select(finding);
		}
		if (this.panel === undefined) {
			this.panel = this.createPanel(this.currentView(shown));
		} else {
			this.update();
			this.panel.reveal(undefined, true);
		}
		if (focusEditor) {
			await this.focusEditor(finding);
		}
		await this.loadDocumentation(shown);
	}

	private applicationChanged(application: FindingApplication): void {
		const state = application.state;
		const previous = this.seen;
		this.seen = state;
		this.retain(state);
		if (state.finding !== undefined && !sameFinding(state.finding, this.followed)) {
			void this.showFinding(state.finding, false);
			return;
		}
		if (this.shown === undefined) {
			// An explicit restart reopens the panel for the same finding.
			if (
				state.finding !== undefined &&
				(started(previous?.explanation, state.explanation) || started(previous?.suggestion, state.suggestion))
			) {
				void this.showFinding(state.finding, false);
			}
			return;
		}
		this.update();
	}

	// A run's steps are kept once it finishes; a new finding or an idle
	// operation drops them.
	private retain(state: ApplicationViewState): void {
		const previous = sameFinding(state.finding, this.retainedFor) ? this.retained : {};
		this.retainedFor = state.finding;
		const keep = (operation: OperationView<unknown>, steps: readonly InvestigationStep[] | undefined) =>
			operation.kind === 'running' ? operation.steps : operation.kind === 'idle' ? undefined : steps;
		const explanation = keep(state.explanation, previous.explanation);
		const suggestion = keep(state.suggestion, previous.suggestion);
		this.retained = {
			...(explanation === undefined ? {} : { explanation }),
			...(suggestion === undefined ? {} : { suggestion }),
		};
	}

	dispose(): void {
		this.panel?.dispose();
		for (const disposable of this.disposables.splice(0)) {
			disposable.dispose();
		}
	}

	private createPanel(view: PanelView): vscode.WebviewPanel {
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		const webviewAssets = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
		const codicons = vscode.Uri.joinPath(this.extensionUri, ...CODICONS_DIST);
		const panel = vscode.window.createWebviewPanel(
			PANEL_VIEW_TYPE,
			view.title,
			{ viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
			{ enableScripts: true, localResourceRoots: [media, webviewAssets, codicons] },
		);
		const webview = panel.webview;
		// Registered before the page loads, so its ready message can't be missed.
		const listener = webview.onDidReceiveMessage((message: unknown) => {
			this.receive(message);
		});
		panel.onDidDispose(() => {
			listener.dispose();
			this.panel = undefined;
			this.shown = undefined;
		});
		const resources: PanelResources = {
			cspSource: webview.cspSource,
			scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(webviewAssets, 'panel.js')).toString(),
			styleUri: webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css')).toString(),
			codiconsUri: webview.asWebviewUri(vscode.Uri.joinPath(codicons, 'codicon.css')).toString(),
		};
		webview.html = panelHtml(resources, view);
		return panel;
	}

	private receive(raw: unknown): void {
		const message = parseWebviewMessage(raw);
		switch (message?.type) {
			case 'ready':
				this.post(this.view);
				return;
			case 'rendered':
				this.renderedEmitter.fire(message.summary);
				return;
			case 'action':
				void this.act(message);
				return;
			case undefined:
				return;
		}
	}

	private async act(message: ActionMessage): Promise<void> {
		const shown = this.shown;
		if (shown?.request !== message.view) {
			return;
		}
		if (isInvestigationAction(message)) {
			if (this.application !== undefined) {
				try {
					await dispatchIntention(this.application, { finding: shown.finding, revision: shown.request }, message);
				} catch (error) {
					void vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
				}
			}
			return;
		}
		switch (message.action) {
			case 'revealLocation':
				await this.revealLocation(shown.finding);
				return;
			case 'retryDocumentation': {
				const retry: Shown = {
					finding: shown.finding,
					documentation: loadingDocumentation(shown.finding),
					request: ++this.requests,
				};
				this.shown = retry;
				this.update();
				await this.loadDocumentation(retry);
				return;
			}
		}
	}

	private async loadDocumentation(shown: Shown): Promise<void> {
		let documentation: DocumentationView;
		try {
			documentation = readyDocumentation(await this.store.documentation(shown.finding));
		} catch (error) {
			documentation = unavailableDocumentation(shown.finding, error);
		}
		if (this.shown?.request === shown.request) {
			this.shown.documentation = documentation;
			this.update();
		}
	}

	private currentView(shown: Shown): PanelView {
		const investigation =
			this.application === undefined
				? undefined
				: investigationView(shown.finding, this.application.state, this.retained);
		return panelView(shown.finding, this.isOutdated(shown.finding), shown.documentation, investigation, shown.request);
	}

	// A rescan can mark the file analysed while this panel still holds an old
	// finding. Keep its warning until a current finding is selected; matching
	// findings across edits belongs to the analyzer adapter.
	private isOutdated(finding: Finding): boolean {
		return (
			!this.store.findings.some((current) => sameFinding(current, finding)) ||
			isOutdated(this.store.fileState(finding.file)) ||
			vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.fsPath === finding.file)
		);
	}

	private update(): void {
		const view = this.view;
		if (this.panel === undefined || view === undefined) {
			return;
		}
		this.panel.title = view.title;
		this.post(view);
	}

	private post(view: PanelView | undefined): void {
		if (this.panel === undefined || view === undefined) {
			return;
		}
		const message: UpdateMessage = { type: 'update', view };
		// A hidden page drops the message; it asks again with 'ready' when shown.
		void this.panel.webview.postMessage(message);
	}

	// Focus goes back to the editor showing the finding, so the panel never
	// takes the keyboard away from the code.
	private async focusEditor(finding: Finding): Promise<void> {
		const editor = this.visibleEditor(finding.file);
		if (editor !== undefined) {
			await vscode.window.showTextDocument(editor.document, editor.viewColumn, false);
		}
	}

	private async revealLocation(finding: Finding): Promise<void> {
		const { start, end } = finding.range;
		const selection = new vscode.Range(start.line - 1, start.column - 1, end.line - 1, end.column - 1);
		const editor = this.visibleEditor(finding.file);
		const otherColumn =
			this.panel?.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
		const shown = await vscode.window.showTextDocument(vscode.Uri.file(finding.file), {
			viewColumn: editor?.viewColumn ?? otherColumn,
			selection,
			preserveFocus: false,
		});
		shown.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
	}

	private visibleEditor(file: string): vscode.TextEditor | undefined {
		return vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === file);
	}
}
