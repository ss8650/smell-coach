import type { EvidenceSpan, ToolResult, ToolStatus } from '../pipeline';

export const LIMITS = {
	readLines: 120,
	readChars: 6000,
	searchMatches: 30,
	references: 30,
	definitions: 10,
	symbols: 80,
	listFiles: 30,
	searchFiles: 2000,
	fileBytes: 1_048_576,
	previewChars: 200,
} as const;

export const EXCLUDE_GLOB = '**/{.git,.venv,venv,node_modules,__pycache__,.ruff_cache,.mypy_cache,.tox}/**';

export const result = (
	status: ToolStatus,
	summary: string,
	evidence: readonly EvidenceSpan[] = [],
	options: { completeness?: ToolResult['completeness']; truncated?: boolean } = {},
): ToolResult => ({
	status,
	completeness: options.completeness ?? (status === 'ok' || status === 'empty' ? 'complete' : 'unknown'),
	truncated: options.truncated ?? false,
	summary,
	evidence,
});

// Lines of a document, without the empty line after a final newline.
export function splitLines(text: string): string[] {
	const lines = text.split(/\r?\n/);
	if (lines.length > 1 && lines.at(-1) === '') {
		lines.pop();
	}
	return lines;
}

export interface LineWindow {
	readonly startLine: number;
	readonly endLine: number;
	readonly text: string;
	// True when the window shows less than the lines asked for.
	readonly truncated: boolean;
	// True when its last line is cut to the character limit.
	readonly cutLastLine: boolean;
}

// Keep the focus in view when trimming a line window to fit the read limits.
export function boundWindow(
	lines: readonly string[],
	startLine: number,
	endLine: number,
	focus = startLine,
	maxLines: number = LIMITS.readLines,
	maxChars: number = LIMITS.readChars,
): LineWindow | undefined {
	const first = Math.max(1, Math.floor(startLine));
	const last = Math.min(lines.length, Math.floor(endLine));
	if (first > lines.length || last < first) {
		return undefined;
	}
	const target = Math.min(last, Math.max(first, Math.floor(focus)));
	let start = first;
	let end = last;
	// Each line costs its length plus a newline.
	let chars = lines.slice(start - 1, end).reduce((sum, line) => sum + line.length + 1, 0) - 1;
	while (end > start && (end - start + 1 > maxLines || chars > maxChars)) {
		if (end - target >= target - start) {
			chars -= (lines[end - 1] ?? '').length + 1;
			end -= 1;
		} else {
			chars -= (lines[start - 1] ?? '').length + 1;
			start += 1;
		}
	}
	let text = lines.slice(start - 1, end).join('\n');
	const cutLastLine = text.length > maxChars;
	if (cutLastLine) {
		text = text.slice(0, maxChars);
	}
	return {
		startLine: start,
		endLine: end,
		text,
		truncated: start > first || end < last || text.length < chars,
		cutLastLine,
	};
}

export const windowSpan = (file: string, shown: LineWindow): EvidenceSpan => ({
	file,
	startLine: shown.startLine,
	endLine: shown.endLine,
	text: shown.text,
	...(shown.cutLastLine ? { cutLastLine: true } : {}),
});

export const previewSpan = (file: string, line: number, text: string): EvidenceSpan =>
	text.length > LIMITS.previewChars
		? { file, startLine: line, endLine: line, text: text.slice(0, LIMITS.previewChars), cutLastLine: true }
		: { file, startLine: line, endLine: line, text };

const IDENTIFIER = /[_\p{ID_Start}][_\p{ID_Continue}]*/gu;

// Find a whole identifier and return its UTF-16 offset for VS Code. For dotted names, use the last segment.
export function symbolColumn(lineText: string, symbol: string): number | undefined {
	const name = symbol.trim().split('.').at(-1) ?? '';
	if (name === '') {
		return undefined;
	}
	for (const match of lineText.matchAll(IDENTIFIER)) {
		if (match[0] === name) {
			return match.index;
		}
	}
	return undefined;
}

// One-based inclusive lines of a zero-based VS Code range. A range ending at
// column 0 of a line stops before that line.
export function rangeLines(
	start: { readonly line: number },
	end: { readonly line: number; readonly character: number },
): { startLine: number; endLine: number } {
	const startLine = start.line + 1;
	return { startLine, endLine: Math.max(startLine, end.line + (end.character > 0 ? 1 : 0)) };
}

export const preview = (line: string): string =>
	line.length > LIMITS.previewChars ? line.slice(0, LIMITS.previewChars) : line;

export function abortStatus(signal: AbortSignal): 'timeout' | 'cancelled' {
	const reason: unknown = signal.reason;
	return reason instanceof Error && reason.name === 'TimeoutError' ? 'timeout' : 'cancelled';
}

export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
