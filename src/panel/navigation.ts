import * as vscode from 'vscode';
import type { EvidenceReference } from '../domain';
import { PANEL_VIEW_TYPE } from './controller';

// Reserve the active panel tab so opening evidence keeps it visible.
function panelColumns(): Set<vscode.ViewColumn> {
	return new Set(
		vscode.window.tabGroups.all
			.filter(
				(group) =>
					group.activeTab?.input instanceof vscode.TabInputWebview &&
					group.activeTab.input.viewType.endsWith(PANEL_VIEW_TYPE),
			)
			.map((group) => group.viewColumn),
	);
}

function columnFor(uri: vscode.Uri): vscode.ViewColumn {
	const excluded = panelColumns();
	const usable = (column: vscode.ViewColumn | undefined): column is vscode.ViewColumn =>
		column !== undefined && !excluded.has(column);
	const editors = vscode.window.visibleTextEditors.filter((editor) => usable(editor.viewColumn));
	const active = vscode.window.activeTextEditor?.viewColumn;
	return (
		editors.find((editor) => editor.document.uri.toString() === uri.toString())?.viewColumn ??
		(usable(active) ? active : undefined) ??
		editors[0]?.viewColumn ??
		vscode.ViewColumn.Beside
	);
}

export async function revealEvidence(evidence: EvidenceReference): Promise<vscode.TextEditor> {
	const uri = vscode.Uri.file(evidence.file);
	const document = await vscode.workspace.openTextDocument(uri);
	const last = Math.max(document.lineCount - 1, 0);
	const startLine = Math.min(Math.max(evidence.startLine - 1, 0), last);
	const endLine = Math.min(Math.max(evidence.endLine - 1, startLine), last);
	// Reverse the selection so the cursor rests at the start of the evidence.
	const range = new vscode.Range(startLine, 0, endLine, document.lineAt(endLine).range.end.character);
	const editor = await vscode.window.showTextDocument(document, {
		viewColumn: columnFor(uri),
		selection: new vscode.Selection(range.end, range.start),
		preserveFocus: false,
	});
	editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
	return editor;
}
