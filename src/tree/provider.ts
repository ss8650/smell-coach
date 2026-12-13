// Built from the extension guide's TreeDataProvider pattern.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { COMMANDS, type FindingsFilter } from '../contributions';
import { fixabilityLabel, locationLabel, relativePath, type FindingsStore } from '../domain';
import { buildTree, type FileNode, type FindingNode, type TreeModel, type TreeNode } from './model';

// Internal row commands stay out of the command palette.
export const OPEN_FINDING_COMMAND = 'smellCoach.tree.openFinding';
export const OPEN_LOCATION_COMMAND = 'smellCoach.tree.openLocation';

function workspaceRelativePath(file: string): string {
	const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
	return folder === undefined ? file.split(path.sep).join('/') : relativePath(folder.uri.fsPath, file);
}

export class FindingsTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<undefined>();
	readonly onDidChangeTreeData = this.changed.event;
	private currentFilter: FindingsFilter = 'all';
	private current: string | undefined;
	private snapshot: TreeModel | undefined;

	constructor(private readonly store: FindingsStore) {}

	get filter(): FindingsFilter {
		return this.currentFilter;
	}

	set filter(filter: FindingsFilter) {
		if (filter !== this.currentFilter) {
			this.currentFilter = filter;
			this.refresh();
		}
	}

	get currentFile(): string | undefined {
		return this.current;
	}

	set currentFile(file: string | undefined) {
		if (file !== this.current) {
			this.current = file;
			if (this.currentFilter === 'currentFile') {
				this.refresh();
			}
		}
	}

	get model(): TreeModel {
		this.snapshot ??= buildTree({
			findings: this.store.findings,
			files: this.store.files,
			fileState: (file) => this.store.fileState(file),
			status: this.store.status,
			filter: this.currentFilter,
			currentFile: this.current,
			relativePath: workspaceRelativePath,
		});
		return this.snapshot;
	}

	refresh(): void {
		this.snapshot = undefined;
		this.changed.fire(undefined);
	}

	getChildren(element?: TreeNode): TreeNode[] {
		if (element === undefined) {
			return [...this.model.roots];
		}
		return element.kind === 'file' ? [...element.findings] : [];
	}

	getParent(element: TreeNode): TreeNode | undefined {
		if (element.kind !== 'finding') {
			return undefined;
		}
		return this.model.roots.find((root): root is FileNode => root.kind === 'file' && root.findings.includes(element));
	}

	getTreeItem(element: TreeNode): vscode.TreeItem {
		switch (element.kind) {
			case 'file':
				return fileItem(element);
			case 'finding':
				return findingItem(element);
			case 'showOutput': {
				const item = new vscode.TreeItem(element.label);
				item.id = 'showOutput';
				item.iconPath = new vscode.ThemeIcon('output');
				item.command = { command: COMMANDS.showOutput, title: element.label };
				return item;
			}
		}
	}

	dispose(): void {
		this.changed.dispose();
	}
}

function fileItem(node: FileNode): vscode.TreeItem {
	const item = new vscode.TreeItem(
		node.label,
		node.findings.length > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
	);
	item.id = `file:${node.file}`;
	item.resourceUri = vscode.Uri.file(node.file);
	item.description = node.description;
	item.contextValue = 'smellCoach.file';
	if (node.syntaxErrorLine === undefined) {
		item.iconPath = vscode.ThemeIcon.File;
		item.tooltip = `${node.label}\n${node.description}`;
	} else {
		item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
		item.tooltip = `${node.label}\n${node.description}. Fix it and save to analyse the file.`;
		item.command = {
			command: OPEN_LOCATION_COMMAND,
			title: 'Go to syntax error',
			arguments: [node.file, node.syntaxErrorLine],
		};
	}
	return item;
}

function findingItem(node: FindingNode): vscode.TreeItem {
	const { finding } = node;
	const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
	item.id = `finding:${finding.id}`;
	item.description = node.description;
	item.iconPath = new vscode.ThemeIcon('lightbulb');
	item.contextValue = 'smellCoach.finding';
	item.tooltip = new vscode.MarkdownString().appendText(
		[
			`${finding.smellType.name} (${finding.smellType.code})`,
			locationLabel(finding.workspaceFolder, finding.file, finding.range.start.line),
			fixabilityLabel(finding),
		].join('\n\n'),
	);
	item.command = { command: OPEN_FINDING_COMMAND, title: 'Show smell documentation', arguments: [finding] };
	return item;
}
