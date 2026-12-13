import { canReview, REQUIRED_CANDIDATE_CHECKS, snapshotsCoverChange } from '../application/validation';
import type {
	ApplicationServices,
	CandidateValidation,
	CandidateValidationRequest,
	OperationView,
	SnapshotSet,
	SuggestedChange,
	SuggestionOutcome,
} from '../domain';

export async function validateSuggestion(
	{ store, validator }: Pick<ApplicationServices, 'store' | 'validator'>,
	change: SuggestedChange,
	dependencies: SnapshotSet,
	documentedVersion: string | undefined,
	signal: AbortSignal,
): Promise<CandidateValidation> {
	// Reuse analysis only when it describes the captured saved file.
	const records = change.edits.flatMap((edit) => {
		const record = store.savedAnalysis(edit.file);
		const snapshot = dependencies.files.find((entry) => entry.file === edit.file);
		return record?.status === 'complete' && record.snapshot.savedHash === snapshot?.savedHash ? [record] : [];
	});
	const first = records.at(0);
	const request: CandidateValidationRequest = {
		change,
		dependencies,
		baseline: records.flatMap((record) => record.findings),
		options: first?.options ?? {},
		analyzerVersion: first?.analyzerVersion ?? documentedVersion ?? '',
	};
	try {
		return await validator.validate(request, signal);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const detail = `Checks could not run: ${message} Request a fresh suggested change.`;
		return {
			status: 'failed',
			request,
			candidateFindings: [],
			scope: 'completeCandidate',
			checks: REQUIRED_CANDIDATE_CHECKS.map((id) => ({ id, name: id, required: true, status: 'notRun', detail })),
		};
	}
}

// Only finished checks can be reused. Incomplete checks are retried on request.
export function validationFinished(validation: CandidateValidation): boolean {
	return (
		validation.status !== 'cancelled' &&
		REQUIRED_CANDIDATE_CHECKS.every((id) =>
			validation.checks.some((check) => check.id === id && check.status !== 'notRun'),
		) &&
		validation.checks.every((check) => !check.required || check.status !== 'notRun')
	);
}

// Native review rechecks snapshot freshness.
export function reviewableSuggestion(
	suggestion: OperationView<SuggestionOutcome>,
	validation: CandidateValidation | undefined,
) {
	if (suggestion.kind !== 'completed' || !suggestion.current || suggestion.result.kind !== 'suggested') return;
	const { change } = suggestion.result;
	if (
		validation?.request.change === change &&
		canReview(validation) &&
		snapshotsCoverChange(change, suggestion.dependencies)
	) {
		return { suggestion, validation };
	}
}
