import type { Finding, SmellDocumentation } from './finding';
import type { FindingComparison, AnalysisOptions } from './adapter';
import type { SnapshotService, SnapshotSet } from './snapshot';
import type { Event, Disposable, FindingsStore } from './store';
import type { EvidenceSpan } from './recipe';
import type { FailureReason, StrategyKind } from './pipeline';
import type {
	CheckResult,
	Conclusion,
	EvidenceReference,
	Explanation,
	InvestigationStep,
	SuggestedChange,
} from './workflow';

// The cache key includes provenance to invalidate old results when it changes.
export interface Provenance {
	readonly strategy: StrategyKind;
	readonly recipe: string;
	readonly recipeVersion: number;
	readonly model: string;
	readonly modelSteps: number;
	readonly promptVersion: string;
	// Set on a suggestion: the provenance of the explanation it builds on.
	readonly basedOn?: Provenance;
}

export type InvestigationOperation = 'explain' | 'suggest';

interface RequestBase {
	// Correlates progress and results with the caller's request.
	readonly id: string;
	readonly finding: Finding;
	// Suggestions use the documentation's analyzer version for their checks.
	readonly documentation?: SmellDocumentation;
	// Snapshots of the selected source taken when the request was made.
	readonly dependencies: SnapshotSet;
}

export interface ExplainRequest extends RequestBase {
	readonly operation: 'explain';
}

// Self-contained inputs a suggestion needs from a completed conclusion.
export interface SuggestionBasis {
	readonly explanation: Conclusion;
	// Edits may touch any line shown in full, including uncited evidence.
	readonly evidence: readonly EvidenceSpan[];
	// Snapshots of the source and evidence files, captured when they were
	// read. The service rechecks them before building on the explanation.
	readonly dependencies: SnapshotSet;
}

export interface SuggestRequest extends RequestBase {
	readonly operation: 'suggest';
	// Without a current conclusion, the suggestion service gathers one first.
	readonly basedOn?: SuggestionBasis;
}

export type InvestigationRequest = ExplainRequest | SuggestRequest;

export type SuggestionOutcome =
	| { readonly kind: 'suggested'; readonly change: SuggestedChange }
	| {
			readonly kind: 'noChange';
			readonly reason: string;
			readonly evidence: readonly EvidenceReference[];
			readonly uncertainty: string;
	  };

export interface InvestigationProgress {
	readonly requestId: string;
	readonly steps: readonly InvestigationStep[];
}

interface ResultBase {
	readonly requestId: string;
	readonly dependencies: SnapshotSet;
	readonly provenance: Provenance;
	readonly steps: readonly InvestigationStep[];
}

export type InvestigationResult = ResultBase &
	(
		| {
				readonly kind: 'explained';
				readonly explanation: Explanation;
				// Pass through to SuggestRequest.basedOn while dependencies are current.
				readonly basis?: SuggestionBasis;
		  }
		| { readonly kind: 'suggestion'; readonly outcome: SuggestionOutcome }
		| { readonly kind: 'cancelled' }
		| {
				readonly kind: 'failed';
				readonly reason: FailureReason;
				readonly detail: string;
		  }
	);

export interface InvestigationService {
	// Identity of the producer (e.g. 'pipeline' or a fixture), part of the
	// session cache identity.
	readonly producer: string;
	// Predicts provenance for cache lookup without running an investigation.
	provenanceFor(request: InvestigationRequest): Provenance;
	// Cancellation and failure both resolve as results.
	run(
		request: InvestigationRequest,
		signal: AbortSignal,
		progress: (value: InvestigationProgress) => void,
	): Promise<InvestigationResult>;
}

