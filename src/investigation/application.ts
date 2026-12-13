// Each run has its own request ID so late results cannot overwrite a newer finding or operation.
import type {
	ApplicationServices,
	ApplicationViewState,
	CandidateValidation,
	Disposable,
	EvidenceReference,
	Explanation,
	Finding,
	FindingApplication,
	InvestigationOperation,
	InvestigationRequest,
	InvestigationResult,
	InvestigationStep,
	OperationView,
	ReviewOutcome,
	SavedReviewOutcome,
	SmellDocumentation,
	SnapshotSet,
	SuggestedChange,
	SuggestionBasis,
	SuggestionOutcome,
} from '../domain';
import { Emitter } from '../events';
import { explanationUsesDocumentation } from '../pipeline';
import { dependsOn, findingKey, SessionResults, type SessionEntry } from './session';
import { reviewableSuggestion, validateSuggestion, validationFinished } from './suggestionValidation';

type Completed<T> = OperationView<T> & { readonly kind: 'completed' };

interface ActiveRun {
	readonly operation: InvestigationOperation;
	readonly requestId: string;
	readonly controller: AbortController;
	steps: readonly InvestigationStep[];
}

const ACTION_NAME: Record<InvestigationOperation, string> = { explain: 'Explain', suggest: 'Suggest change' };

