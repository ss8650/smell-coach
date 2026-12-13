import type { Finding, ReviewOutcome, SavedOutcomeFile, SavedReviewOutcome, SuggestedChange } from '../domain';
import { relativePath } from '../domain';

export interface NoticeView {
	readonly tone: 'info' | 'success' | 'warning' | 'error' | 'progress';
	readonly text: string;
	readonly detail?: string;
}

// What native review reported. A true result is not proof that every edit
// was accepted, and false is not always a decline: only what the editor
// shows now counts.
export function reviewNotice(change: SuggestedChange, review: ReviewOutcome | undefined): NoticeView | undefined {
	if (review === undefined) {
		return undefined;
	}
	switch (review.kind) {
		case 'stale':
			return {
				tone: 'warning',
				text: 'The code changed before the review finished, so nothing was applied. Suggest change again.',
				detail: review.detail,
			};
		case 'failed':
			return {
				tone: 'error',
				text: 'The change couldn’t be previewed. Try Preview change again.',
				detail: review.detail,
			};
		case 'observed': {
			const original = new Map(change.edits.map((edit) => [edit.file, edit.originalHash]));
			const changed = review.files.filter(
				(file) => original.has(file.file) && (file.kind === 'deleted' || file.contentHash !== original.get(file.file)),
			);
			if (changed.length === 0) {
				return { tone: 'info', text: 'No edits were applied.' };
			}
			const some = changed.length < change.edits.length ? ` to ${changed.length} of ${change.edits.length} files` : '';
			const unsaved = changed.some((file) => file.kind === 'present' && file.dirty);
			return unsaved
				? { tone: 'success', text: `Applied${some}. Save to re-analyse.` }
				: { tone: 'success', text: `Applied${some} and saved.` };
		}
	}
}

const FILE_STATUS: Readonly<Record<SavedOutcomeFile['status'], string>> = {
	unsaved: 'Not saved yet',
	awaitingAnalysis: 'Waiting for analysis',
	analysed: 'Analysed',
	failed: 'Analysis failed',
};

export function savedNotice(
	finding: Finding,
	outcome: SavedReviewOutcome | undefined,
): (NoticeView & { files: { label: string; status: string }[] }) | undefined {
	if (outcome === undefined) {
		return undefined;
	}
	const analyzer = finding.smellType.analyzerName;
	const files =
		outcome.files.length > 1
			? outcome.files.map((file) => ({
					label: relativePath(finding.workspaceFolder, file.file),
					status: FILE_STATUS[file.status],
				}))
			: [];
	const details = outcome.files.flatMap((file) => (file.detail === undefined ? [] : [file.detail])).join(' ');
	const withDetail = details === '' ? {} : { detail: details };
	switch (outcome.kind) {
		case 'pending':
			return outcome.files.some((file) => file.status === 'unsaved')
				? { tone: 'info', text: 'Save the changed files to re-analyse them.', files }
				: { tone: 'progress', text: `Re-analysing with ${analyzer}…`, files };
		case 'failed':
			return { tone: 'error', text: 'Re-analysis failed. Fix the problem and save again.', ...withDetail, files };
		case 'outdated':
			return {
				tone: 'warning',
				text: 'The files changed again, so this result is out of date. Save to re-analyse.',
				files,
			};
		case 'complete': {
			const { selected, introduced } = outcome.comparison;
			const added =
				introduced.length === 0
					? 'No new findings.'
					: `${introduced.length} new ${introduced.length === 1 ? 'finding' : 'findings'} in the changed files.`;
			const caveat = 'This doesn’t prove the code behaves the same.';
			switch (selected) {
				case 'gone':
					return {
						tone: 'success',
						text: `${analyzer} no longer reports this finding.`,
						detail: `${added} ${caveat}`,
						files,
					};
				case 'nearby':
					return {
						tone: 'warning',
						text: `${analyzer} reports a similar finding nearby.`,
						detail: `${added} ${caveat}`,
						files,
					};
				case 'still':
					return { tone: 'warning', text: `${analyzer} still reports this finding.`, detail: added, files };
			}
		}
	}
}
