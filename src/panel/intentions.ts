// Recheck the application state because the panel can lag a render behind.
import type { Finding, FindingApplication } from '../domain';
import { resultId } from './investigationSection';
import { evidenceAt, operationBasis, sameFinding } from './investigationView';
import type { ActionMessage } from './messages';

export type InvestigationAction = Extract<
	ActionMessage,
	{ action: 'explain' | 'suggest' | 'cancel' | 'preview' | 'revealEvidence' }
>;

export interface ShownView {
	readonly finding: Finding;
	readonly revision: number;
}

export const isInvestigationAction = (message: ActionMessage): message is InvestigationAction =>
	message.action !== 'revealLocation' && message.action !== 'retryDocumentation';

export async function dispatchIntention(
	application: FindingApplication,
	shown: ShownView,
	message: InvestigationAction,
): Promise<void> {
	const state = application.state;
	if (message.view !== shown.revision || !state.available || !sameFinding(state.finding, shown.finding)) {
		return;
	}
	const running = state.explanation.kind === 'running' || state.suggestion.kind === 'running';
	switch (message.action) {
		case 'explain':
			if (!running && operationBasis(state.explanation) === message.basis) {
				await application.explain();
			}
			return;
		case 'suggest':
			if (!running && operationBasis(state.suggestion) === message.basis) {
				await application.suggest();
			}
			return;
		case 'cancel':
			if (
				(state.explanation.kind === 'running' && state.explanation.requestId === message.request) ||
				(state.suggestion.kind === 'running' && state.suggestion.requestId === message.request)
			) {
				application.cancel();
			}
			return;
		case 'preview':
			if (
				state.canPreview &&
				state.suggestion.kind === 'completed' &&
				state.suggestion.current &&
				resultId(state.suggestion.result) === message.result
			) {
				await application.preview();
			}
			return;
		case 'revealEvidence': {
			const evidence = evidenceAt(state, message.section, message.index, message.result);
			if (evidence !== undefined) {
				await application.revealEvidence(evidence);
			}
			return;
		}
	}
}
