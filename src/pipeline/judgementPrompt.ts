// Smell-specific guidance belongs in the analyzer’s context recipe.
import type { Finding, SmellDocumentation, CompletedStep, JudgementPrompt } from '../domain';
import { formatShownSpan } from './shownEvidence';

export const JUDGEMENT_PROMPT_VERSION = 'judgement/v5';

// Define both verdicts to avoid blanket declines. Present incomplete steps before source
// so the model weighs all evidence, and use Markdown to avoid JSON escaping failures.
const SYSTEM = `You explain one code smell finding using only the evidence provided.
Answer in Markdown with "## " section headings and nothing else, in this order:
## Verdict
conclusion or decline
## <a heading of your choice>
Your explanation, or the reason for declining, in one or more sections with headings you choose, such as "## What it means here", "## Why it matters" and "## What to change". Code blocks are allowed.
## Evidence
- <path as shown>:<start line>-<end line>
(one line for each cited range)
## Uncertain
What remains uncertain. Leave this section out if nothing does.
Use "conclusion" to explain what the finding means in this code, why it may matter, and what change, if any, the evidence supports.
Use "decline" only when the evidence shows the code should stay as it is, or when the evidence cannot settle the question; say which in your sections.
A change carrying some risk is not by itself a reason to decline: explain the risk in a conclusion.
Apply the documentation to this code rather than restating it. Weigh all the evidence, including other files and project documentation, and cite each range your reasoning relies on.
Every claim must rest on a range listed under Evidence that appears in the evidence shown. Never cite code you were not shown.
Cite only whole lines. A line marked [partial line] may be cited if another span shows that line in full.
Evidence marked partial may have missed something: say so under Uncertain rather than assume.
A step that could not run says nothing about the code; the evidence may show what it looked for.
Before calling something unknown under Uncertain, check whether the evidence shows it.`;

export function buildJudgementV5Prompt(
	finding: Finding,
	documentation: SmellDocumentation,
	steps: readonly CompletedStep[],
	stepsAllowed: number,
): JudgementPrompt {
	const shown = steps.filter((step) => step.result.evidence.length > 0);
	const other = steps.filter((step) => step.result.evidence.length === 0);
	const sections = [
		`## Finding\n${finding.smellType.code} (${finding.smellType.name}) at ${finding.file}:${finding.range.start.line}\n${finding.message}`,
		`## Documentation (${documentation.analyzerName} ${documentation.analyzerVersion})\n${documentation.markdown}`,
		...(other.length > 0 ? [`## Steps that showed no source\n${other.map(describeOther).join('\n')}`] : []),
		`## Evidence\n${shown.map(describeEvidence).join('\n\n') || '(none)'}`,
	];
	if (stepsAllowed > 0) {
		sections.push(`You may request up to ${stepsAllowed} more investigation step(s) before answering.`);
	}
	return { version: JUDGEMENT_PROMPT_VERSION, system: SYSTEM, user: sections.join('\n\n'), answerFormat: 'markdown' };
}

function describeEvidence(step: CompletedStep): string {
	const { result } = step;
	const gaps = [
		...(result.completeness === 'complete' ? [] : [`completeness ${result.completeness}`]),
		...(result.truncated ? ['truncated'] : []),
		...(result.status === 'ok' ? [] : [result.status]),
	];
	const partial = gaps.length > 0 ? ` [partial: ${gaps.join(', ')}]` : '';
	const header = `### ${step.request.kind}: ${result.summary}${partial}`;
	const spans = result.evidence.map(formatShownSpan);
	return [header, ...spans].join('\n');
}

// Omit failed lookup details because models may treat them as missing even when another step found the source.
function describeOther(step: CompletedStep): string {
	const { kind } = step.request;
	const { result } = step;
	if (result.status !== 'ok' && result.status !== 'empty') {
		return `- ${kind}: could not run (${result.status})`;
	}
	const note =
		result.completeness === 'complete' && !result.truncated
			? ''
			: ` (may be incomplete: completeness ${result.completeness}${result.truncated ? ', truncated' : ''})`;
	return `- ${kind}: ${result.summary}${note}`;
}
