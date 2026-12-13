import { statSync } from 'node:fs';
import * as vscode from 'vscode';
import { COMMANDS, DIAGNOSTIC_SOURCE } from '../contributions';
import { isWithin, type Disposable, type Finding, type FindingApplication, type FindingsStore } from '../domain';
import { trackRange, planDiagnostics, signature, SuppressedPaths, type DiagnosticSpec, type EditorRange } from './plan';

const QUICK_FIX_PREFIX = 'SmellCoach:';
export const SHOW_DOCUMENTATION_TITLE = `${QUICK_FIX_PREFIX} Show smell documentation`;
export const EXPLAIN_TITLE = `${QUICK_FIX_PREFIX} Explain with AI`;
export const SUGGEST_CHANGE_TITLE = `${QUICK_FIX_PREFIX} Suggest change with AI`;

const toRange = (range: EditorRange): vscode.Range =>
	new vscode.Range(range.startLine, range.startCharacter, range.endLine, range.endCharacter);

const fromRange = (range: vscode.Range): EditorRange => ({
	startLine: range.start.line,
	startCharacter: range.start.character,
	endLine: range.end.line,
	endCharacter: range.end.character,
});

function toDiagnostic(spec: DiagnosticSpec): vscode.Diagnostic {
	const diagnostic = new vscode.Diagnostic(toRange(spec.range), spec.message, vscode.DiagnosticSeverity.Information);
	diagnostic.source = DIAGNOSTIC_SOURCE;
	diagnostic.code = spec.code;
	return diagnostic;
}

export class DiagnosticsController implements Disposable {
	readonly collection: vscode.DiagnosticCollection;
	private readonly published = new Map<
		string,
		{ signature: string; specs: readonly DiagnosticSpec[]; trackedRanges: EditorRange[] }
	>();
	private readonly suppressed = new SuppressedPaths();
	private readonly removedWorkspaceFolders = new Set<string>();
	private readonly subscriptions: Disposable[];

	constructor(private readonly store: FindingsStore) {
		this.collection = vscode.languages.createDiagnosticCollection('smellCoach');
		this.subscriptions = [
			store.onDidChange(() => {
				this.refresh();
			}),
			vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
				const state = this.published.get(document.uri.fsPath);
				if (state) {
					const changes = contentChanges.map((change) => ({ range: fromRange(change.range), text: change.text }));
					state.trackedRanges = state.trackedRanges.map((range) => trackRange(range, changes));
				}
			}),
		];
		this.refresh();
	}

	refresh(): void {
		const planned = planDiagnostics(
			this.store.findings,
			(file) => this.suppressed.has(file) || [...this.removedWorkspaceFolders].some((folder) => isWithin(folder, file)),
		);
		for (const file of [...this.published.keys()]) {
			if (!planned.has(file)) {
				this.collection.delete(vscode.Uri.file(file));
				this.published.delete(file);
			}
		}
		for (const [file, specs] of planned) {
			const next = signature(specs);
			const previous = this.published.get(file);
			const unchanged = previous?.signature === next;
			// Republishing unchanged diagnostics could reset their positions in dirty files.
			if (!unchanged) {
				this.collection.set(vscode.Uri.file(file), specs.map(toDiagnostic));
			}
			// Keep tracked positions, but use the latest finding objects for actions.
			this.published.set(file, {
				signature: next,
				specs,
				trackedRanges: unchanged ? previous.trackedRanges : specs.map((spec) => spec.range),
			});
		}
	}

	clear(target: string): void {
		this.suppressed.add(target);
		this.refresh();
	}

	// Creation of a directory does not mean all its previous files returned.
	// Restore only files that exist; retain suppression for missing siblings.
	restore(target: string): void {
		const stat = statSync(target, { throwIfNoEntry: false });
		if (!stat) {
			return;
		}
		const files = stat.isDirectory()
			? this.store.findings.filter((finding) => isWithin(target, finding.file)).map((finding) => finding.file)
			: [target];
		let restored = false;
		for (const file of new Set(files)) {
			if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
				restored = this.suppressed.restore(file) || restored;
			}
		}
		if (restored) {
			this.refresh();
		}
	}

	clearWorkspaceFolder(target: string): void {
		this.removedWorkspaceFolders.add(target);
		this.refresh();
	}

	restoreWorkspaceFolder(target: string): void {
		this.removedWorkspaceFolders.delete(target);
		this.restore(target);
		this.refresh();
	}

	// Select our published diagnostics by their current positions, retaining
	// their finding association instead of guessing from a nearby saved range.
	diagnosticsAt(uri: vscode.Uri, range: vscode.Range): { finding: Finding; diagnostic: vscode.Diagnostic }[] {
		const state = this.published.get(uri.fsPath);
		if (!state) {
			return [];
		}
		return state.specs.flatMap((spec, index) => {
			const tracked = state.trackedRanges[index];
			if (!range.intersection(toRange(tracked))) {
				return [];
			}
			return [{ finding: spec.finding, diagnostic: toDiagnostic({ ...spec, range: tracked }) }];
		});
	}

	dispose(): void {
		this.subscriptions.forEach((subscription) => {
			subscription.dispose();
		});
		this.collection.dispose();
		this.published.clear();
	}
}

