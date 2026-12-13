// Prepared application states for the panel tests, built from
// test/fixtures/scenarios/panel/prepared.json around a given finding. They stand
// in for the application state; no investigation runs.
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type {
	ApplicationViewState,
	CandidateValidation,
	CheckStatus,
	Conclusion,
	Decline,
	EvidenceReference,
	Finding,
	InvestigationStep,
	Provenance,
	SuggestedChange,
	SuggestionOutcome,
} from '../../src/domain';

interface Prepared {
	evidence: { file: string; startLine: number; endLine: number }[];
	steps: InvestigationStep[];
	conclusion: { text: string; uncertainty: string };
	decline: { reason: string; uncertainty: string };
	suggestion: { reason: string; uncertainty: string; replacement: string };
	noChange: { reason: string };
	checks: { id: string; name: string; required: boolean }[];
}

// From out/test/unit back to the repository's fixture.
export const prepared = JSON.parse(
	readFileSync(path.resolve(__dirname, '../../../test/fixtures/scenarios/panel/prepared.json'), 'utf8'),
) as Prepared;

const provenance: Provenance = {
	strategy: 'codeDirected',
	recipe: 'panel-prepared',
	recipeVersion: 1,
	model: 'fixture:panel',
	modelSteps: 0,
	promptVersion: 'fixture-v1',
};
const none = { files: [] };

export const preparedEvidence = (finding: Finding): EvidenceReference[] =>
	prepared.evidence.map((e) => ({ ...e, file: path.join(finding.workspaceFolder, e.file) }));

export const conclusion = (finding: Finding): Conclusion => ({
	kind: 'conclusion',
	finding,
	provenance,
	evidence: preparedEvidence(finding),
	...prepared.conclusion,
});

export const decline = (finding: Finding): Decline => ({
	kind: 'decline',
	finding,
	provenance,
	evidence: preparedEvidence(finding).slice(1),
	...prepared.decline,
});

export const change = (finding: Finding): SuggestedChange => ({
	finding,
	provenance,
	evidence: preparedEvidence(finding),
	reason: prepared.suggestion.reason,
	uncertainty: prepared.suggestion.uncertainty,
	edits: [{ file: finding.file, originalHash: 'original', replacement: prepared.suggestion.replacement, checks: [] }],
});

export const noChange = (finding: Finding): SuggestionOutcome => ({
	kind: 'noChange',
	reason: prepared.noChange.reason,
	evidence: preparedEvidence(finding).slice(0, 1),
	uncertainty: '',
});

// Real validation's shape with the given statuses; prepared, never run.
export function validation(suggested: SuggestedChange, statuses: CheckStatus[]): CandidateValidation {
	const checks = prepared.checks.map((check, i) => ({ ...check, status: statuses[i] ?? 'notRun' }));
	return {
		status: checks.every((check) => check.status === 'passed') ? 'passed' : 'failed',
		scope: 'completeCandidate',
		candidateFindings: [],
		checks: checks.map((check) =>
			check.status === 'failed' ? { ...check, detail: 'Ruff still reports T201 at print_usage.py:5.' } : check,
		),
		request: { change: suggested, options: {}, analyzerVersion: '0.17.6', dependencies: none, baseline: [] },
	};
}

export const idle = (finding: Finding): ApplicationViewState => ({
	available: true,
	canPreview: false,
	finding,
	explanation: { kind: 'idle' },
	suggestion: { kind: 'idle' },
	validation: undefined,
	review: undefined,
	savedOutcome: undefined,
});

export const running = (finding: Finding, operation: 'explanation' | 'suggestion'): ApplicationViewState => ({
	...idle(finding),
	[operation]: { kind: 'running', requestId: 'r1', steps: prepared.steps },
});

export const explained = (finding: Finding, current = true, result: Conclusion | Decline = conclusion(finding)) => ({
	...idle(finding),
	explanation: { kind: 'completed' as const, result, dependencies: none, current },
});

export function suggested(
	finding: Finding,
	statuses: CheckStatus[] = ['passed', 'passed', 'passed'],
	options: { canPreview?: boolean; current?: boolean } = {},
): ApplicationViewState {
	const proposal = change(finding);
	const current = options.current ?? true;
	return {
		...explained(finding),
		canPreview: options.canPreview ?? (current && statuses.every((s) => s === 'passed')),
		suggestion: { kind: 'completed', result: { kind: 'suggested', change: proposal }, dependencies: none, current },
		validation: validation(proposal, statuses),
	};
}
