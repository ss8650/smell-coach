import type { EvidenceReference, Finding, InvestigationStep, InvestigationStepStatus, OperationView } from '../domain';
import { relativePath } from '../domain';
import { renderMarkdown } from './markdown';

export interface StepView {
	readonly status: InvestigationStepStatus;
	readonly summary: string;
	readonly target: string;
	readonly chosenBy?: 'model';
}

export interface EvidenceView {
	// Send an evidence index back to the host instead of a file path.
	readonly index: number;
	// "report.py:10–14"
	readonly label: string;
	// "Go to report.py, lines 10 to 14"
	readonly description: string;
}

export interface ResultBody {
	// Evidence and preview actions carry this ID to reject stale clicks.
	readonly result: number;
	readonly evidence: readonly EvidenceView[];
	readonly uncertaintyHtml?: string;
	readonly outdated?: string;
	readonly steps: readonly StepView[];
}

export type OperationSectionView =
	| {
			readonly kind: 'running';
			// Cancel carries this ID so it cannot affect a later run.
			readonly request: string;
			readonly label: string;
			readonly current?: string;
			readonly steps: readonly StepView[];
	  }
	| { readonly kind: 'cancelled'; readonly message: string; readonly steps: readonly StepView[] }
	| { readonly kind: 'failed'; readonly message: string; readonly next: string; readonly steps: readonly StepView[] };

// Session-local identities for result objects; the application replaces the
// object whenever the result changes.
const resultIds = new WeakMap<object, number>();
let nextResultId = 0;
export function resultId(result: object): number {
	let id = resultIds.get(result);
	if (id === undefined) {
		id = ++nextResultId;
		resultIds.set(result, id);
	}
	return id;
}

export const steps = (list: readonly InvestigationStep[] | undefined): StepView[] =>
	(list ?? []).map(({ status, summary, target, chosenBy }) => ({
		status,
		summary,
		target,
		...(chosenBy === undefined ? {} : { chosenBy }),
	}));

export function evidenceViews(finding: Finding, evidence: readonly EvidenceReference[]): EvidenceView[] {
	return evidence.map((reference, index) => {
		const file = relativePath(finding.workspaceFolder, reference.file);
		const single = reference.startLine === reference.endLine;
		return {
			index,
			label: single ? `${file}:${reference.startLine}` : `${file}:${reference.startLine}–${reference.endLine}`,
			description: single
				? `Go to ${file}, line ${reference.startLine}`
				: `Go to ${file}, lines ${reference.startLine} to ${reference.endLine}`,
		};
	});
}

export const uncertainty = (text: string): { uncertaintyHtml?: string } =>
	text.trim() === '' ? {} : { uncertaintyHtml: renderMarkdown(text) };

export const outdated = (current: boolean, text: string): { outdated?: string } => (current ? {} : { outdated: text });

const currentStep = (list: readonly InvestigationStep[]): string | undefined =>
	([...list].reverse().find((step) => step.status === 'running') ?? list.at(-1))?.summary;

export function operationSection<T>(
	operation: Exclude<OperationView<T>, { kind: 'idle' | 'completed' }>,
	names: { running: string; action: string; cancelled: string },
): OperationSectionView {
	switch (operation.kind) {
		case 'running': {
			const current = currentStep(operation.steps);
			return {
				kind: 'running',
				request: operation.requestId,
				label: names.running,
				...(current === undefined ? {} : { current }),
				steps: steps(operation.steps),
			};
		}
		case 'cancelled':
			return { kind: 'cancelled', message: names.cancelled, steps: steps(operation.steps) };
		case 'failed':
			return {
				kind: 'failed',
				message: operation.message,
				next: `Try ${names.action} again.`,
				steps: steps(operation.steps),
			};
	}
}
