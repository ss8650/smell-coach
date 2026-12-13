import type {
	ApplicationViewState,
	CandidateValidation,
	CheckStatus,
	EvidenceReference,
	Finding,
	InvestigationStep,
} from '../domain';
import { relativePath } from '../domain';
import {
	evidenceViews,
	operationSection,
	outdated,
	resultId,
	steps,
	uncertainty,
	type OperationSectionView,
	type ResultBody,
} from './investigationSection';
import { renderMarkdown } from './markdown';
import { reviewNotice, savedNotice, type NoticeView } from './reviewView';

export interface CheckView {
	readonly status: CheckStatus;
	readonly name: string;
	// Spelled out, so status never rests on colour or icon alone.
	readonly statusLabel: string;
	readonly required: boolean;
	readonly detail?: string;
}

export interface PreviewView {
	readonly enabled: boolean;
	readonly hint?: string;
}

export type SuggestionSectionView =
	| OperationSectionView
	| (ResultBody & { readonly kind: 'noChange'; readonly verdict: string; readonly html: string })
	| (ResultBody & {
			readonly kind: 'suggested';
			readonly reasonHtml: string;
			readonly files: readonly string[];
			readonly checks: readonly CheckView[];
			readonly checksPending?: string;
			readonly checksNote: string;
			readonly preview: PreviewView;
			readonly review?: NoticeView;
			readonly saved?: NoticeView & { readonly files: readonly { label: string; status: string }[] };
	  });

export const CHECKS_NOTE =
	'Checks cover the whole proposal, not a partial selection, and don’t prove the code behaves the same.';

const STATUS_LABELS: Readonly<Record<CheckStatus, string>> = {
	passed: 'Passed',
	failed: 'Failed',
	notRun: 'Not run',
};

function checkViews(validation: CandidateValidation | undefined): CheckView[] {
	return (validation?.checks ?? []).map((check) => ({
		status: check.status,
		name: check.name,
		statusLabel: STATUS_LABELS[check.status],
		required: check.required,
		...(check.detail === undefined ? {} : { detail: check.detail }),
	}));
}

// Explain the disabled state. The application decides canPreview.
function previewHint(state: ApplicationViewState, current: boolean): string {
	if (!current) {
		return 'Suggest change again to preview a current proposal.';
	}
	const checks = state.validation?.checks ?? [];
	if (state.validation?.status === 'cancelled') {
		return 'The checks were cancelled. Suggest change again to check a new proposal.';
	}
	if (checks.some((check) => check.required && check.status === 'failed')) {
		return 'A required check failed, so this change can’t be previewed. Suggest change again for a new proposal.';
	}
	if (checks.length === 0 || checks.some((check) => check.required && check.status !== 'passed')) {
		return 'Preview becomes available when every required check passes.';
	}
	return 'Preview isn’t available right now.';
}

// A suggestion usually cites what its explanation already cited; listing the
// same links twice is clutter, so they are shown once, under the explanation.
function sameEvidence(
	evidence: readonly EvidenceReference[],
	explanation: ApplicationViewState['explanation'],
): boolean {
	if (explanation.kind !== 'completed' || evidence.length !== explanation.result.evidence.length) {
		return false;
	}
	const key = (e: EvidenceReference) => `${e.file}:${e.startLine}:${e.endLine}`;
	const cited = new Set(explanation.result.evidence.map(key));
	return evidence.every((e) => cited.has(key(e)));
}

export function suggestionSection(
	finding: Finding,
	state: ApplicationViewState,
	retained: readonly InvestigationStep[] | undefined,
): SuggestionSectionView | undefined {
	const operation = state.suggestion;
	if (operation.kind === 'idle') {
		return undefined;
	}
	if (operation.kind !== 'completed') {
		return operationSection(operation, {
			running: 'Suggesting a change…',
			action: 'Suggest change',
			cancelled: 'Suggest change was cancelled. No change was proposed.',
		});
	}
	const outcome = operation.result;
	const evidence = outcome.kind === 'suggested' ? outcome.change.evidence : outcome.evidence;
	const body: ResultBody = {
		result: resultId(outcome),
		evidence: sameEvidence(evidence, state.explanation) ? [] : evidenceViews(finding, evidence),
		...uncertainty(outcome.kind === 'suggested' ? outcome.change.uncertainty : outcome.uncertainty),
		...outdated(operation.current, 'The code changed since this suggestion. Suggest change again before previewing.'),
		steps: steps(retained),
	};
	if (outcome.kind === 'noChange') {
		return { ...body, kind: 'noChange', verdict: 'No change suggested', html: renderMarkdown(outcome.reason) };
	}
	const { change } = outcome;
	const checks = checkViews(state.validation);
	const enabled = state.canPreview && operation.current;
	const review = reviewNotice(change, state.review);
	const saved = savedNotice(finding, state.savedOutcome);
	return {
		...body,
		kind: 'suggested',
		reasonHtml: renderMarkdown(change.reason),
		files: [...new Set(change.edits.map((edit) => relativePath(finding.workspaceFolder, edit.file)))],
		checks,
		...(checks.length === 0 ? { checksPending: 'Checks haven’t run yet.' } : {}),
		checksNote: CHECKS_NOTE,
		// After a review the outcome notice says what happened; no hint needed.
		preview: enabled || review !== undefined ? { enabled } : { enabled, hint: previewHint(state, operation.current) },
		...(review === undefined ? {} : { review }),
		...(saved === undefined ? {} : { saved }),
	};
}
