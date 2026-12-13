import {
	AnalyzerError,
	isStrictlyWithin,
	type AnalysisOptions,
	type AnalysisStatus,
	type AnalysisTarget,
	type AnalyzerSelection,
	type Disposable,
	type Event,
	type FileState,
	type Finding,
	type FindingsStore,
	type SmellDocumentation,
	type TranslatedAnalysis,
	type SavedAnalysisRecord,
} from '../domain';
import { AnalysisState } from './state';

export interface Logger {
	info(message: string): void;
	warn(message: string): void;
	error(message: string): void;
}

export interface AnalysisStoreOptions {
	readonly analyzers: AnalyzerSelection;
	// The workspace folders, as absolute paths.
	readonly folders: () => readonly string[];
	// The analysis options for one folder, read when its run starts.
	readonly options: (folder: string) => AnalysisOptions;
	readonly exists: (file: string) => Promise<boolean>;
	readonly log: Logger;
	readonly debounceMs?: number;
}

// More changed files than this at once (a checkout, a formatter run) are
// analysed with one folder scan instead.
const MAX_FILES_PER_RUN = 200;

// Deletion events can arrive after the analyzer read a file but before its
// results return. Those results cannot restore files or directory contents.
function withoutDeleted(result: TranslatedAnalysis, deleted: ReadonlySet<string>): TranslatedAnalysis {
	if (deleted.size === 0) {
		return result;
	}
	const targets = [...deleted];
	const keep = (file: string) => !targets.some((target) => file === target || isStrictlyWithin(target, file));
	return {
		...result,
		findings: result.findings.filter((finding) => keep(finding.file)),
		syntaxErrors: result.syntaxErrors.filter((error) => keep(error.file)),
		analysedFiles: result.analysedFiles.filter(keep),
	};
}

class Emitter implements Disposable {
	private readonly listeners = new Set<() => void>();
	readonly event: Event<void> = (listener) => {
		const wrapped = () => {
			listener();
		};
		this.listeners.add(wrapped);
		return { dispose: () => this.listeners.delete(wrapped) };
	};
	fire(): void {
		for (const listener of [...this.listeners]) {
			listener();
		}
	}
	dispose(): void {
		this.listeners.clear();
	}
}

export class AnalysisStore implements FindingsStore {
	private readonly savedResults = new Map<string, SavedAnalysisRecord>();
	private runId = 0;
	private readonly state = new AnalysisState();
	private readonly emitter = new Emitter();
	// Each folder runs one analysis at a time.
	private readonly queues = new Map<string, Promise<void>>();
	private readonly pending = new Map<string, Set<string>>();
	private readonly activeDeletions = new Set<Set<string>>();
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly docs = new Map<string, Promise<SmellDocumentation>>();
	private readonly loggedSkips = new Map<string, string>();
	private disposed = false;

	readonly onDidChange = this.emitter.event;

	constructor(private readonly options: AnalysisStoreOptions) {
		this.state.setFolders(options.folders());
	}

	get findings(): readonly Finding[] {
		return this.state.findings;
	}

	get status(): AnalysisStatus {
		return this.state.status;
	}

	get files(): readonly string[] {
		return this.state.files;
	}

	fileState(file: string): FileState | undefined {
		return this.state.fileState(file);
	}

	savedAnalysis(file: string): SavedAnalysisRecord | undefined {
		return this.savedResults.get(file);
	}

	documentation(finding: Finding): Promise<SmellDocumentation> {
		const { workspaceFolder, smellType } = finding;
		const key = JSON.stringify([workspaceFolder, smellType.analyzer, smellType.code]);
		let docs = this.docs.get(key);
		if (docs === undefined) {
			docs = this.options.analyzers.forFinding(finding).documentation(workspaceFolder, smellType.code);
			// Not cached when it fails, so opening the panel again retries.
			void docs.catch(() => this.docs.delete(key));
			this.docs.set(key, docs);
		}
		return docs;
	}

	// Analysis failures are reported through the store status.
	async rescanWorkspace(): Promise<void> {
		this.docs.clear();
		this.state.setFolders(this.options.folders());
		this.forgetRemovedFolders();
		this.changed();
		await Promise.all(this.state.workspaceFolders.map((folder) => this.scanFolder(folder)));
	}

	async foldersChanged(): Promise<void> {
		const before = new Set(this.state.workspaceFolders);
		this.state.setFolders(this.options.folders());
		this.forgetRemovedFolders();
		this.changed();
		await Promise.all(
			this.state.workspaceFolders.filter((folder) => !before.has(folder)).map((folder) => this.scanFolder(folder)),
		);
	}

