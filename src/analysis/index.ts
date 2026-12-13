import * as vscode from 'vscode';
import { COMMANDS } from '../contributions';
import type { FindingsStore } from '../domain';

export { AnalysisService, createAnalysisService, type AnalysisServiceOptions } from './service';
export { AnalysisStore, type AnalysisStoreOptions, type Logger } from './store';

export function registerAnalysis(context: vscode.ExtensionContext, store: FindingsStore): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.rescanWorkspace, async () => {
			await store.rescanWorkspace();
			// The user ran the command, so a failure is worth a notification. Not
			// awaited: the command finishes whether or not it is dismissed.
			const status = store.status;
			if (status.kind === 'analyzerMissing' || status.kind === 'analyzerFailed') {
				void vscode.window.showWarningMessage(status.message, 'Show Output').then((choice) => {
					if (choice) {
						void vscode.commands.executeCommand(COMMANDS.showOutput);
					}
				});
			}
		}),
	);
	// The workspace scan on activation. Failures are the store's status, shown
	// in the tree and status bar without a notification.
	void store.rescanWorkspace();
}
