import type { CandidateValidation, RequiredCandidateCheck, SnapshotSet, SuggestedChange } from '../domain';

export const REQUIRED_CANDIDATE_CHECKS: readonly RequiredCandidateCheck[] = [
	'syntax',
	'selectedFindingRemoved',
	'noNewSelectedSmell',
];

export function canReview(result: CandidateValidation): result is CandidateValidation & { readonly status: 'passed' } {
	return (
		result.status === 'passed' &&
		REQUIRED_CANDIDATE_CHECKS.every((id) =>
			result.checks.some((check) => check.id === id && check.required && check.status === 'passed'),
		) &&
		result.checks.every((check) => !check.required || check.status === 'passed')
	);
}

// A single coverage rule for validation/review: evidence references alone are
// insufficient, and every edit must match its captured clean original.
export function snapshotsCoverChange(change: SuggestedChange, dependencies: SnapshotSet): boolean {
	const snapshots = new Map(dependencies.files.map((snapshot) => [snapshot.file, snapshot]));
	return (
		snapshots.has(change.finding.file) &&
		change.evidence.every((entry) => snapshots.has(entry.file)) &&
		change.edits.length > 0 &&
		change.edits.every((edit) => {
			const snapshot = snapshots.get(edit.file);
			return snapshot !== undefined && !snapshot.dirty && snapshot.contentHash === edit.originalHash;
		})
	);
}
