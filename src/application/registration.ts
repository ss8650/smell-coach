import * as vscode from 'vscode';
import {
	COMMANDS,
	APPLICATION_READY_CONTEXT_KEY,
	APPLICATION_FINDING_CONTEXT_KEY,
	INVESTIGATION_RUNNING_CONTEXT_KEY,
} from '../contributions';
import type { FindingApplication, FindingCommandTarget, EvidenceReference } from '../domain';

export function registerApplication(context: vscode.ExtensionContext, application: FindingApplication): void {
	const updateContexts = () => {
		const state = application.state;
		void vscode.commands.executeCommand('setContext', APPLICATION_READY_CONTEXT_KEY, state.available);
		void vscode.commands.executeCommand('setContext', APPLICATION_FINDING_CONTEXT_KEY, state.finding !== undefined);
		void vscode.commands.executeCommand(
			'setContext',
			INVESTIGATION_RUNNING_CONTEXT_KEY,
			state.explanation.kind === 'running' || state.suggestion.kind === 'running',
		);
	};
	updateContexts();
	context.subscriptions.push(application.onDidChange(updateContexts));
	const action = (run: () => Promise<void>) => async (target?: FindingCommandTarget) => {
		try {
			if (target !== undefined) application.select('finding' in target ? target.finding : target);
			await run();
		} catch (error) {
			void vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
		}
	};
	context.subscriptions.push(
		vscode.commands.registerCommand(
			COMMANDS.explain,
			action(() => application.explain()),
		),
		vscode.commands.registerCommand(
			COMMANDS.suggestChange,
			action(() => application.suggest()),
		),
		vscode.commands.registerCommand(
			COMMANDS.previewChange,
			action(() => application.preview()),
		),
		vscode.commands.registerCommand(COMMANDS.cancelInvestigation, () => {
			application.cancel();
		}),
		vscode.commands.registerCommand(COMMANDS.revealEvidence, async (evidence: EvidenceReference) => {
			try {
				await application.revealEvidence(evidence);
			} catch (error) {
				void vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
			}
		}),
	);
}
