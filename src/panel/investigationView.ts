import type {
	ApplicationViewState,
	EvidenceReference,
	Finding,
	InvestigationStep,
	OperationView,
	SourcePosition,
} from '../domain';
import { explanationSection, type ExplanationSectionView } from './explanationView';
import { resultId } from './investigationSection';
import { suggestionSection, type SuggestionSectionView } from './suggestionView';

export type Section = 'explanation' | 'suggestion';

export interface ActionView {
	readonly enabled: boolean;
	// Queued clicks must match the section state they were drawn for.
	readonly basis: string;
	// At most one action in the panel is primary: the natural next step.
	readonly primary: boolean;
}

export interface InvestigationPanelView {
	readonly explain: ActionView;
	readonly suggest: ActionView;
	readonly explanation?: ExplanationSectionView;
	readonly suggestion?: SuggestionSectionView;
	readonly documentationSecondary: boolean;
	// Keep the text stable between progress updates to avoid repeated announcements.
	readonly announcements: Readonly<Record<Section, string>>;
}

// Steps the panel saw while an operation ran, kept for its finished result.
export interface RetainedSteps {
	readonly explanation?: readonly InvestigationStep[];
	readonly suggestion?: readonly InvestigationStep[];
}

const samePosition = (a: SourcePosition, b: SourcePosition): boolean => a.line === b.line && a.column === b.column;

// A rescan can reuse a finding ID even if its message or end position changed.
export const sameFinding = (a: Finding | undefined, b: Finding | undefined): boolean =>
	a !== undefined &&
	b !== undefined &&
	(a === b ||
		(a.id === b.id &&
			a.file === b.file &&
			a.workspaceFolder === b.workspaceFolder &&
			a.smellType.analyzer === b.smellType.analyzer &&
			a.smellType.code === b.smellType.code &&
			a.message === b.message &&
			samePosition(a.range.start, b.range.start) &&
			samePosition(a.range.end, b.range.end) &&
			a.analyzerFix === b.analyzerFix &&
			a.analysisNote === b.analysisNote));

function announcement(section: ExplanationSectionView | SuggestionSectionView | undefined, name: string): string {
	switch (section?.kind) {
		case undefined:
			return '';
		case 'running':
			return section.label;
		case 'cancelled':
			return `${name} cancelled.`;
		case 'failed':
			return `${name} failed. ${section.message}`;
		case 'conclusion':
			return section.outdated ?? 'Explanation ready.';
		case 'decline':
		case 'noChange':
			return section.outdated ?? `${section.verdict}.`;
		case 'suggested': {
			const latest = section.saved ?? section.review;
			if (latest !== undefined) {
				return latest.text;
			}
			if (section.outdated !== undefined) {
				return section.outdated;
			}
			if (section.checksPending !== undefined) {
				return 'Suggested change ready. Checks haven’t run yet.';
			}
			return section.preview.enabled
				? 'Suggested change ready. All required checks passed.'
				: 'Suggested change ready. It can’t be previewed yet.';
		}
	}
}

export function investigationView(
	finding: Finding,
	state: ApplicationViewState,
	retained: RetainedSteps = {},
): InvestigationPanelView | undefined {
	const mine = sameFinding(state.finding, finding);
	if (!state.available || !mine) {
		return undefined;
	}
	const explanation = explanationSection(finding, state.explanation, retained.explanation);
	const suggestion = suggestionSection(finding, state, retained.suggestion);
	const running = state.explanation.kind === 'running' || state.suggestion.kind === 'running';
	const explained = state.explanation.kind === 'completed' ? state.explanation : undefined;
	const suggested = state.suggestion.kind === 'completed' && state.suggestion.current ? state.suggestion : undefined;
	// The guided next step: Explain first; after a current conclusion,
	// Suggest change; once a change exists, Preview change in its section.
	const primary: 'explain' | 'suggest' | 'none' =
		running || suggested !== undefined
			? 'none'
			: !explained?.current
				? 'explain'
				: explained.result.kind === 'conclusion'
					? 'suggest'
					: 'none';
	return {
		explain: { enabled: !running, primary: primary === 'explain', basis: operationBasis(state.explanation) },
		suggest: { enabled: !running, primary: primary === 'suggest', basis: operationBasis(state.suggestion) },
		...(explanation === undefined ? {} : { explanation }),
		...(suggestion === undefined ? {} : { suggestion }),
		documentationSecondary: explained !== undefined,
		announcements: {
			explanation: announcement(explanation, 'Explain'),
			suggestion: announcement(suggestion, 'Suggest change'),
		},
	};
}

export const operationBasis = (operation: OperationView<object>): string =>
	operation.kind === 'completed'
		? `completed:${String(resultId(operation.result))}`
		: operation.kind === 'running'
			? `running:${operation.requestId}`
			: operation.kind;

export function evidenceAt(
	state: ApplicationViewState,
	section: Section,
	index: number,
	result: number,
): EvidenceReference | undefined {
	if (section === 'explanation') {
		const explanation = state.explanation;
		return explanation.kind === 'completed' && resultId(explanation.result) === result
			? explanation.result.evidence[index]
			: undefined;
	}
	if (state.suggestion.kind !== 'completed' || resultId(state.suggestion.result) !== result) {
		return undefined;
	}
	const outcome = state.suggestion.result;
	return (outcome.kind === 'suggested' ? outcome.change.evidence : outcome.evidence)[index];
}
