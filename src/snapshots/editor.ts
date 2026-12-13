import * as path from 'node:path';
import * as vscode from 'vscode';
import { SourceSnapshots, readSavedSource } from './index';

// Read live bytes at acceptance because watcher events may still be pending.
export class EditorSnapshots extends SourceSnapshots {
	private readonly subscriptions: vscode.Disposable[];
	private readonly directoryWatchers = new Map<string, vscode.Disposable>();

	constructor() {
		super(async (file) => {
			const source = await readSavedSource(file);
			const document = vscode.workspace.textDocuments.find(
				(entry) => entry.uri.scheme === 'file' && entry.uri.fsPath === file,
			);
			return { ...source, content: document?.getText() ?? source.content, dirty: document?.isDirty ?? false };
		});
		this.subscriptions = [
			vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
				if (document.uri.scheme === 'file' && contentChanges.length > 0) this.invalidate(document.uri.fsPath);
			}),
			vscode.workspace.onDidSaveTextDocument((document) => {
				this.invalidate(document.uri.fsPath);
			}),
			vscode.workspace.onDidDeleteFiles(({ files }) => {
				files.forEach((uri) => {
					this.invalidate(uri.fsPath);
				});
			}),
		];
	}

	override async capture(files: readonly string[]) {
		for (const file of files) {
			const directory = path.dirname(path.resolve(file));
			if (this.directoryWatchers.has(directory)) continue;
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(directory, '*'));
			const changed = (uri: vscode.Uri) => {
				this.invalidate(uri.fsPath);
			};
			const listeners = [watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed)];
			this.directoryWatchers.set(directory, vscode.Disposable.from(watcher, ...listeners));
		}
		return super.capture(files);
	}

	override dispose(): void {
		this.subscriptions.forEach((subscription) => {
			subscription.dispose();
		});
		this.directoryWatchers.forEach((watcher) => {
			watcher.dispose();
		});
		this.directoryWatchers.clear();
		super.dispose();
	}
}
