// Watch editor and disk events while keeping analysis tied to saved sources.
import { stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { SETTINGS } from '../contributions';
import { singleAnalyzer, type AnalyzerSelection } from '../domain';
import { outputChannel } from '../output';
import { createRuffAdapter } from '../ruff';
import { AnalysisStore, type Logger } from './store';

export interface AnalysisServiceOptions {
	readonly analyzers?: AnalyzerSelection;
	readonly log?: Logger;
	readonly debounceMs?: number;
}

const SOURCE_GLOB = '**/*.{py,pyi}';

// Avoid queuing thousands of file changes during installs or Git operations.
const IGNORED_DIRECTORIES = new Set(['.git', '.venv', 'venv', 'node_modules', '__pycache__', 'site-packages', '.tox']);

const folderPaths = (): string[] => (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);

const exists = (file: string): Promise<boolean> =>
	stat(file).then(
		(stats) => stats.isFile(),
		() => false,
	);

export class AnalysisService extends AnalysisStore {
	private readonly subscriptions: vscode.Disposable[] = [];
	private watchers: vscode.Disposable[] = [];

	constructor(options: AnalysisServiceOptions = {}) {
		const analyzers = options.analyzers ?? singleAnalyzer(createRuffAdapter());
		super({
			analyzers,
			folders: folderPaths,
			options: (folder) => ({
				extraSmellTypes: vscode.workspace
					.getConfiguration(SETTINGS.section, vscode.Uri.file(folder))
					.get<string[]>(SETTINGS.extraSmellTypes, []),
			}),
			exists,
			log: options.log ?? outputChannel(),
			...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }),
		});
		const isSource = (document: vscode.TextDocument) =>
			document.uri.scheme === 'file' && analyzers.languages.includes(document.languageId);

		this.subscriptions.push(
			vscode.workspace.onDidSaveTextDocument((document) => {
				if (isSource(document)) {
					this.setUnsaved(document.uri.fsPath, false);
					this.changedOnDisk(document.uri);
				}
			}),
			vscode.workspace.onDidChangeTextDocument(({ document }) => {
				if (isSource(document)) {
					this.setUnsaved(document.uri.fsPath, document.isDirty);
				}
			}),
			// Closing without saving discards the changes, so the saved analysis holds again.
			vscode.workspace.onDidCloseTextDocument((document) => {
				if (document.uri.scheme === 'file') {
					this.setUnsaved(document.uri.fsPath, false);
				}
			}),
			vscode.workspace.onDidChangeWorkspaceFolders(() => {
				this.watch();
				void this.foldersChanged();
			}),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration(`${SETTINGS.section}.${SETTINGS.extraSmellTypes}`)) {
					void this.rescanWorkspace();
				}
			}),
		);
		for (const document of vscode.workspace.textDocuments) {
			if (isSource(document) && document.isDirty) {
				this.setUnsaved(document.uri.fsPath, true);
			}
		}
		this.watch();
	}

	override dispose(): void {
		for (const disposable of [...this.subscriptions, ...this.watchers]) {
			disposable.dispose();
		}
		super.dispose();
	}

	private changedOnDisk(uri: vscode.Uri): void {
		const folder = vscode.workspace.getWorkspaceFolder(uri);
		if (folder === undefined) {
			return;
		}
		const segments = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep);
		if (segments.some((segment) => IGNORED_DIRECTORIES.has(segment))) {
			return;
		}
		this.fileChanged(uri.fsPath);
	}

	// One watcher per workspace folder, renewed when the folders change.
	private watch(): void {
		for (const watcher of this.watchers) {
			watcher.dispose();
		}
		this.watchers = (vscode.workspace.workspaceFolders ?? []).flatMap((folder) => {
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, SOURCE_GLOB));
			// Directory deletions arrive as one event for the directory.
			const deletes = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(folder, '**'),
				true,
				true,
				false,
			);
			return [
				watcher,
				deletes,
				watcher.onDidCreate((uri) => {
					this.changedOnDisk(uri);
				}),
				watcher.onDidChange((uri) => {
					this.changedOnDisk(uri);
				}),
				deletes.onDidDelete((uri) => {
					this.fileDeleted(uri.fsPath);
				}),
			];
		});
	}
}

// The analysis service for the open workspace. It doesn't scan by itself:
// registerAnalysis starts the first scan.
export function createAnalysisService(options: AnalysisServiceOptions = {}): AnalysisService {
	return new AnalysisService(options);
}
