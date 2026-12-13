import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { Disposable } from '../domain/store';
import type { SnapshotService, SnapshotSet } from '../domain/snapshot';

export interface NativeSnapshotGuard extends Disposable {
	// Start the native edit with the guard so it runs before any text changes.
	workspaceEdit(): vscode.WorkspaceEdit;
}

// VS Code hides the virtual self-rename from preview while the resource exists.
// At acceptance VS Code calls stat again, giving the guard a freshness check.
export class NativeSnapshotGuards implements vscode.Disposable {
	private readonly records = new Map<string, { snapshot: SnapshotSet; stillValid: () => boolean | Promise<boolean> }>();
	private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
	private readonly registration: vscode.Disposable;
	private readonly scheme = `smell-coach-review-check-${randomUUID()}`;

	constructor(private readonly snapshots: SnapshotService) {
		const reject = () => {
			throw vscode.FileSystemError.NoPermissions();
		};
		this.registration = vscode.workspace.registerFileSystemProvider(
			this.scheme,
			{
				onDidChangeFile: this.changes.event,
				watch: () =>
					new vscode.Disposable(() => {
						/* No mutable virtual file is watched. */
					}),
				stat: async (uri) => {
					await this.check(uri);
					return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: 0 };
				},
				readDirectory: () => [],
				readFile: () => new Uint8Array(),
				createDirectory: reject,
				writeFile: reject,
				delete: reject,
				rename: async (from, to) => {
					if (from.toString() !== to.toString()) reject();
					await this.check(from);
				},
			},
			{ isCaseSensitive: true },
		);
	}

	create(snapshot: SnapshotSet, stillValid: () => boolean | Promise<boolean> = () => true): NativeSnapshotGuard {
		if (snapshot.files.length === 0) throw new Error('Review requires source and evidence snapshots.');
		const uri = vscode.Uri.from({ scheme: this.scheme, path: `/${randomUUID()}` });
		this.records.set(uri.path, { snapshot, stillValid });
		return {
			workspaceEdit: () => {
				const edit = new vscode.WorkspaceEdit();
				edit.renameFile(uri, uri, { ignoreIfExists: true }, { needsConfirmation: false, label: 'Review freshness' });
				return edit;
			},
			dispose: () => this.records.delete(uri.path),
		};
	}

	dispose(): void {
		this.records.clear();
		this.registration.dispose();
		this.changes.dispose();
	}

	private async check(uri: vscode.Uri): Promise<void> {
		const record = this.records.get(uri.path);
		if (record === undefined || !(await this.snapshots.isCurrent(record.snapshot)) || !(await record.stillValid())) {
			this.records.delete(uri.path);
			throw vscode.FileSystemError.FileNotFound('Source or evidence changed. Request a fresh suggestion.');
		}
	}
}