export interface CandidateValidationRequest {
	readonly options: AnalysisOptions;
	readonly analyzerVersion: string;
	readonly change: SuggestedChange;
	readonly dependencies: SnapshotSet;
	readonly baseline: readonly Finding[];
}
// A file entry with an empty findings list records a known clean original.
export interface OriginalFindings {
	readonly file: string;
	readonly findings: readonly Finding[];
}
export interface CandidateValidation {
	readonly status: 'passed' | 'failed' | 'cancelled';
	readonly request: CandidateValidationRequest;
	readonly checks: readonly CheckResult[];
	readonly candidateFindings: readonly Finding[];
	// Complete baseline for saved-outcome comparison, including files absent from the store.
	readonly originalFindings?: readonly OriginalFindings[];
	readonly scope: 'completeCandidate';
}
export interface CandidateValidator {
	validate(request: CandidateValidationRequest, signal: AbortSignal): Promise<CandidateValidation>;
}

// Existing unrelated findings do not fail validation.
export type RequiredCandidateCheck = 'syntax' | 'selectedFindingRemoved' | 'noNewSelectedSmell';

export interface ReviewRequest {
	readonly validation: CandidateValidation & { readonly status: 'passed' };
}
export type ObservedReviewFile =
	| { readonly file: string; readonly kind: 'deleted' }
	| {
			readonly file: string;
			readonly kind: 'present';
			readonly contentHash: string;
			readonly savedHash: string;
			readonly dirty: boolean;
	  };

export interface SavedOutcomeFile {
	readonly file: string;
	readonly status: 'unsaved' | 'awaitingAnalysis' | 'analysed' | 'failed';
	readonly savedHash?: string;
	readonly runId?: number;
	readonly detail?: string;
}
export type SavedReviewOutcome =
	| { readonly kind: 'pending' | 'failed' | 'outdated'; readonly files: readonly SavedOutcomeFile[] }
	| { readonly kind: 'complete'; readonly files: readonly SavedOutcomeFile[]; readonly comparison: FindingComparison };
export type ReviewOutcome =
	| { readonly kind: 'stale'; readonly detail: string }
	| { readonly kind: 'failed'; readonly detail: string }
	// A native boolean is recorded, never interpreted as the selected subset.
	| { readonly kind: 'observed'; readonly nativeAccepted: boolean; readonly files: readonly ObservedReviewFile[] };
export interface ChangeReviewer extends Disposable {
	readonly savedOutcome: SavedReviewOutcome | undefined;
	// Fires undefined when a new review or cancel() clears the last outcome.
	readonly onDidChangeSavedOutcome: Event<SavedReviewOutcome | undefined>;
	review(request: ReviewRequest): Promise<ReviewOutcome>;
	// Blocks late native acceptance and stops observing saved outcomes.
	cancel(): void;
}

export type OperationView<T> =
	| { readonly kind: 'idle' }
	| { readonly kind: 'running'; readonly requestId: string; readonly steps: readonly InvestigationStep[] }
	| { readonly kind: 'completed'; readonly result: T; readonly dependencies: SnapshotSet; readonly current: boolean }
	| { readonly kind: 'cancelled'; readonly steps: readonly InvestigationStep[] }
	| { readonly kind: 'failed'; readonly message: string; readonly steps: readonly InvestigationStep[] };

export interface ApplicationViewState {
	readonly available: boolean;
	// Computed from freshness, required checks and active review state.
	readonly canPreview: boolean;
	readonly finding: Finding | undefined;
	readonly explanation: OperationView<Explanation>;
	readonly suggestion: OperationView<SuggestionOutcome>;
	readonly validation: CandidateValidation | undefined;
	readonly review: ReviewOutcome | undefined;
	readonly savedOutcome: SavedReviewOutcome | undefined;
}

export interface FindingApplication extends Disposable {
	readonly state: ApplicationViewState;
	readonly onDidChange: Event<ApplicationViewState>;
	select(finding: Finding): void;
	explain(): Promise<void>;
	suggest(): Promise<void>;
	cancel(): void;
	preview(): Promise<void>;
	revealEvidence(evidence: EvidenceReference): Promise<void>;
}

export type FindingCommandTarget = Finding | { readonly finding: Finding };

export interface ApplicationServices {
	readonly store: FindingsStore;
	readonly snapshots: SnapshotService;
	readonly investigation: InvestigationService;
	readonly validator: CandidateValidator;
	readonly reviewer: ChangeReviewer;
	readonly navigate: (evidence: EvidenceReference) => Promise<void>;
}
