import type { Conclusion, Finding, EvidenceSpan, JudgementPrompt } from '../domain';
import { demoteHeadings } from './markdownAnswer';
import { formatShownSpan } from './shownEvidence';

export const SUGGESTION_PROMPT_VERSION = 'suggestion/v3';

const SYSTEM = `You propose one refactoring for a code smell finding, using only the evidence provided.
Answer with one JSON object and nothing else, either
{"kind": "edits",
 "reason": "what the change does and why it addresses the finding",
 "edits": [{"file": "<path as shown>", "startLine": <n>, "endLine": <n>, "replacement": "<new text>"}]}
or, when no change is warranted,
{"kind": "none", "reason": "why the code should stay as it is"}.
Each edit replaces the whole lines startLine to endLine, inclusive, with "replacement" (lines joined by "\\n"; "" deletes them).
Edit only lines that appear in the evidence. Edits must not overlap. Keep indentation and behaviour.
Edit only whole lines. A line marked [partial line] may be edited if another span shows that line in full.
Prefer the smallest change that addresses the finding.`;

export function buildSuggestionPrompt(
	finding: Finding,
	explanation: Conclusion,
	evidence: readonly EvidenceSpan[],
): JudgementPrompt {
	const citations = explanation.evidence.map((ref) => `${ref.file}:${ref.startLine}-${ref.endLine}`).join(', ');
	const sections = [
		`## Finding\n${finding.smellType.code} (${finding.smellType.name}) at ${finding.file}:${finding.range.start.line}\n${finding.message}`,
		`## Explanation\n${demoteHeadings(explanation.text)}\nCited: ${citations}\nUncertain: ${explanation.uncertainty || '(nothing stated)'}`,
		`## Evidence\n${evidence.map(formatShownSpan).join('\n\n')}`,
	];
	return { version: SUGGESTION_PROMPT_VERSION, system: SYSTEM, user: sections.join('\n\n'), answerFormat: 'json' };
}
