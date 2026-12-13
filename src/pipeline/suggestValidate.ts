import * as z from 'zod';
import type { EvidenceSpan, ProposedEdit } from '../domain';
import { evidenceFileKey, findShownRange } from './shownEvidence';

export type ProposalCheck =
	| { readonly ok: true; readonly kind: 'edits'; readonly edits: readonly ProposedEdit[]; readonly reason: string }
	| { readonly ok: true; readonly kind: 'none'; readonly reason: string }
	| { readonly ok: false; readonly problem: string };

// Messages go back to the model in the format repair; the first one is used.
const BAD_REASON = '"reason" must be a non-empty string.';
const NO_EDITS = '"edits" must list at least one edit.';
const BAD_EDIT = 'Each edit needs "file", "startLine", "endLine" and "replacement".';
const reasonSchema = z.string(BAD_REASON).regex(/\S/, BAD_REASON);
const proposalSchema = z.discriminatedUnion(
	'kind',
	[
		z.object({ kind: z.literal('none'), reason: reasonSchema }),
		z.object({
			kind: z.literal('edits'),
			reason: reasonSchema,
			edits: z
				.array(
					z.object(
						{
							file: z.string(BAD_EDIT),
							startLine: z.int(BAD_EDIT),
							endLine: z.int(BAD_EDIT),
							replacement: z.string(BAD_EDIT),
						},
						'Each edit must be a JSON object.',
					),
					NO_EDITS,
				)
				.min(1, NO_EDITS),
		}),
	],
	{
		error: ({ input }) =>
			typeof input === 'object' && input !== null && !Array.isArray(input)
				? '"kind" must be "edits" or "none".'
				: 'The answer is not a JSON object.',
	},
);

export function checkProposal(
	answer: unknown,
	evidence: readonly EvidenceSpan[],
	workspaceFolder?: string,
): ProposalCheck {
	const parsed = proposalSchema.safeParse(answer);
	if (!parsed.success) {
		return invalid(parsed.error.issues[0].message);
	}
	const { data } = parsed;
	if (data.kind === 'none') {
		return { ok: true, ...data };
	}
	const { kind, reason, edits } = data;
	const proposed: ProposedEdit[] = [];
	for (const { file: rawFile, startLine: start, endLine: end, replacement } of edits) {
		const where = `${rawFile}:${start}-${end}`;
		if (start < 1 || end < start) {
			return invalid(`Edit ${where} is not a valid line range.`);
		}
		const shown = findShownRange(evidence, { file: rawFile, startLine: start, endLine: end }, workspaceFolder);
		if (shown.kind !== 'whole') {
			return invalid(
				shown.kind === 'partial'
					? `Edit ${where} includes a line that was shown only in part; edit only lines shown whole.`
					: `Edit ${where} is not in the evidence shown.`,
			);
		}
		const { span } = shown;
		const { file } = span;
		const original = span.text
			.split('\n')
			.slice(start - span.startLine, end - span.startLine + 1)
			.join('\n');
		const indent = lostIndentation(replacement, original);
		if (indent !== undefined) {
			return invalid(
				`Edit ${where} starts at column 0, but the lines it replaces are indented by ${JSON.stringify(indent)}. Keep the original indentation in "replacement".`,
			);
		}
		if (replacement === original) {
			return invalid(`Edit ${where} changes nothing.`);
		}
		const fileKey = evidenceFileKey(file, workspaceFolder);
		const clash = proposed.find(
			(e) => evidenceFileKey(e.file, workspaceFolder) === fileKey && e.startLine <= end && start <= e.endLine,
		);
		if (clash !== undefined) {
			return invalid(`Edit ${where} overlaps edit ${clash.file}:${clash.startLine}-${clash.endLine}.`);
		}
		proposed.push({ file, startLine: start, endLine: end, original, replacement });
	}
	return { ok: true, kind, edits: proposed, reason };
}

function invalid(problem: string): ProposalCheck {
	return { ok: false, problem };
}

// Ask the model to restore missing indentation. Adding it ourselves could change a deliberate dedent or a multiline string.
function lostIndentation(replacement: string, original: string): string | undefined {
	const originalFirst = original.split(/\r?\n/).find((line) => line.trim() !== '');
	const originalIndent = /^[ \t]*/.exec(originalFirst ?? '')?.[0] ?? '';
	const first = replacement.split(/\r?\n/).find((line) => line.trim() !== '');
	return originalIndent === '' || first === undefined || /^[ \t]/.test(first) ? undefined : originalIndent;
}
