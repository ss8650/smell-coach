import * as vscode from 'vscode';
import { COMMANDS, FILTER_CONTEXT_KEY, FINDINGS_VIEW, type FindingsFilter } from '../contributions';
import type { Finding, FindingsStore } from '../domain';
import { badgeTooltip, viewTitle, type TreeNode } from './model';
import { openFinding, openLocation } from './open';
import { FindingsTreeProvider, OPEN_FINDING_COMMAND, OPEN_LOCATION_COMMAND } from './provider';

function editorFile(editor: vscode.TextEditor | undefined): string | undefined {
	return editor?.document.uri.scheme === 'file' ? editor.document.uri.fsPath : undefined;
}

// Losing focus keeps the current file; closing its final tab clears it.
export function trackCurrentFile(provider: FindingsTreeProvider): vscode.Disposable {
	provider.currentFile = editorFile(vscode.window.activeTextEditor);
	return vscode.Disposable.from(
		vscode.window.onDidChangeActiveTextEditor((editor) => {
			const file = editorFile(editor);
			if (file !== undefined) {
				provider.currentFile = file;
			}
		}),
		vscode.window.tabGroups.onDidChangeTabs(() => {
			const file = provider.currentFile;
			if (file === undefined) {
				return;
			}
			const stillOpen = vscode.window.tabGroups.all.some((group) =>
				group.tabs.some(({ input }) => {
					if (input instanceof vscode.TabInputText) {
						return input.uri.scheme === 'file' && input.uri.fsPath === file;
					}
					return (
						input instanceof vscode.TabInputTextDiff &&
						[input.original, input.modified].some((uri) => uri.scheme === 'file' && uri.fsPath === file)
					);
				}),
			);
			if (!stillOpen) {
				provider.currentFile = undefined;
			}
		}),
	);
}

export type ViewHeader = Pick<vscode.TreeView<TreeNode>, 'title' | 'badge' | 'message'>;

export const TURNED_OFF_MESSAGE = 'SmellCoach is off. Turn it on from the status bar or the command palette.';

export function updateView(view: ViewHeader, provider: FindingsTreeProvider, enabled = true): void {
	const { count, message } = provider.model;
	view.title = viewTitle(provider.filter);
	view.badge = count > 0 ? { value: count, tooltip: badgeTooltip(count, provider.filter) } : undefined;
	view.message = enabled ? (message ?? '') : TURNED_OFF_MESSAGE;
}

export function registerTree(
	context: vscode.ExtensionContext,
	store: FindingsStore,
	isEnabled: () => boolean = () => true,
): FindingsTreeProvider {
	const provider = new FindingsTreeProvider(store);
	const view = vscode.window.createTreeView(FINDINGS_VIEW, { treeDataProvider: provider, showCollapseAll: true });

	const setFilter = async (filter: FindingsFilter): Promise<void> => {
		provider.filter = filter;
		await vscode.commands.executeCommand('setContext', FILTER_CONTEXT_KEY, filter);
	};
	void setFilter('all');
	updateView(view, provider, isEnabled());

	context.subscriptions.push(
		provider,
		view,
		provider.onDidChangeTreeData(() => {
			updateView(view, provider, isEnabled());
		}),
		store.onDidChange(() => {
			provider.refresh();
		}),
		trackCurrentFile(provider),
		vscode.commands.registerCommand(COMMANDS.filterAll, () => setFilter('all')),
		vscode.commands.registerCommand(COMMANDS.filterNeedsJudgement, () => setFilter('needsJudgement')),
		vscode.commands.registerCommand(COMMANDS.filterCurrentFile, () => setFilter('currentFile')),
		vscode.commands.registerCommand(OPEN_FINDING_COMMAND, (finding: Finding) => openFinding(finding)),
		vscode.commands.registerCommand(OPEN_LOCATION_COMMAND, (file: string, line: number) => openLocation(file, line)),
	);
	return provider;
}