	fileChanged(file: string): void {
		const folder = this.state.folderOf(file);
		if (folder === undefined || this.disposed) {
			return;
		}
		let files = this.pending.get(folder);
		if (files === undefined) {
			files = new Set();
			this.pending.set(folder, files);
		}
		files.add(file);
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.flush();
		}, this.options.debounceMs ?? 150);
	}

	fileDeleted(file: string): void {
		for (const known of this.savedResults.keys()) {
			if (known === file || isStrictlyWithin(file, known)) {
				this.savedResults.delete(known);
			}
		}
		for (const deleted of this.activeDeletions) {
			deleted.add(file);
		}
		for (const files of this.pending.values()) {
			for (const pending of files) {
				if (pending === file || isStrictlyWithin(file, pending)) {
					files.delete(pending);
				}
			}
		}
		if (this.state.remove(file)) {
			this.changed();
		}
	}

	setUnsaved(file: string, unsaved: boolean): void {
		if (this.state.setUnsaved(file, unsaved)) {
			this.changed();
		}
	}

	// Runs the collected file changes now, and resolves when every queued run is done.
	async flush(): Promise<void> {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		const batches = [...this.pending.entries()];
		this.pending.clear();
		await Promise.all(batches.map(([folder, files]) => this.scanFiles(folder, [...files])));
		await Promise.all(this.queues.values());
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
		}
		this.pending.clear();
		this.savedResults.clear();
		this.emitter.dispose();
	}

	private scanFolder(folder: string): Promise<void> {
		// The folder scan covers any file changes still waiting.
		this.pending.delete(folder);
		// Marked at once, so a queued file scan for the folder stands down.
		this.state.beginScan(folder);
		this.changed();
		return this.enqueue(folder, async (deleted) => {
			this.state.beginScan(folder);
			for (const file of this.savedResults.keys()) {
				if (isStrictlyWithin(folder, file)) {
					this.savedResults.delete(file);
				}
			}
			try {
				const result = withoutDeleted(await this.analyse(folder, { kind: 'folder' }), deleted);
				this.state.applyFolderScan(folder, result);
				this.options.log.info(
					`Analysed ${result.analysedFiles.length} files in ${folder}: ${result.findings.length} findings.`,
				);
			} catch (error) {
				this.fail(folder, error);
			}
			this.changed();
		});
	}

	private async scanFiles(folder: string, files: readonly string[]): Promise<void> {
		// A folder that isn't ready (never scanned, Ruff missing or failed) gets a
		// full scan, so one saved file can't make it look analysed.
		if (!this.state.isReady(folder) || files.length > MAX_FILES_PER_RUN) {
			return this.scanFolder(folder);
		}
		return this.enqueue(folder, async (deleted) => {
			if (!this.state.isReady(folder)) {
				return;
			}
			const present: string[] = [];
			for (const file of files) {
				this.savedResults.delete(file);
				if (await this.options.exists(file)) {
					present.push(file);
				} else {
					this.state.remove(file);
				}
			}
			try {
				const result = withoutDeleted(await this.analyse(folder, { kind: 'files', files: present }), deleted);
				this.state.applyFileScan(folder, files, result);
			} catch (error) {
				this.fail(folder, error, files);
			}
			this.changed();
		});
	}

	private async analyse(folder: string, target: AnalysisTarget): Promise<TranslatedAnalysis> {
		const adapter = this.options.analyzers.forFolder(folder);
		const raw = await adapter.run({ workspaceFolder: folder, target, options: this.options.options(folder) });
		const result = adapter.translate(raw);
		if (this.disposed) return result;
		const runId = ++this.runId;
		// An in-flight scan must not restore records for a removed folder.
		const folderPresent = this.state.workspaceFolders.includes(folder);
		for (const snapshot of folderPresent ? (raw.savedSnapshots?.files ?? []) : []) {
			if (!result.analysedFiles.includes(snapshot.file)) continue;
			if (
				[...this.activeDeletions].some((deleted) =>
					[...deleted].some((file) => file === snapshot.file || isStrictlyWithin(file, snapshot.file)),
				)
			)
				continue;
			this.savedResults.set(snapshot.file, {
				status: 'complete',
				runId,
				snapshot,
				analyzerVersion: raw.analyzerVersion,
				options: raw.request.options,
				smellTypes: raw.smellTypes,
				findings: result.findings.filter((finding) => finding.file === snapshot.file),
				syntaxError: result.syntaxErrors.some((error) => error.file === snapshot.file),
			});
		}
		this.logSkipped(folder, result.skippedSmellTypes);
		return result;
	}

	private fail(folder: string, error: unknown, requested: readonly string[] = []): void {
		const analyzerError =
			error instanceof AnalyzerError
				? error
				: new AnalyzerError(
						'analyzerFailed',
						`${this.options.analyzers.name} failed: ${error instanceof Error ? error.message : String(error)}`,
					);
		if (analyzerError.kind === 'analyzerMissing') {
			this.options.log.warn(`${folder}: ${analyzerError.message}`);
		} else {
			this.options.log.error(`${folder}: ${analyzerError.message}`);
		}
		const runId = ++this.runId;
		const files = new Set(
			[...requested, ...this.state.files, ...this.savedResults.keys()].filter((file) => isStrictlyWithin(folder, file)),
		);
		this.state.applyError(folder, analyzerError);
		if (!this.state.workspaceFolders.includes(folder)) return;
		for (const file of files) this.savedResults.set(file, { status: 'failed', runId, message: analyzerError.message });
	}

	// Each skipped smell type is named once, and again only when the list changes.
	private logSkipped(folder: string, skipped: readonly { code: string; reason: string }[]): void {
		const key = JSON.stringify(skipped);
		if (this.loggedSkips.get(folder) === key) {
			return;
		}
		this.loggedSkips.set(folder, key);
		for (const { code, reason } of skipped) {
			this.options.log.warn(`Skipping smell type ${code}: it ${reason}`);
		}
	}

	private enqueue(folder: string, job: (deleted: ReadonlySet<string>) => Promise<void>): Promise<void> {
		const run = (this.queues.get(folder) ?? Promise.resolve()).then(async () => {
			if (this.disposed) {
				return;
			}
			const deleted = new Set<string>();
			this.activeDeletions.add(deleted);
			try {
				await job(deleted);
			} finally {
				this.activeDeletions.delete(deleted);
			}
		});
		const tail = run.catch((error: unknown) => {
			this.options.log.error(`Analysis of ${folder} stopped: ${String(error)}`);
		});
		this.queues.set(folder, tail);
		return tail;
	}

	private changed(): void {
		if (!this.disposed) {
			this.emitter.fire();
		}
	}

	private forgetRemovedFolders(): void {
		for (const file of this.savedResults.keys()) {
			if (this.state.folderOf(file) === undefined) {
				this.savedResults.delete(file);
			}
		}
	}
}
