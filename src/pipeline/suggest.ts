import type {
	FileEdit,
	SuggestedChange,
	JudgeReply,
	ProposedEdit,
	SuggestedOutcome,
	SuggestionFailureReason,
	SuggestionInput,
	SuggestionCallOutcome,
} from '../domain';
import { ABORTED, abortable } from './cancellation';
import { evidenceForSuggestion } from './shownEvidence';
import { buildSuggestionPrompt, SUGGESTION_PROMPT_VERSION } from './suggestPrompt';
import { checkProposal } from './suggestValidate';

const MAX_FORMAT_REPAIRS = 1;

// The caller checks snapshot freshness before requesting a suggestion and before mapping the edits.
export async function runSuggestion(input: SuggestionInput): Promise<SuggestionCallOutcome> {
	const { explained, judge } = input;
	const { finding, explanation, evidence } = explained;
	const provenance = {
		...explained.provenance,
		model: judge.model.id,
		promptVersion: SUGGESTION_PROMPT_VERSION,
		basedOn: explained.provenance,
	};
	let formatRepairs = 0;
	const base = () => ({ finding, provenance, formatRepairs });

	if (explanation.kind !== 'conclusion') {
		return { ...base(), kind: 'notOffered', detail: 'A decline is never given a suggested change.' };
	}
	const withheld = input.recipes?.suggestionWithheld?.(finding.smellType.code);
	if (withheld !== undefined) {
		return { ...base(), kind: 'notOffered', detail: withheld };
	}
	if (evidence.length === 0) {
		return { ...base(), kind: 'notOffered', detail: 'The explanation rests on no evidence that was shown.' };
	}

	const deadline = AbortSignal.timeout(input.deadlineMs);
	const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
	const failed = (reason: SuggestionFailureReason, detail: string): SuggestionCallOutcome => ({
		...base(),
		kind: 'failed',
		reason,
		detail,
	});
	const stopped = (): SuggestionCallOutcome | undefined => {
		if (input.signal?.aborted) {
			return { ...base(), kind: 'cancelled' };
		}
		return deadline.aborted ? failed('deadline', `No suggestion within ${input.deadlineMs} ms.`) : undefined;
	};

	const shown = evidenceForSuggestion(evidence, finding.workspaceFolder);
	const prompt = buildSuggestionPrompt(finding, explanation, shown);
	let repair: string | undefined;
	for (;;) {
		const stop = stopped();
		if (stop) {
			return stop;
		}
		let reply: JudgeReply | typeof ABORTED;
		try {
			reply = await abortable(
				judge.judge({ prompt, stepsAllowed: 0, ...(repair === undefined ? {} : { repair }) }, signal),
				signal,
			);
		} catch (error) {
			return stopped() ?? failed('judgeError', error instanceof Error ? error.message : String(error));
		}
		if (reply === ABORTED) {
			return stopped() ?? failed('deadline', 'The suggestion was interrupted.');
		}

		let problem: string;
		if (reply.kind === 'step') {
			problem = 'No investigation steps are allowed. Answer now with the evidence shown.';
		} else {
			const check = checkProposal(reply.answer, shown, finding.workspaceFolder);
			if (check.ok) {
				const basis = { evidence: explanation.evidence, uncertainty: explanation.uncertainty };
				return check.kind === 'edits'
					? { ...base(), ...basis, kind: 'suggested', edits: check.edits, reason: check.reason }
					: { ...base(), ...basis, kind: 'noChange', reason: check.reason };
			}
			problem = check.problem;
		}
		if (formatRepairs >= MAX_FORMAT_REPAIRS) {
			return failed('invalidAnswer', problem);
		}
		formatRepairs += 1;
		repair = problem;
	}
}

// The hash must use the caller’s freshness check.
export interface CurrentFile {
	readonly text: string;
	readonly hash: string;
}

export type SuggestedChangeMapping =
	{ readonly ok: true; readonly change: SuggestedChange } | { readonly ok: false; readonly problem: string };

export function toSuggestedChange(
	outcome: SuggestedOutcome,
	read: (file: string) => CurrentFile | undefined,
): SuggestedChangeMapping {
	const byFile = new Map<string, ProposedEdit[]>();
	for (const edit of outcome.edits) {
		byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), edit]);
	}
	const edits: FileEdit[] = [];
	for (const [file, fileEdits] of byFile) {
		const current = read(file);
		if (current === undefined) {
			return { ok: false, problem: `${file} can no longer be read.` };
		}
		// Normalize line endings for comparison and preserve the file’s endings when applying edits.
		const parts = current.text.split(/(\r?\n)/);
		const lines = parts.filter((_, index) => index % 2 === 0);
		const endings = parts.filter((_, index) => index % 2 === 1);
		const style = endings[0] ?? '\n';
		// Bottom-up, so earlier line numbers stay valid.
		for (const edit of [...fileEdits].sort((a, b) => b.startLine - a.startLine)) {
			const count = edit.endLine - edit.startLine + 1;
			if (lines.slice(edit.startLine - 1, edit.endLine).join('\n') !== edit.original) {
				return { ok: false, problem: `${file}:${edit.startLine}-${edit.endLine} changed since it was shown.` };
			}
			const added = edit.replacement === '' ? [] : edit.replacement.split(/\r?\n/);
			// Preserve the replaced range’s final line ending, including no newline at EOF.
			const lastEnding = endings[edit.endLine - 1] ?? '';
			if (added.length === 0 && lastEnding === '' && edit.startLine >= 2) {
				endings[edit.startLine - 2] = '';
			}
			lines.splice(edit.startLine - 1, count, ...added);
			endings.splice(edit.startLine - 1, count, ...added.map((_, i) => (i === added.length - 1 ? lastEnding : style)));
		}
		const replacement = lines.map((line, index) => line + (endings[index] ?? '')).join('');
		edits.push({ file, originalHash: current.hash, replacement, checks: [] });
	}
	const { finding, reason, evidence, uncertainty, provenance } = outcome;
	return { ok: true, change: { finding, edits, reason, evidence, uncertainty, provenance } };
}
