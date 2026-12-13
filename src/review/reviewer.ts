import * as vscode from 'vscode';
import type {
	AnalyzerAdapter,
	Finding,
	ChangeReviewer,
	Disposable,
	FindingsStore,
	ObservedReviewFile,
	ReviewOutcome,
	ReviewRequest,
	SavedReviewOutcome,
	SnapshotService,
	SnapshotSet,
} from '../domain';
import { canReview, snapshotsCoverChange } from '../application/validation';
import { Emitter } from '../events';
import { contentHash, readSavedSource, type ReadSource } from '../snapshots';
import type { NativeSnapshotGuard } from '../snapshots/nativeGuard';
import { appendProposedEdits, proposedTextEdit, type ProposedTextEdit } from './edits';
import { observeFile, observedEdits } from './observe';
import { deriveSavedOutcome, sameAnalysis, type AcceptedFile, type KeptFile } from './savedOutcome';

export interface ReviewGuards {
	create(snapshot: SnapshotSet, stillValid: () => boolean | Promise<boolean>): NativeSnapshotGuard;
}

export interface NativeChangeReviewerOptions {
	readonly store: FindingsStore;
	readonly snapshots: SnapshotService;
	readonly guards: ReviewGuards;
	readonly compare: AnalyzerAdapter['compareFindings'];
	// Tests can drive acceptance without focusing Refactor Preview.
	readonly applyEdit?: (edit: vscode.WorkspaceEdit) => Thenable<boolean>;
	readonly readSaved?: ReadSource;
}

