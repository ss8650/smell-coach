// Read editor buffers and saved bytes because applyEdit cannot identify accepted edits.
import * as vscode from 'vscode';
import type { ObservedReviewFile, ReviewOutcome, SuggestedChange } from '../domain';
import { contentHash, readSavedSource, type ReadSource } from '../snapshots';
import { withLineEnding } from './edits';

const openDocument = (file: string) =>
	vscode.workspace.textDocuments.find((document) => document.uri.scheme === 'file' && document.uri.fsPath === file);

const absent = (error: unknown) => {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
};

export const OBSERVE_ATTEMPTS = 4;

// A missing disk file may still have an open buffer. Retry other read failures
// because a save can overlap the read.
export async function observeFile(file: string, read: ReadSource = readSavedSource): Promise<ObservedReviewFile> {
	let saved: Awaited<ReturnType<ReadSource>> | undefined;
	for (let attempt = 1; saved === undefined; attempt++) {
		try {
			saved = await read(file);
		} catch (error) {
			if (absent(error)) return { file, kind: 'deleted' };
			if (attempt >= OBSERVE_ATTEMPTS) throw error;
			await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
		}
	}
	const document = openDocument(file);
	return {
		file,
		kind: 'present',
		contentHash: contentHash(document?.getText() ?? saved.content),
		savedHash: contentHash(saved.saved),
		dirty: document?.isDirty ?? false,
	};
}

export type ObservedEdit = 'proposed' | 'original' | 'other' | 'deleted';

const proposedHashes = (replacement: string) =>
	new Set([replacement, withLineEnding(replacement, '\n'), withLineEnding(replacement, '\r\n')].map(contentHash));

export function observedEdits(
	change: SuggestedChange,
	files: readonly ObservedReviewFile[],
): Map<string, ObservedEdit> {
	const result = new Map<string, ObservedEdit>();
	for (const edit of change.edits) {
		const replacements = proposedHashes(edit.replacement);
		// Skip no-op edits after accounting for line ending normalization.
		if (replacements.has(edit.originalHash)) continue;
		const observed = files.find((entry) => entry.file === edit.file);
		if (observed === undefined || observed.kind === 'deleted') result.set(edit.file, 'deleted');
		else if (replacements.has(observed.contentHash)) result.set(edit.file, 'proposed');
		else if (observed.contentHash === edit.originalHash) result.set(edit.file, 'original');
		else result.set(edit.file, 'other');
	}
	return result;
}

export type ObservedAcceptance = 'all' | 'some' | 'none';

export function observedAcceptance(change: SuggestedChange, outcome: ReviewOutcome): ObservedAcceptance | undefined {
	if (outcome.kind !== 'observed') return undefined;
	const states = [...observedEdits(change, outcome.files).values()];
	const proposed = states.filter((state) => state === 'proposed').length;
	if (proposed === 0) return 'none';
	return proposed === states.length ? 'all' : 'some';
}
