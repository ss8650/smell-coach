import type {
	ApplicationViewState,
	FindingApplication,
	Finding,
	EvidenceReference,
	CandidateValidator,
	CandidateValidation,
	CandidateValidationRequest,
	ChangeReviewer,
	SavedReviewOutcome,
	ReviewRequest,
	ReviewOutcome,
} from '../domain';
import { Emitter } from '../events';

export const emptyApplicationState = (): ApplicationViewState => ({
	available: false,
	canPreview: false,
	finding: undefined,
	explanation: { kind: 'idle' },
	suggestion: { kind: 'idle' },
	validation: undefined,
	review: undefined,
	savedOutcome: undefined,
});

export interface ApplicationHandlers {
	explain(): Promise<void>;
	suggest(): Promise<void>;
	cancel(): void;
	preview(): Promise<void>;
	revealEvidence(evidence: EvidenceReference): Promise<void>;
}

export class ApplicationStandIn implements FindingApplication {
	private readonly changed = new Emitter<ApplicationViewState>();
	readonly onDidChange = this.changed.event;
	constructor(
		public state = emptyApplicationState(),
		private readonly handlers: Partial<ApplicationHandlers> = {},
	) {}
	select(finding: Finding): void {
		this.setState({ ...emptyApplicationState(), finding, available: this.state.available });
	}
	setState(state: ApplicationViewState): void {
		this.state = state;
		this.changed.fire(state);
	}
	explain(): Promise<void> {
		return this.handlers.explain?.() ?? this.unavailable();
	}
	suggest(): Promise<void> {
		return this.handlers.suggest?.() ?? this.unavailable();
	}
	preview(): Promise<void> {
		return this.handlers.preview?.() ?? this.unavailable();
	}
	cancel(): void {
		this.handlers.cancel?.();
	}
	revealEvidence(evidence: EvidenceReference): Promise<void> {
		return this.handlers.revealEvidence?.(evidence) ?? this.unavailable();
	}
	dispose(): void {
		this.changed.dispose();
	}
	private unavailable(): Promise<never> {
		return Promise.reject(new Error('Investigation and change review are not configured in this build.'));
	}
}

export class ValidationStandIn implements CandidateValidator {
	constructor(private readonly run?: CandidateValidator['validate']) {}
	validate(request: CandidateValidationRequest, signal: AbortSignal): Promise<CandidateValidation> {
		if (this.run) return this.run(request, signal);
		return Promise.resolve({
			status: 'failed',
			request,
			candidateFindings: [],
			scope: 'completeCandidate',
			checks: [
				{
					id: 'syntax',
					name: 'Python syntax',
					required: true,
					status: 'notRun',
					detail: 'Candidate validation is not configured.',
				},
				{ id: 'selectedFindingRemoved', name: 'Selected finding removed', required: true, status: 'notRun' },
				{
					id: 'noNewSelectedSmell',
					name: 'No new findings of the selected smell type',
					required: true,
					status: 'notRun',
				},
			],
		});
	}
}

export class ReviewStandIn implements ChangeReviewer {
	private readonly saved = new Emitter<SavedReviewOutcome | undefined>();
	readonly onDidChangeSavedOutcome = this.saved.event;
	savedOutcome: SavedReviewOutcome | undefined;
	cancelled = 0;
	constructor(private readonly run?: ChangeReviewer['review']) {}
	review(request: ReviewRequest): Promise<ReviewOutcome> {
		return (
			this.run?.(request) ?? Promise.resolve({ kind: 'failed', detail: 'Native change review is not configured.' })
		);
	}
	cancel(): void {
		this.cancelled++;
	}
	setSavedOutcome(outcome: SavedReviewOutcome | undefined): void {
		this.savedOutcome = outcome;
		this.saved.fire(outcome);
	}
	dispose(): void {
		this.saved.dispose();
	}
}
