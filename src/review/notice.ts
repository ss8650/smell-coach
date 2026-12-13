import type { Finding, ReviewOutcome, SavedReviewOutcome, SuggestedChange } from '../domain';
import { observedAcceptance, observedEdits } from './observe';

export const FULL_PROPOSAL_CHECKS =
	'Checks ran on the complete proposal, not on a partly accepted subset, and do not prove behaviour is preserved.';

export const CHANGED_AFTER_REVIEW =
	"The file changed after review; SmellCoach can't tell which suggested edits remain.";

export function reviewNotice(change: SuggestedChange, outcome: ReviewOutcome): string {
	if (outcome.kind !== 'observed') return outcome.detail;
	const states = [...observedEdits(change, outcome.files).values()];
	// A target that holds neither its original nor the proposal (formatted,
	// edited again, deleted) says nothing about which edits were applied.
	if (states.some((state) => state === 'other' || state === 'deleted'))
		return `${CHANGED_AFTER_REVIEW} ${FULL_PROPOSAL_CHECKS}`;
	switch (observedAcceptance(change, outcome)) {
		case 'all':
			return `Applied. Save to re-analyse. ${FULL_PROPOSAL_CHECKS}`;
		case 'some': {
			const applied = states.filter((state) => state === 'proposed').length;
			return `Applied part of the change (${applied} of ${states.length} files). Save to re-analyse. ${FULL_PROPOSAL_CHECKS}`;
		}
		default:
			// The native result cannot distinguish discarding from a failure or an empty selection.
			return 'No suggested edits were applied.';
	}
}

const verdict = { still: 'is still reported', nearby: 'may still be reported nearby', gone: 'is no longer reported' };

export function savedOutcomeNotice(finding: Finding, outcome: SavedReviewOutcome): string {
	switch (outcome.kind) {
		case 'outdated':
			return `This result is outdated. ${outcome.files.flatMap((file) => file.detail ?? []).join(' ')}`.trim();
		case 'failed':
			return `Analysis failed after saving. ${outcome.files.flatMap((file) => (file.status === 'failed' ? (file.detail ?? []) : [])).join(' ')}`.trim();
		case 'pending': {
			const unsaved = outcome.files.filter((file) => file.status === 'unsaved').length;
			return unsaved > 0
				? `Applied. Save to re-analyse (${unsaved} of ${outcome.files.length} files unsaved).`
				: 'Analysing the saved change…';
		}
		case 'complete': {
			const introduced = outcome.comparison.introduced.length;
			const added =
				introduced === 0 ? 'No new findings.' : `${introduced} new ${introduced === 1 ? 'finding' : 'findings'}.`;
			return `After saving, ${finding.smellType.code} ${verdict[outcome.comparison.selected]}. ${added} Fewer findings do not prove behaviour is preserved.`;
		}
	}
}