const stale = (detail: string): ReviewOutcome => ({ kind: 'stale', detail });
const failed = (detail: string): ReviewOutcome => ({ kind: 'failed', detail });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class NativeChangeReviewer implements ChangeReviewer {
	private readonly saved = new Emitter<SavedReviewOutcome | undefined>();
	readonly onDidChangeSavedOutcome = this.saved.event;
	private current: SavedReviewOutcome | undefined;
	// Invalidate guards and pending outcomes when a review is superseded.
	private generation = 0;
	private active = false;
	private tracking: Disposable[] = [];
	private disposed = false;
	private readonly applyEdit: (edit: vscode.WorkspaceEdit) => Thenable<boolean>;

	constructor(private readonly options: NativeChangeReviewerOptions) {
		this.applyEdit = options.applyEdit ?? ((edit) => vscode.workspace.applyEdit(edit));
	}

	get savedOutcome(): SavedReviewOutcome | undefined {
		return this.current;
	}

	async review(request: ReviewRequest): Promise<ReviewOutcome> {
		if (this.disposed) return failed('Change review has been closed.');
		if (this.active) return failed('A change review is already open in Refactor Preview.');
		const { validation } = request;
		const { change, dependencies } = validation.request;
		if (!canReview(validation)) return failed('Required checks have not all passed. Request a fresh suggestion.');
		if (!snapshotsCoverChange(change, dependencies))
			return stale('The suggestion no longer matches its source. Request a fresh suggestion.');
		const generation = ++this.generation;
		this.stopTracking();
		this.clearOutcome();
		this.active = true;
		try {
			const proposed = await this.prepare(request);
			if (!Array.isArray(proposed)) return proposed;
			const stillValid = () => this.live(generation) && this.findingCurrent(request);
			const guard = this.options.guards.create(dependencies, stillValid);
			// Capture the run before handoff in case Auto Save triggers analysis during review.
			const runsBefore = new Map(
				change.edits.map((edit) => [edit.file, this.options.store.savedAnalysis(edit.file)?.runId ?? 0]),
			);
			const baselines = this.baselines(request);
			let nativeAccepted: boolean;
			try {
				const edit = guard.workspaceEdit();
				appendProposedEdits(edit, proposed);
				nativeAccepted = await this.applyEdit(edit);
			} catch (error) {
				return failed(`Refactor Preview could not open the change: ${message(error)}`);
			} finally {
				guard.dispose();
			}
			// Trigger saved analysis without waiting for a manual save.
			if (nativeAccepted && this.live(generation)) await this.saveAccepted(change.edits.map((edit) => edit.file));
			let files: ObservedReviewFile[];
			try {
				files = await Promise.all(change.edits.map((edit) => this.observe(edit.file)));
			} catch (error) {
				return failed(`Review closed, but its files could not be read: ${message(error)}`);
			}
			// A false native result is ambiguous. Check freshness before explaining it.
			if (!nativeAccepted && !(await this.options.snapshots.isCurrent(dependencies)))
				return stale(
					'Source or evidence changed during review, so the change was blocked. Request a fresh suggestion.',
				);
			if (this.live(generation)) this.track(request, files, runsBefore, baselines);
			return { kind: 'observed', nativeAccepted, files };
		} finally {
			this.active = false;
		}
	}

	private async saveAccepted(files: readonly string[]): Promise<void> {
		for (const file of new Set(files)) {
			const document = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === file);
			if (document?.isDirty) {
				try {
					await document.save();
				} catch {
					// Leave it unsaved; the panel still asks for a save.
				}
			}
		}
	}

	cancel(): void {
		this.generation++;
		this.stopTracking();
		this.clearOutcome();
	}

	dispose(): void {
		this.disposed = true;
		this.cancel();
		this.saved.dispose();
	}

	private async prepare(request: ReviewRequest): Promise<ProposedTextEdit[] | ReviewOutcome> {
		const { change, dependencies } = request.validation.request;
		if (!(await this.options.snapshots.isCurrent(dependencies)))
			return stale('Source or evidence changed since the suggestion. Request a fresh suggestion.');
		if (!this.findingCurrent(request)) return stale('The finding is no longer reported. Request a fresh suggestion.');
		const proposed: ProposedTextEdit[] = [];
		for (const edit of change.edits) {
			let document: vscode.TextDocument;
			try {
				document = await vscode.workspace.openTextDocument(vscode.Uri.file(edit.file));
			} catch {
				return stale(`${vscode.workspace.asRelativePath(edit.file)} is missing. Request a fresh suggestion.`);
			}
			if (document.isDirty)
				return stale(`${vscode.workspace.asRelativePath(edit.file)} has unsaved changes. Save or revert it first.`);
			if (contentHash(document.getText()) !== edit.originalHash)
				return stale(`${vscode.workspace.asRelativePath(edit.file)} changed. Request a fresh suggestion.`);
			const entry = proposedTextEdit(document, edit);
			if (entry !== undefined) proposed.push(entry);
		}
		if (proposed.length === 0) return failed('The suggestion proposes no change.');
		return proposed;
	}

	// Capture original findings before review can trigger a save. The validator's
	// analysis takes precedence over the store, which can lack an original record.
	private baselines(request: ReviewRequest): Map<string, readonly Finding[] | undefined> {
		const { originalFindings = [] } = request.validation;
		const { change, baseline, dependencies, options, analyzerVersion } = request.validation.request;
		const files = [...new Set([...change.edits.map((edit) => edit.file), change.finding.file])];
		return new Map(
			files.map((file) => {
				const analysed = originalFindings.find((entry) => entry.file === file);
				if (analysed !== undefined) return [file, analysed.findings];
				const listed = baseline.filter((finding) => finding.file === file);
				if (listed.length > 0) return [file, listed];
				const record = this.options.store.savedAnalysis(file);
				const original = dependencies.files.find((entry) => entry.file === file);
				const known =
					record?.status === 'complete' &&
					!record.syntaxError &&
					record.snapshot.savedHash === original?.savedHash &&
					record.snapshot.contentHash === original.contentHash &&
					sameAnalysis(record, { options, analyzerVersion }, change.finding.smellType.code);
				return [file, known ? record.findings : undefined];
			}),
		);
	}

	private observe(file: string): Promise<ObservedReviewFile> {
		return observeFile(file, this.options.readSaved ?? readSavedSource);
	}

	private live(generation: number): boolean {
		return generation === this.generation && !this.disposed;
	}

	private findingCurrent(request: ReviewRequest): boolean {
		const { finding } = request.validation.request.change;
		return this.options.store.findings.some((entry) => entry.id === finding.id && entry.file === finding.file);
	}

	private track(
		request: ReviewRequest,
		files: readonly ObservedReviewFile[],
		runsBefore: ReadonlyMap<string, number>,
		baselines: ReadonlyMap<string, readonly Finding[] | undefined>,
	): void {
		const { change, dependencies } = request.validation.request;
		const states = observedEdits(change, files);
		// Ignore failures from before the accepted edit was saved. Use the run
		// before handoff if saving finished before the review settled.
		const boundaries = new Map<string, number>();
		const accepted: Omit<AcceptedFile, 'failuresAfter'>[] = change.edits.flatMap((edit) => {
			const observed = files.find((entry) => entry.file === edit.file);
			if (states.get(edit.file) !== 'proposed' || observed?.kind !== 'present') return [];
			if (!observed.dirty) boundaries.set(edit.file, runsBefore.get(edit.file) ?? 0);
			return [{ file: edit.file, appliedHash: observed.contentHash, originalHash: edit.originalHash }];
		});
		const runNow = (file: string) => this.options.store.savedAnalysis(file)?.runId ?? 0;
		if (accepted.length === 0) return;
		// Compare against the original snapshots, including the finding's file
		// when the proposal edits only other files.
		const compared = [...new Set([...change.edits.map((edit) => edit.file), change.finding.file])];
		const kept: KeptFile[] = compared.flatMap((file) => {
			if (accepted.some((entry) => entry.file === file)) return [];
			const snapshot = dependencies.files.find((entry) => entry.file === file);
			return snapshot === undefined ? [] : [{ file, contentHash: snapshot.contentHash, savedHash: snapshot.savedHash }];
		});
		const watched = [...accepted, ...kept].map((entry) => entry.file);
		const generation = this.generation;
		let sequence = 0;
		const update = async () => {
			const mine = ++sequence;
			let observed: ObservedReviewFile[];
			try {
				observed = await Promise.all(watched.map((file) => this.observe(file)));
			} catch {
				// Keep the last outcome when a transient read fails.
				return;
			}
			if (mine !== sequence || !this.live(generation)) return;
			for (const entry of accepted) {
				const seen = observed.find((file) => file.file === entry.file);
				// A save not announced by onWillSave (e.g. an external write).
				if (
					seen?.kind === 'present' &&
					!seen.dirty &&
					seen.contentHash === entry.appliedHash &&
					!boundaries.has(entry.file)
				)
					boundaries.set(entry.file, runNow(entry.file));
			}
			const outcome = deriveSavedOutcome({
				selected: change.finding,
				baselines,
				targets: change.edits.map((edit) => edit.file),
				accepted: accepted.map((entry) => ({ ...entry, failuresAfter: boundaries.get(entry.file) })),
				kept,
				analysis: {
					options: request.validation.request.options,
					analyzerVersion: request.validation.request.analyzerVersion,
				},
				observed,
				savedAnalysis: (file) => this.options.store.savedAnalysis(file),
				fileState: (file) => this.options.store.fileState(file),
				compare: this.options.compare,
			});
			if (JSON.stringify(outcome) === JSON.stringify(this.current)) return;
			this.current = outcome;
			this.saved.fire(outcome);
			// An outdated outcome stays outdated until a fresh review.
			if (outcome.kind === 'outdated') this.stopTracking();
		};
		const relevant = (file: string) => watched.includes(file);
		const refresh = () => {
			void update();
		};
		this.tracking = [
			this.options.store.onDidChange(refresh),
			this.options.snapshots.onDidInvalidate((file) => {
				if (relevant(file)) refresh();
			}),
			vscode.workspace.onDidChangeTextDocument(({ document }) => {
				if (relevant(document.uri.fsPath)) refresh();
			}),
			vscode.workspace.onWillSaveTextDocument(({ document }) => {
				if (accepted.some((entry) => entry.file === document.uri.fsPath))
					boundaries.set(document.uri.fsPath, runNow(document.uri.fsPath));
			}),
			vscode.workspace.onDidSaveTextDocument((document) => {
				if (relevant(document.uri.fsPath)) refresh();
			}),
			vscode.workspace.onDidDeleteFiles(({ files: deleted }) => {
				if (deleted.some((uri) => relevant(uri.fsPath))) refresh();
			}),
		];
		refresh();
	}

	private clearOutcome(): void {
		if (this.current === undefined) return;
		this.current = undefined;
		if (!this.disposed) this.saved.fire(undefined);
	}

	private stopTracking(): void {
		this.tracking.forEach((subscription) => {
			subscription.dispose();
		});
		this.tracking = [];
	}
}
