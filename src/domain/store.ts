import type { Finding, SmellDocumentation } from './finding';
import type { SourceSnapshot } from './snapshot';
import type { AnalysisOptions } from './adapter';

export type SavedAnalysisRecord =
	| {
			readonly status: 'complete';
			readonly runId: number;
			readonly snapshot: SourceSnapshot;
			readonly analyzerVersion: string;
			readonly options: AnalysisOptions;
			readonly smellTypes: readonly string[];
			readonly findings: readonly Finding[];
			readonly syntaxError: boolean;
	  }
	| { readonly status: 'failed'; readonly runId: number; readonly message: string };

// Structurally compatible with vscode.Disposable and vscode.Event, so a store
// can be pushed to context.subscriptions without importing vscode here.
export interface Disposable {
	dispose(): void;
}
export type Event<T> = (listener: (event: T) => void) => Disposable;

// Unsaved files keep their saved findings, with positions tracked by the editor.
export type FileState =
	| { readonly kind: 'analysed' }
	| { readonly kind: 'unsaved' }
	| { readonly kind: 'syntaxError'; readonly line: number; readonly message: string };

// Earlier findings stay visible while analysis is running.
export type AnalysisStatus =
	| { readonly kind: 'idle' }
	| { readonly kind: 'scanning' }
	| { readonly kind: 'ready'; readonly analysedFileCount: number }
	| { readonly kind: 'analyzerMissing'; readonly workspaceFolder: string; readonly message: string }
	| { readonly kind: 'analyzerFailed'; readonly workspaceFolder: string; readonly message: string };

// Files are absolute paths, as on Finding.file.
export interface FindingsStore extends Disposable {
	// Per-file, so partial saves cannot masquerade as one combined result.
	// Missing or failed metadata is never evidence of a clean saved outcome.
	savedAnalysis(file: string): SavedAnalysisRecord | undefined;
	readonly findings: readonly Finding[];
	readonly status: AnalysisStatus;
	// State of each file the store knows about; files without an entry have not been analysed.
	fileState(file: string): FileState | undefined;
	// Files with a state, so the tree can show files with a syntax error and no findings.
	readonly files: readonly string[];
	// Fires after findings, file states or status change.
	readonly onDidChange: Event<void>;
	documentation(finding: Finding): Promise<SmellDocumentation>;
	rescanWorkspace(): Promise<void>;
}

// The panel's outdated notice: line numbers may have moved since analysis.
export const isOutdated = (state: FileState | undefined): boolean => state?.kind === 'unsaved';
