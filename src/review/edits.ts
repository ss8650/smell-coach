import * as vscode from 'vscode';
import type { FileEdit } from '../domain';

export const REVIEW_EDIT_METADATA: vscode.WorkspaceEditEntryMetadata = {
	needsConfirmation: true,
	label: 'Suggested change',
	description: 'Checks covered the complete proposal, not a partly accepted subset.',
};

export interface ProposedTextEdit {
	readonly uri: vscode.Uri;
	readonly edit: vscode.TextEdit;
	readonly metadata: vscode.WorkspaceEditEntryMetadata;
}

// Compare and insert using the document's line ending, as VS Code does.
export const withLineEnding = (text: string, eol: '\n' | '\r\n'): string => text.replace(/\r?\n/g, eol);

const linesWithEndings = (text: string): string[] => text.split(/(?<=\n)/);

// Trim the common lines so preview and Undo cover just the changed region.
export function proposedTextEdit(document: vscode.TextDocument, edit: FileEdit): ProposedTextEdit | undefined {
	const original = document.getText();
	const replacement = withLineEnding(edit.replacement, document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
	if (original === replacement) return undefined;
	const before = linesWithEndings(original);
	const after = linesWithEndings(replacement);
	let prefix = 0;
	while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < before.length - prefix &&
		suffix < after.length - prefix &&
		before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
	) {
		suffix++;
	}
	const length = (items: readonly string[]) => items.reduce((total, line) => total + line.length, 0);
	const start = length(before.slice(0, prefix));
	const suffixLength = length(before.slice(before.length - suffix));
	const range = new vscode.Range(document.positionAt(start), document.positionAt(original.length - suffixLength));
	const newText = replacement.slice(start, replacement.length - suffixLength);
	return { uri: document.uri, edit: vscode.TextEdit.replace(range, newText), metadata: REVIEW_EDIT_METADATA };
}

// The native freshness guard must run before any text edit.
export function appendProposedEdits(edit: vscode.WorkspaceEdit, proposed: readonly ProposedTextEdit[]): void {
	for (const entry of proposed) edit.set(entry.uri, [[entry.edit, entry.metadata]]);
}