const FAILURE_TEXT: Record<(InvestigationResult & { kind: 'failed' })['reason'], string> = {
	noEvidence: 'No evidence could be gathered for this finding.',
	deadline: 'The investigation ran out of time.',
	invalidAnswer: 'The investigation produced no valid answer.',
	judgeError: 'The investigation could not run.',
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const stopped = (steps: readonly InvestigationStep[]): readonly InvestigationStep[] =>
	steps.map((step) => (step.status === 'running' ? { ...step, status: 'cancelled' as const } : step));

export function createFindingApplication(services: ApplicationServices): FindingApplication {
	return new InvestigationApplication(services);
}

class InvestigationApplication implements FindingApplication {
	private readonly changed = new Emitter<ApplicationViewState>();
	readonly onDidChange = this.changed.event;
	private readonly session: SessionResults;
	private readonly subscriptions: Disposable[];

	private finding: Finding | undefined;
	// Async work checks this revision before updating the selected finding.
	private generation = 0;
	private nextRequest = 0;
	private active: ActiveRun | undefined;
	private explanation: OperationView<Explanation> = { kind: 'idle' };
	private suggestion: OperationView<SuggestionOutcome> = { kind: 'idle' };
	private basis: SuggestionBasis | undefined;
	private validation: CandidateValidation | undefined;
	private validationController: AbortController | undefined;
	private review: ReviewOutcome | undefined;
	private reviewing = false;
	private reviewedGeneration: number | undefined;
	private savedOutcome: SavedReviewOutcome | undefined;
	private disposed = false;

	constructor(private readonly services: ApplicationServices) {
		this.session = new SessionResults(services.investigation, services.snapshots);
		this.subscriptions = [
			services.snapshots.onDidInvalidate((file) => {
				this.invalidate(file);
			}),
			services.reviewer.onDidChangeSavedOutcome((outcome) => {
				if (this.reviewedGeneration !== this.generation) return;
				this.savedOutcome = outcome;
				this.fire();
			}),
		];
	}

	get state(): ApplicationViewState {
		return {
			available: !this.disposed,
			canPreview: this.previewCandidate() !== undefined,
			finding: this.finding,
			explanation: this.explanation,
			suggestion: this.suggestion,
			validation: this.validation,
			review: this.review,
			savedOutcome: this.savedOutcome,
		};
	}

	select(finding: Finding): void {
		if (this.finding !== undefined && findingKey(this.finding) === findingKey(finding)) {
			this.finding = finding;
			return;
		}
		this.abortActive();
		this.abortValidation();
		this.services.reviewer.cancel();
		this.generation++;
		this.finding = finding;
		this.explanation = { kind: 'idle' };
		this.suggestion = { kind: 'idle' };
		this.basis = undefined;
		this.validation = undefined;
		this.review = undefined;
		this.reviewedGeneration = undefined;
		this.savedOutcome = undefined;
		this.fire();
		void this.restore(this.generation, finding);
	}

	async explain(): Promise<void> {
		const run = this.begin('explain');
		const finding = this.finding;
		const prepared = await this.prepare(run, finding !== undefined && explanationUsesDocumentation(finding));
		if (prepared === undefined) return;
		const request: InvestigationRequest = { ...prepared, id: run.requestId, operation: 'explain' };
		await this.investigate(run, request);
	}

	async suggest(): Promise<void> {
		const run = this.begin('suggest');
		this.abortValidation();
		this.services.reviewer.cancel();
		this.validation = undefined;
		this.review = undefined;
		this.reviewedGeneration = undefined;
		this.savedOutcome = undefined;
		this.fire();
		// Use documentation as the analyzer-version fallback when no saved analysis exists.
		const prepared = await this.prepare(run, true);
		if (prepared === undefined) return;
		// Suggest change can investigate independently when there is no current conclusion.
		const basis = await this.currentBasis();
		if (!this.isActive(run)) return;
		const request: InvestigationRequest = {
			...prepared,
			id: run.requestId,
			operation: 'suggest',
			...(basis ? { basedOn: basis } : {}),
		};
		await this.investigate(run, request);
	}

	cancel(): void {
		this.abortActive();
	}

	async preview(): Promise<void> {
		const generation = this.generation;
		const candidate = this.previewCandidate();
		if (candidate === undefined) {
			throw new Error('Preview change needs a current suggested change whose required checks passed.');
		}
		const { suggestion, validation } = candidate;
		this.reviewing = true;
		this.fire();
		let outcome: ReviewOutcome;
		try {
			const current =
				(await this.services.snapshots.isCurrent(suggestion.dependencies)) &&
				(await this.services.snapshots.isCurrent(validation.request.dependencies));
			// Recheck state after asynchronous freshness checks.
			const now = this.suggestion;
			if (
				this.disposed ||
				generation !== this.generation ||
				now.kind !== 'completed' ||
				now.result !== suggestion.result ||
				this.validation !== validation
			) {
				this.reviewing = false;
				this.fire();
				return;
			}
			outcome = current
				? await this.services.reviewer.review({ validation })
				: { kind: 'stale', detail: 'Source or evidence changed. Request a fresh suggested change.' };
		} catch (error) {
			outcome = { kind: 'failed', detail: messageOf(error) };
		}
		this.reviewing = false;
		// Accepted edits can mark the view stale before review settles. Match the proposal by identity.
		const now = this.suggestion;
		if (generation !== this.generation || now.kind !== 'completed' || now.result !== suggestion.result) {
			this.fire();
			return;
		}
		if (outcome.kind === 'stale') this.suggestion = { ...now, current: false };
		this.review = outcome;
		if (outcome.kind === 'observed') {
			this.reviewedGeneration = generation;
			this.savedOutcome = this.services.reviewer.savedOutcome;
		}
		this.fire();
	}

	revealEvidence(evidence: EvidenceReference): Promise<void> {
		return this.services.navigate(evidence);
	}

	dispose(): void {
		if (this.disposed) return;
		this.abortActive();
		this.abortValidation();
		this.services.reviewer.cancel();
		this.disposed = true;
		this.subscriptions.forEach((subscription) => {
			subscription.dispose();
		});
		this.session.clear();
		this.changed.dispose();
	}

	private begin(operation: InvestigationOperation): ActiveRun {
		if (this.disposed) throw new Error('SmellCoach has shut down.');
		if (this.finding === undefined) throw new Error('Select a finding first.');
		this.abortActive();
		const run: ActiveRun = {
			operation,
			requestId: `${operation}-${++this.nextRequest}`,
			controller: new AbortController(),
			steps: [],
		};
		this.active = run;
		this.setView(operation, { kind: 'running', requestId: run.requestId, steps: [] });
		if (operation === 'explain') this.basis = undefined;
		this.fire();
		return run;
	}

	private async prepare(
		run: ActiveRun,
		withDocumentation: boolean,
	): Promise<{ finding: Finding; documentation?: SmellDocumentation; dependencies: SnapshotSet } | undefined> {
		const finding = this.finding;
		if (finding === undefined) return undefined;
		try {
			const [documentation, dependencies] = await Promise.all([
				withDocumentation ? this.services.store.documentation(finding) : undefined,
				this.services.snapshots.capture([finding.file]),
			]);
			if (!this.isActive(run)) return undefined;
			return documentation === undefined ? { finding, dependencies } : { finding, documentation, dependencies };
		} catch (error) {
			this.fail(run, `${messageOf(error)} Try ${ACTION_NAME[run.operation]} again.`);
			return undefined;
		}
	}

	private async investigate(run: ActiveRun, request: InvestigationRequest): Promise<void> {
		const reused = await this.session.reusable(request.finding, request.operation, request);
		if (!this.isActive(run)) return;
		if (reused !== undefined) {
			this.active = undefined;
			this.complete(reused, true);
			return;
		}
		const producer = this.services.investigation.producer;
		const provenance = this.services.investigation.provenanceFor(request);
		let result: InvestigationResult;
		try {
			result = await this.services.investigation.run(request, run.controller.signal, (progress) => {
				if (!this.isActive(run) || progress.requestId !== run.requestId) return;
				run.steps = progress.steps;
				this.setView(run.operation, { kind: 'running', requestId: run.requestId, steps: progress.steps });
				this.fire();
			});
		} catch (error) {
			this.fail(run, `${messageOf(error)} Try ${ACTION_NAME[run.operation]} again.`);
			return;
		}
		if (!this.isActive(run) || result.requestId !== run.requestId) return;
		switch (result.kind) {
			case 'cancelled':
				this.active = undefined;
				this.setView(run.operation, {
					kind: 'cancelled',
					steps: stopped(result.steps.length ? result.steps : run.steps),
				});
				this.fire();
				return;
			case 'failed':
				this.fail(
					run,
					`${FAILURE_TEXT[result.reason]} ${result.detail} Try ${ACTION_NAME[run.operation]} again.`,
					result.steps,
				);
				return;
		}
		if ((result.kind === 'explained') !== (run.operation === 'explain')) {
			this.fail(run, `The investigation returned an unexpected result. Try ${ACTION_NAME[run.operation]} again.`);
			return;
		}
		const current =
			(await this.services.snapshots.isCurrent(request.dependencies)) &&
			(await this.services.snapshots.isCurrent(result.dependencies));
		if (!this.isActive(run)) return;
		this.active = undefined;
		const entry: SessionEntry = { producer, provenance, request, result };
		if (current) this.session.store(entry);
		this.complete(entry, current);
	}

	private complete(entry: SessionEntry, current: boolean): void {
		const { result } = entry;
		if (result.kind === 'explained') {
			this.explanation = { kind: 'completed', result: result.explanation, dependencies: result.dependencies, current };
			this.basis = current ? result.basis : undefined;
			this.fire();
			return;
		}
		const suggestion: OperationView<SuggestionOutcome> = {
			kind: 'completed',
			result: result.outcome,
			dependencies: result.dependencies,
			current,
		};
		this.suggestion = suggestion;
		this.validation = entry.validation;
		this.fire();
		// Notification listeners can change or dispose the application.
		if (
			this.suggestion === suggestion &&
			!this.disposed &&
			result.outcome.kind === 'suggested' &&
			current &&
			entry.validation === undefined
		) {
			void this.check(entry, result.outcome.change);
		}
	}

	private fail(run: ActiveRun, message: string, steps: readonly InvestigationStep[] = run.steps): void {
		if (!this.isActive(run)) return;
		this.active = undefined;
		this.setView(run.operation, { kind: 'failed', message, steps: stopped(steps) });
		this.fire();
	}

	private isActive(run: ActiveRun): boolean {
		return this.active === run && !this.disposed;
	}

	private abortActive(): void {
		const run = this.active;
		if (run === undefined) return;
		this.active = undefined;
		run.controller.abort();
		this.setView(run.operation, { kind: 'cancelled', steps: stopped(run.steps) });
		this.fire();
	}

	private setView(operation: InvestigationOperation, view: OperationView<never>): void {
		if (operation === 'explain') this.explanation = view;
		else this.suggestion = view;
	}

	private async currentBasis(): Promise<SuggestionBasis | undefined> {
		const basis = this.basis;
		if (this.explanation.kind !== 'completed' || !this.explanation.current || basis === undefined) return undefined;
		return (await this.services.snapshots.isCurrent(basis.dependencies)) ? basis : undefined;
	}

	private async restore(generation: number, finding: Finding): Promise<void> {
		for (const operation of ['explain', 'suggest'] as const) {
			const entry = await this.session.reusable(finding, operation);
			if (entry === undefined || generation !== this.generation) continue;
			const view = operation === 'explain' ? this.explanation : this.suggestion;
			if (view.kind === 'idle') this.complete(entry, true);
		}
	}

	private async check(entry: SessionEntry, change: SuggestedChange): Promise<void> {
		this.abortValidation();
		const controller = new AbortController();
		this.validationController = controller;
		const suggestion = this.suggestion;
		const documentedVersion =
			entry.request.operation === 'suggest' ? entry.request.documentation?.analyzerVersion : undefined;
		const validation = await validateSuggestion(
			this.services,
			change,
			entry.result.dependencies,
			documentedVersion,
			controller.signal,
		);
		if (controller.signal.aborted || this.suggestion !== suggestion || this.disposed) return;
		this.validationController = undefined;
		this.validation = validation;
		if (validationFinished(validation)) this.session.attachValidation(entry.result, validation);
		this.fire();
	}

	private abortValidation(): void {
		this.validationController?.abort();
		this.validationController = undefined;
	}

	private previewCandidate() {
		if (this.disposed || this.reviewing || this.active !== undefined) return undefined;
		return reviewableSuggestion(this.suggestion, this.validation);
	}

	private invalidate(file: string): void {
		this.session.invalidate(file);
		let changed = false;
		const outdated = <T>(view: OperationView<T>): OperationView<T> => {
			if (view.kind !== 'completed' || !view.current || !dependsOn(view.dependencies, file)) return view;
			changed = true;
			return { ...(view as Completed<T>), current: false };
		};
		this.explanation = outdated(this.explanation);
		this.suggestion = outdated(this.suggestion);
		if (this.basis !== undefined && dependsOn(this.basis.dependencies, file)) {
			this.basis = undefined;
			changed = true;
		}
		if (this.validation !== undefined && dependsOn(this.validation.request.dependencies, file)) changed = true;
		if (changed) this.fire();
	}

	private fire(): void {
		if (!this.disposed) this.changed.fire(this.state);
	}
}
