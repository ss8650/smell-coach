import * as path from 'node:path';
import type { EvidenceReference, EvidenceSpan } from '../domain';

export function formatShownSpan(span: EvidenceSpan): string {
	const lines = span.text.split('\n').map((line, index) => `${span.startLine + index}: ${line}`);
	if (span.cutLastLine) lines[lines.length - 1] += ' [partial line]';
	return [`${span.file}:${span.startLine}-${span.endLine}`, ...lines].join('\n');
}

// The suggestion prompt contracts duplicate ranges. Prefer a complete copy
// when both copies were shown during judgement, and keep one label per file.
export function evidenceForSuggestion(evidence: readonly EvidenceSpan[], workspaceFolder: string): EvidenceSpan[] {
	const labels = new Map<string, string>();
	const ranges = new Map<string, EvidenceSpan>();
	for (const span of evidence) {
		const file = evidenceFileKey(span.file, workspaceFolder);
		const label = labels.get(file) ?? span.file;
		labels.set(file, label);
		const key = JSON.stringify([file, span.startLine, span.endLine]);
		const previous = ranges.get(key);
		if (previous === undefined || (previous.cutLastLine && !span.cutLastLine)) {
			ranges.set(key, { ...span, file: label });
		}
	}
	return [...ranges.values()];
}

type ShownRange =
	{ readonly kind: 'whole'; readonly span: EvidenceSpan } | { readonly kind: 'partial' } | { readonly kind: 'missing' };

// A single shown span must cover the whole range. Compare paths by file
// identity so a relative and absolute spelling can refer to the same span.
export function findShownRange(
	evidence: readonly EvidenceSpan[],
	reference: EvidenceReference,
	workspaceFolder?: string,
): ShownRange {
	const file = evidenceFileKey(reference.file, workspaceFolder);
	let partial = false;
	for (const span of evidence) {
		if (
			evidenceFileKey(span.file, workspaceFolder) !== file ||
			span.startLine > reference.startLine ||
			span.endLine < reference.endLine
		) {
			continue;
		}
		if (!span.cutLastLine || reference.endLine < span.endLine) return { kind: 'whole', span };
		partial = true;
	}
	return { kind: partial ? 'partial' : 'missing' };
}

export function evidenceFileKey(file: string, workspaceFolder?: string): string {
	return workspaceFolder === undefined ? file : path.resolve(workspaceFolder, file);
}
