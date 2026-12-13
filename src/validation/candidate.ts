// Keep saved and candidate bytes in memory for checkers that read standard input.
import * as path from 'node:path';
import { snapshotsCoverChange } from '../application/validation';
import { isStrictlyWithin, type CandidateValidationRequest } from '../domain';
import { contentHash, readSavedSource, type ReadSource } from '../snapshots';

export interface CandidateFile {
	// Absolute workspace path; checkers report findings under it.
	readonly file: string;
	readonly original: Uint8Array;
	readonly candidate: Uint8Array;
	readonly edited: boolean;
}

export type PreparedCandidate =
	| {
			readonly kind: 'prepared';
			readonly workspaceFolder: string;
			// The selected finding's file first, then each edit target once.
			readonly files: readonly CandidateFile[];
	  }
	| { readonly kind: 'invalid'; readonly detail: string }
	| { readonly kind: 'stale'; readonly detail: string };

const STALE =
	'The source changed since this change was suggested, or has unsaved edits. Save, then request a fresh suggestion.';

export async function prepareCandidate(
	request: CandidateValidationRequest,
	read: ReadSource = readSavedSource,
): Promise<PreparedCandidate> {
	const { change, dependencies } = request;
	const folder = change.finding.workspaceFolder;
	const edits = new Map<string, string>();
	for (const edit of change.edits) {
		if (edits.has(edit.file)) {
			return { kind: 'invalid', detail: `The change edits ${path.relative(folder, edit.file)} more than once.` };
		}
		if (!path.isAbsolute(edit.file) || !isStrictlyWithin(folder, edit.file)) {
			return { kind: 'invalid', detail: `The change edits ${edit.file}, outside the workspace folder.` };
		}
		edits.set(edit.file, edit.replacement);
	}
	// Every edit target and the selected source must be captured, clean and
	// unchanged from the text the edits were made against.
	if (!snapshotsCoverChange(change, dependencies)) return { kind: 'stale', detail: STALE };

	const snapshots = new Map(dependencies.files.map((snapshot) => [snapshot.file, snapshot]));
	const files: CandidateFile[] = [];
	for (const file of [...new Set([change.finding.file, ...edits.keys()])]) {
		let saved: Uint8Array;
		try {
			saved = (await read(file)).saved;
		} catch {
			return { kind: 'stale', detail: STALE };
		}
		if (contentHash(saved) !== snapshots.get(file)?.savedHash) return { kind: 'stale', detail: STALE };
		const replacement = edits.get(file);
		files.push({
			file,
			original: saved,
			candidate: replacement === undefined ? saved : Buffer.from(replacement, 'utf8'),
			edited: replacement !== undefined,
		});
	}
	return { kind: 'prepared', workspaceFolder: folder, files };
}
