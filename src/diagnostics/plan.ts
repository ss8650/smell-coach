// The tree shows every finding. Diagnostics cover needs-judgement findings to
// avoid duplicating safe fixes from the analyzer's extension.
import { isWithin, needsJudgement, type Finding } from '../domain';

// Zero-based, as the editor counts. The end character is exclusive.
export interface EditorRange {
	readonly startLine: number;
	readonly startCharacter: number;
	readonly endLine: number;
	readonly endCharacter: number;
}

export interface DiagnosticSpec {
	readonly finding: Finding;
	readonly range: EditorRange;
	readonly message: string;
	readonly code: string;
}

// Analyzers report one-based lines and columns with an exclusive end column.
export function editorRange(finding: Finding): EditorRange {
	const { start, end } = finding.range;
	const startLine = Math.max(start.line - 1, 0);
	const startCharacter = Math.max(start.column - 1, 0);
	let endLine = Math.max(end.line - 1, 0);
	let endCharacter = Math.max(end.column - 1, 0);
	if (endLine < startLine || (endLine === startLine && endCharacter < startCharacter)) {
		endLine = startLine;
		endCharacter = startCharacter;
	}
	return { startLine, startCharacter, endLine, endCharacter };
}

export function diagnosticSpec(finding: Finding): DiagnosticSpec {
	return { finding, range: editorRange(finding), message: finding.message, code: finding.smellType.code };
}

const byPosition = (a: DiagnosticSpec, b: DiagnosticSpec): number =>
	a.range.startLine - b.range.startLine || a.range.startCharacter - b.range.startCharacter;

// Diagnostics by absolute file path, in source order. Files under a suppressed
// path (deleted, or in a removed workspace folder) get none.
export function planDiagnostics(
	findings: readonly Finding[],
	isSuppressed: (file: string) => boolean = () => false,
): Map<string, DiagnosticSpec[]> {
	const byFile = new Map<string, DiagnosticSpec[]>();
	for (const finding of findings) {
		if (!needsJudgement(finding) || isSuppressed(finding.file)) {
			continue;
		}
		const specs = byFile.get(finding.file) ?? [];
		specs.push(diagnosticSpec(finding));
		byFile.set(finding.file, specs);
	}
	for (const specs of byFile.values()) {
		specs.sort(byPosition);
	}
	return byFile;
}

export function signature(specs: readonly DiagnosticSpec[]): string {
	return JSON.stringify(specs.map(({ range, message, code }) => [range, message, code]));
}

export interface TextChange {
	readonly range: EditorRange;
	readonly text: string;
}

// Keep each diagnostic attached to its finding while native marker decorations
// move. Code-action context diagnostics can still carry their saved ranges.
export function trackRange(range: EditorRange, changes: readonly TextChange[]): EditorRange {
	let tracked = range;
	// A document-change event describes all edits against the same old text.
	// Applying later edits first keeps earlier edit coordinates valid.
	const ordered = [...changes].sort(
		(a, b) => b.range.startLine - a.range.startLine || b.range.startCharacter - a.range.startCharacter,
	);
	for (const change of ordered) {
		const { startLine, startCharacter, endLine, endCharacter } = change.range;
		const lines = change.text.split(/\r\n|\r|\n/);
		const insertedEndLine = startLine + lines.length - 1;
		const insertedEndCharacter = lines.length === 1 ? startCharacter + change.text.length : (lines.at(-1)?.length ?? 0);
		const move = (line: number, character: number, end: boolean): [number, number] => {
			if (
				line < startLine ||
				(line === startLine && (character < startCharacter || (end && character === startCharacter)))
			) {
				return [line, character];
			}
			if (line < endLine || (line === endLine && character <= endCharacter)) {
				return [insertedEndLine, insertedEndCharacter];
			}
			return [
				line + insertedEndLine - endLine,
				line === endLine ? insertedEndCharacter + character - endCharacter : character,
			];
		};
		const [nextStartLine, nextStartCharacter] = move(tracked.startLine, tracked.startCharacter, false);
		let [nextEndLine, nextEndCharacter] = move(tracked.endLine, tracked.endCharacter, true);
		if (nextEndLine < nextStartLine || (nextEndLine === nextStartLine && nextEndCharacter < nextStartCharacter)) {
			nextEndLine = nextStartLine;
			nextEndCharacter = nextStartCharacter;
		}
		tracked = {
			startLine: nextStartLine,
			startCharacter: nextStartCharacter,
			endLine: nextEndLine,
			endCharacter: nextEndCharacter,
		};
	}
	return tracked;
}

// Suppress paths while the store may still hold findings for deleted files.
export class SuppressedPaths {
	private readonly paths = new Set<string>();
	private readonly restoredFiles = new Set<string>();

	add(target: string): void {
		this.paths.add(target);
		for (const restored of this.restoredFiles) {
			if (isWithin(target, restored)) {
				this.restoredFiles.delete(restored);
			}
		}
	}

	// Restoring one file keeps its siblings under their parent suppression.
	restore(target: string): boolean {
		let lifted = false;
		for (const suppressed of [...this.paths]) {
			if (isWithin(target, suppressed)) {
				this.paths.delete(suppressed);
				lifted = true;
			}
		}
		if (this.has(target)) {
			this.restoredFiles.add(target);
			lifted = true;
		}
		return lifted;
	}

	has(file: string): boolean {
		if (this.restoredFiles.has(file)) {
			return false;
		}
		for (const suppressed of this.paths) {
			if (isWithin(suppressed, file)) {
				return true;
			}
		}
		return false;
	}
}
