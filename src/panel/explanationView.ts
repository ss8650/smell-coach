import type { ApplicationViewState, Finding, InvestigationStep } from '../domain';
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

export type ExplanationSectionView =
	| OperationSectionView
	| (ResultBody & { readonly kind: 'conclusion'; readonly html: string })
	| (ResultBody & { readonly kind: 'decline'; readonly verdict: string; readonly html: string });

export function explanationSection(
	finding: Finding,
	operation: ApplicationViewState['explanation'],
	retained: readonly InvestigationStep[] | undefined,
): ExplanationSectionView | undefined {
	if (operation.kind === 'idle') {
		return undefined;
	}
	if (operation.kind !== 'completed') {
		return operationSection(operation, {
			running: 'Explaining…',
			action: 'Explain',
			cancelled: 'Explain was cancelled. Nothing was concluded from the steps that ran.',
		});
	}
	const result = operation.result;
	const body: ResultBody = {
		result: resultId(result),
		evidence: evidenceViews(finding, result.evidence),
		...uncertainty(result.uncertainty),
		...outdated(operation.current, 'The code changed since this explanation. Explain again for a current one.'),
		steps: steps(retained),
	};
	return result.kind === 'conclusion'
		? { ...body, kind: 'conclusion', html: renderMarkdown(result.text) }
		: { ...body, kind: 'decline', verdict: 'No change recommended', html: renderMarkdown(result.reason) };
}
