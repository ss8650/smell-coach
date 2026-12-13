import * as vscode from 'vscode';
import * as z from 'zod';
import { COMMANDS } from '../contributions';
import type { Finding, FindingApplication, FindingsStore } from '../domain';
import { DocumentationPanel } from './controller';

const findingArgument = z.object({
	file: z.string(),
	workspaceFolder: z.string(),
	smellType: z.object({ code: z.string() }),
	range: z.object({ start: z.object({ line: z.number() }) }),
});

const isFinding = (value: unknown): value is Finding => findingArgument.safeParse(value).success;

// Without an argument (e.g. from a keybinding), the finding under the cursor.
function findingAtCursor(store: FindingsStore): Finding | undefined {
	const editor = vscode.window.activeTextEditor;
	if (editor === undefined) {
		return undefined;
	}
	const file = editor.document.uri.fsPath;
	const line = editor.selection.active.line + 1;
	return store.findings.find((f) => f.file === file && f.range.start.line <= line && line <= f.range.end.line);
}

export { revealEvidence } from './navigation';

export function registerPanel(
	context: vscode.ExtensionContext,
	store: FindingsStore,
	application?: FindingApplication,
): DocumentationPanel {
	const panel = new DocumentationPanel(context.extensionUri, store, application);
	context.subscriptions.push(
		panel,
		vscode.commands.registerCommand(COMMANDS.showDocumentation, async (argument?: unknown) => {
			const finding = isFinding(argument) ? argument : findingAtCursor(store);
			if (finding !== undefined) {
				await panel.show(finding);
			}
		}),
	);
	return panel;
}