export class ShowDocumentationActions implements vscode.CodeActionProvider {
	static readonly metadata: vscode.CodeActionProviderMetadata = {
		providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
	};

	constructor(
		private readonly controller: DiagnosticsController,
		private readonly application?: Pick<FindingApplication, 'state'>,
	) {}

	provideCodeActions(
		document: vscode.TextDocument,
		range: vscode.Range | vscode.Selection,
		context: vscode.CodeActionContext,
	): vscode.CodeAction[] {
		if (context.only && !vscode.CodeActionKind.QuickFix.intersects(context.only)) {
			return [];
		}
		const found = this.controller.diagnosticsAt(document.uri, range);
		const several = found.length > 1;
		const investigate = this.application?.state.available === true;
		return found.flatMap(({ finding, diagnostic }) => {
			const make = (name: string, command: string): vscode.CodeAction => {
				const title = several ? `${name} (${finding.smellType.code}, Ln ${finding.range.start.line})` : name;
				const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
				action.diagnostics = [diagnostic];
				action.command = { command, title, arguments: [finding] };
				return action;
			};
			const documentation = make(SHOW_DOCUMENTATION_TITLE, COMMANDS.showDocumentation);
			return investigate
				? [documentation, make(EXPLAIN_TITLE, COMMANDS.explain), make(SUGGEST_CHANGE_TITLE, COMMANDS.suggestChange)]
				: [documentation];
		});
	}
}

function watchWorkspace(controller: DiagnosticsController): Disposable[] {
	const watcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, false);
	return [
		watcher,
		watcher.onDidDelete((uri) => {
			controller.clear(uri.fsPath);
		}),
		watcher.onDidCreate((uri) => {
			controller.restore(uri.fsPath);
		}),
		vscode.workspace.onDidDeleteFiles(({ files }) => {
			files.forEach((uri) => {
				controller.clear(uri.fsPath);
			});
		}),
		vscode.workspace.onDidCreateFiles(({ files }) => {
			files.forEach((uri) => {
				controller.restore(uri.fsPath);
			});
		}),
		vscode.workspace.onDidRenameFiles(({ files }) => {
			files.forEach(({ oldUri, newUri }) => {
				controller.clear(oldUri.fsPath);
				controller.restore(newUri.fsPath);
			});
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
			removed.forEach((folder) => {
				controller.clearWorkspaceFolder(folder.uri.fsPath);
			});
			added.forEach((folder) => {
				controller.restoreWorkspaceFolder(folder.uri.fsPath);
			});
		}),
	];
}

export interface DiagnosticsFeature extends Disposable {
	readonly controller: DiagnosticsController;
}

export function createDiagnostics(
	store: FindingsStore,
	application?: Pick<FindingApplication, 'state'>,
): DiagnosticsFeature {
	const controller = new DiagnosticsController(store);
	const disposables: Disposable[] = [
		...watchWorkspace(controller),
		vscode.languages.registerCodeActionsProvider(
			{ scheme: 'file' },
			new ShowDocumentationActions(controller, application),
			ShowDocumentationActions.metadata,
		),
		controller,
	];
	return {
		controller,
		dispose: () => {
			disposables.forEach((disposable) => {
				disposable.dispose();
			});
		},
	};
}

export function registerDiagnostics(
	context: vscode.ExtensionContext,
	store: FindingsStore,
	application?: Pick<FindingApplication, 'state'>,
): void {
	context.subscriptions.push(createDiagnostics(store, application));
}
