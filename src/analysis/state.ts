import {
	isStrictlyWithin,
	type AnalysisStatus,
	type AnalyzerError,
	type FileState,
	type Finding,
	type TranslatedAnalysis,
} from '../domain';

type FolderStatus =
	| { readonly kind: 'idle' }
	| { readonly kind: 'scanning' }
	| { readonly kind: 'ready' }
	| { readonly kind: 'analyzerMissing' | 'analyzerFailed'; readonly message: string };

// A saved file's last analysis. 'unsaved' is never stored: it overlays this
// while the editor has changes, so a revert shows the analysis again.
interface FileRecord {
	readonly state: Exclude<FileState, { kind: 'unsaved' }>;
	readonly findings: readonly Finding[];
}

interface FolderRecord {
	status: FolderStatus;
	files: Map<string, FileRecord>;
}

const byLocation = (a: Finding, b: Finding): number =>
	a.file.localeCompare(b.file) ||
	a.range.start.line - b.range.start.line ||
	a.range.start.column - b.range.start.column ||
	a.smellType.code.localeCompare(b.smellType.code);

export class AnalysisState {
	private readonly folders = new Map<string, FolderRecord>();
	private readonly unsaved = new Set<string>();

	setFolders(folders: readonly string[]): void {
		for (const folder of this.folders.keys()) {
			if (!folders.includes(folder)) {
				this.folders.delete(folder);
			}
		}
		for (const folder of folders) {
			if (!this.folders.has(folder)) {
				this.folders.set(folder, { status: { kind: 'idle' }, files: new Map() });
			}
		}
	}

	get workspaceFolders(): readonly string[] {
		return [...this.folders.keys()];
	}

	// Nested folders resolve to the innermost match.
	folderOf(file: string): string | undefined {
		return this.workspaceFolders
			.filter((folder) => isStrictlyWithin(folder, file))
			.sort((a, b) => b.length - a.length)[0];
	}

	// Only a ready folder takes file rescans; any other needs a full scan first.
	isReady(folder: string): boolean {
		return this.folders.get(folder)?.status.kind === 'ready';
	}

	// Earlier findings stay visible while the scan runs.
	beginScan(folder: string): void {
		const record = this.folders.get(folder);
		if (record) {
			record.status = { kind: 'scanning' };
		}
	}

	applyFolderScan(folder: string, result: TranslatedAnalysis): void {
		const record = this.folders.get(folder);
		if (!record) {
			return;
		}
		record.files = new Map();
		this.applyFiles(record, result, result.analysedFiles);
		record.status = { kind: 'ready' };
	}

	// Forget requested files the analyzer skipped or that disappeared.
	applyFileScan(folder: string, files: readonly string[], result: TranslatedAnalysis): void {
		const record = this.folders.get(folder);
		if (!record) {
			return;
		}
		for (const file of files) {
			record.files.delete(file);
		}
		const requested = new Set(files);
		this.applyFiles(
			record,
			result,
			result.analysedFiles.filter((file) => requested.has(file)),
		);
	}

	// A missing analyzer means nothing known about the folder is current, so its
	// files are forgotten. A failed run keeps the last results, but the status
	// says it failed, so they never pass for a clean result.
	applyError(folder: string, error: AnalyzerError): void {
		const record = this.folders.get(folder);
		if (!record) {
			return;
		}
		if (error.kind === 'analyzerMissing') {
			record.files = new Map();
		}
		record.status = { kind: error.kind, message: error.message };
	}

	// Forgets a deleted file, or every file under a deleted directory.
	remove(target: string): boolean {
		let changed = false;
		for (const record of this.folders.values()) {
			for (const file of record.files.keys()) {
				if (file === target || isStrictlyWithin(target, file)) {
					record.files.delete(file);
					changed = true;
				}
			}
		}
		return changed;
	}

	// Returns whether the file's visible state changed.
	setUnsaved(file: string, unsaved: boolean): boolean {
		const had = this.unsaved.has(file);
		if (had === unsaved) {
			return false;
		}
		if (unsaved) {
			this.unsaved.add(file);
		} else {
			this.unsaved.delete(file);
		}
		return this.record(file) !== undefined;
	}

	get findings(): readonly Finding[] {
		return [...this.folders.values()]
			.flatMap((record) => [...record.files.values()].flatMap((file) => file.findings))
			.sort(byLocation);
	}

	get files(): readonly string[] {
		return [...this.folders.values()].flatMap((record) => [...record.files.keys()]).sort();
	}

	fileState(file: string): FileState | undefined {
		const record = this.record(file);
		if (record === undefined) {
			return undefined;
		}
		return this.unsaved.has(file) ? { kind: 'unsaved' } : record.state;
	}

	// One status for the workspace: a missing or failed analyzer first, since
	// the other folders' results don't make up for it, then a running scan.
	get status(): AnalysisStatus {
		const entries = [...this.folders.entries()];
		for (const kind of ['analyzerMissing', 'analyzerFailed'] as const) {
			for (const [workspaceFolder, record] of entries) {
				if (record.status.kind === kind) {
					return { kind, workspaceFolder, message: record.status.message };
				}
			}
		}
		if (entries.some(([, record]) => record.status.kind === 'scanning')) {
			return { kind: 'scanning' };
		}
		if (entries.length === 0 || entries.some(([, record]) => record.status.kind === 'idle')) {
			return { kind: 'idle' };
		}
		return { kind: 'ready', analysedFileCount: this.files.length };
	}

	private record(file: string): FileRecord | undefined {
		for (const record of this.folders.values()) {
			const found = record.files.get(file);
			if (found) {
				return found;
			}
		}
		return undefined;
	}

	private applyFiles(record: FolderRecord, result: TranslatedAnalysis, files: readonly string[]): void {
		const syntaxErrors = new Map(result.syntaxErrors.map((report) => [report.file, report]));
		for (const file of files) {
			const syntaxError = syntaxErrors.get(file);
			record.files.set(file, {
				state: syntaxError
					? { kind: 'syntaxError', line: syntaxError.line, message: syntaxError.message }
					: { kind: 'analysed' },
				findings: syntaxError ? [] : result.findings.filter((finding) => finding.file === file),
			});
		}
	}
}
