import * as z from 'zod';
import type { EvidenceReference, Explanation, Finding, EvidenceSpan, Provenance } from '../domain';
import { findShownRange } from './shownEvidence';

export type AnswerCheck =
	{ readonly ok: true; readonly explanation: Explanation } | { readonly ok: false; readonly problem: string };

// Messages go back to the model in the format repair; the first one is used.
const BAD_CITATION = 'Each citation needs "file", "startLine" and "endLine".';
const NO_CITATIONS = '"citations" must list at least one cited range from the evidence.';
const line = z.int(BAD_CITATION).min(1, BAD_CITATION);
const answerSchema = z.object(
	{
		kind: z.enum(['conclusion', 'decline'], '"kind" must be "conclusion" or "decline".'),
		text: z.string('"text" must be a non-empty string.').regex(/\S/, '"text" must be a non-empty string.'),
		uncertainty: z.string('"uncertainty" must be a string.'),
		citations: z
			.array(
				z
					.object({ file: z.string(BAD_CITATION), startLine: line, endLine: line }, BAD_CITATION)
					.refine(({ startLine, endLine }) => endLine >= startLine, BAD_CITATION),
				NO_CITATIONS,
			)
			.min(1, NO_CITATIONS),
	},
	'The answer is not a JSON object.',
);

export function checkAnswer(
	answer: unknown,
	finding: Finding,
	evidence: readonly EvidenceSpan[],
	provenance: Provenance,
): AnswerCheck {
	const parsed = answerSchema.safeParse(answer);
	if (!parsed.success) {
		return invalid(parsed.error.issues[0].message);
	}
	const { kind, text, citations, uncertainty } = parsed.data;
	const references: EvidenceReference[] = [];
	for (const reference of citations) {
		const shown = findShownRange(evidence, reference, finding.workspaceFolder);
		if (shown.kind !== 'whole') {
			const where = `${reference.file}:${reference.startLine}-${reference.endLine}`;
			return invalid(
				shown.kind === 'partial'
					? `Citation ${where} includes a line that was shown only in part; cite only lines shown whole.`
					: `Citation ${where} is not in the evidence shown.`,
			);
		}
		references.push({ ...reference, file: shown.span.file });
	}
	const base = { provenance, finding, evidence: references, uncertainty };
	return {
		ok: true,
		explanation: kind === 'conclusion' ? { ...base, kind, text } : { ...base, kind, reason: text },
	};
}

function invalid(problem: string): AnswerCheck {
	return { ok: false, problem };
}
