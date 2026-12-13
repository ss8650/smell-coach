import * as vscode from 'vscode';
import { COMMANDS } from '../contributions';
import type { Finding, SourceRange } from '../domain';
import { outputChannel } from '../output';

// Domain positions count from one; VS Code's from zero.
export const toRange = (range: SourceRange): vscode.Range =>
	new vscode.Range(
		Math.max(range.start.line - 1, 0),
		Math.max(range.start.column - 1, 0),
		Math.max(range.end.line - 1, 0),
		Math.max(range.end.column - 1, 0),
	);

// An editor already showing the file keeps its column, so a second click
// doesn't open the file again beside the panel.
function columnFor(uri: vscode.Uri): vscode.ViewColumn | undefined {
	return vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === uri.toString())
		?.viewColumn;
}

export async function revealLocation(file: string, selection: vscode.Range): Promise<vscode.TextEditor> {
	const uri = vscode.Uri.file(file);
	const document = await vscode.workspace.openTextDocument(uri);
	const editor = await vscode.window.showTextDocument(document, {
		viewColumn: columnFor(uri) ?? vscode.ViewColumn.One,
		selection,
		preserveFocus: false,
	});
	editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
	return editor;
}

export async function openFinding(finding: Finding): Promise<void> {
	const editor = await revealLocation(finding.file, toRange(finding.range));
	try {
		await vscode.commands.executeCommand(COMMANDS.showDocumentation, finding);
	} catch (error) {
		outputChannel().error(`Couldn't show the smell documentation for ${finding.smellType.code}.`, error);
	}
	// The panel may have taken focus; give it back to the editor.
	await vscode.window.showTextDocument(editor.document, {
		viewColumn: editor.viewColumn ?? vscode.ViewColumn.Active,
		preserveFocus: false,
	});
}

export async function openLocation(file: string, line: number): Promise<void> {
	const position = new vscode.Position(Math.max(line - 1, 0), 0);
	await revealLocation(file, new vscode.Range(position, position));
}
