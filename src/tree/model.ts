import type { FindingsFilter } from '../contributions';
import { fixabilityDescription, needsJudgement, type AnalysisStatus, type FileState, type Finding } from '../domain';

export interface FindingNode {
	readonly kind: 'finding';
	readonly finding: Finding;
	// "message (code)"
	readonly label: string;
	// "Ln 12" plus the fixability, e.g. "Ln 12 · Ruff can fix".
	readonly description: string;
}

export interface FileNode {
	readonly kind: 'file';
	// Absolute path.
	readonly file: string;
	// Relative to its workspace folder.
	readonly label: string;
	readonly description: string;
	// Sorted by line, then column.
	readonly findings: readonly FindingNode[];
	// Set when the analyzer can't parse the saved file.
	readonly syntaxErrorLine?: number;
}

// TreeView.message is plain text, so the output link needs its own row.
export interface ShowOutputNode {
	readonly kind: 'showOutput';
	readonly label: string;
}

export type RootNode = FileNode | ShowOutputNode;
export type TreeNode = RootNode | FindingNode;

export interface TreeInput {
	readonly findings: readonly Finding[];
	readonly files: readonly string[];
	readonly fileState: (file: string) => FileState | undefined;
	readonly status: AnalysisStatus;
	readonly filter: FindingsFilter;
	// Absolute path of the file in the most recently active editor, if any.
	readonly currentFile: string | undefined;
	// The path as the user sees it, relative to its workspace folder.
	readonly relativePath: (file: string) => string;
}

export interface TreeModel {
	readonly roots: readonly RootNode[];
	// Finding rows shown under the active filter, for the badge.
	readonly count: number;
	// For TreeView.message; undefined clears it.
	readonly message: string | undefined;
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

export function findingNode(finding: Finding): FindingNode {
	const fix = fixabilityDescription(finding);
	return {
		kind: 'finding',
		finding,
		label: `${finding.message} (${finding.smellType.code})`,
		description: fix === undefined ? `Ln ${finding.range.start.line}` : `Ln ${finding.range.start.line} · ${fix}`,
	};
}

const byPosition = (a: Finding, b: Finding): number =>
	a.range.start.line - b.range.start.line || a.range.start.column - b.range.start.column;

function fileDescription(count: number, state: FileState | undefined): string {
	switch (state?.kind) {
		case 'syntaxError':
			return `Can't analyse: syntax error at Ln ${state.line}`;
		case 'unsaved':
			return `${count} · unsaved changes`;
		case 'analysed':
		case undefined:
			return `${count}`;
	}
}

function matchesFilter(finding: Finding, filter: FindingsFilter, currentFile: string | undefined): boolean {
	switch (filter) {
		case 'all':
			return true;
		case 'needsJudgement':
			return needsJudgement(finding);
		case 'currentFile':
			return finding.file === currentFile;
	}
}

// A file the analyzer can't parse is never shown as clean, so its row stays
// under All and Current file. Needs judgement lists findings only.
function showsSyntaxErrorFile(file: string, filter: FindingsFilter, currentFile: string | undefined): boolean {
	switch (filter) {
		case 'all':
			return true;
		case 'needsJudgement':
			return false;
		case 'currentFile':
			return file === currentFile;
	}
}

function emptyMessage(input: TreeInput): string | undefined {
	if (input.filter === 'currentFile' && input.currentFile === undefined) {
		return 'Open a file to see its code smells.';
	}
	const anySyntaxError = input.files.some((file) => input.fileState(file)?.kind === 'syntaxError');
	if (input.findings.length === 0 && !anySyntaxError) {
		return input.status.kind === 'ready'
			? `No code smells found in ${plural(input.status.analysedFileCount, 'file', 'files')}.`
			: undefined;
	}
	switch (input.filter) {
		case 'all':
			return undefined;
		case 'needsJudgement':
			return 'No code smells need judgement.';
		case 'currentFile':
			return 'No code smells in the current file.';
	}
}

export function buildTree(input: TreeInput): TreeModel {
	const byFile = new Map<string, Finding[]>();
	for (const finding of input.findings) {
		if (matchesFilter(finding, input.filter, input.currentFile)) {
			const list = byFile.get(finding.file) ?? [];
			list.push(finding);
			byFile.set(finding.file, list);
		}
	}
	for (const file of input.files) {
		if (
			input.fileState(file)?.kind === 'syntaxError' &&
			!byFile.has(file) &&
			showsSyntaxErrorFile(file, input.filter, input.currentFile)
		) {
			byFile.set(file, []);
		}
	}

	const files: FileNode[] = [...byFile].map(([file, findings]) => {
		const state = input.fileState(file);
		return {
			kind: 'file',
			file,
			label: input.relativePath(file),
			description: fileDescription(findings.length, state),
			findings: findings.sort(byPosition).map(findingNode),
			...(state?.kind === 'syntaxError' ? { syntaxErrorLine: state.line } : {}),
		};
	});
	files.sort((a, b) => a.label.localeCompare(b.label));

	const count = files.reduce((sum, file) => sum + file.findings.length, 0);
	const status = input.status;
	if (status.kind === 'analyzerMissing') {
		return { roots: files, count, message: status.message };
	}
	if (status.kind === 'analyzerFailed') {
		return { roots: [{ kind: 'showOutput', label: 'Show output' }, ...files], count, message: status.message };
	}
	return { roots: files, count, message: files.length === 0 ? emptyMessage(input) : undefined };
}

export function viewTitle(filter: FindingsFilter): string {
	switch (filter) {
		case 'all':
			return 'Code Smells';
		case 'needsJudgement':
			return 'Code Smells: Needs judgement';
		case 'currentFile':
			return 'Code Smells: Current file';
	}
}

export function badgeTooltip(count: number, filter: FindingsFilter): string {
	const smells = plural(count, 'code smell', 'code smells');
	switch (filter) {
		case 'all':
			return smells;
		case 'needsJudgement':
			return `${smells} that ${count === 1 ? 'needs' : 'need'} judgement`;
		case 'currentFile':
			return `${smells} in the current file`;
	}
}
