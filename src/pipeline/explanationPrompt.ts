// Smell-specific guidance belongs in the analyzer’s context recipe.
import * as path from 'node:path';
import type { CompletedStep, EvidenceSpan, Finding, JudgementPrompt, ToolResult } from '../domain';
import { parseMarkdownAnswer } from './markdownAnswer';
import { formatShownSpan } from './shownEvidence';

export const EXPLANATION_PROMPT_VERSION = 'explanation/v3f';

// Preserve the evaluated v3f prompt verbatim, including its reference to documentation. A test checks its hash.
export const EXPLANATION_SYSTEM_PROMPT = `Explain one Ruff finding to a Python developer who has never encountered the rule. Help the reader understand why the flagged code may be a problem, rather than simply explaining why Ruff flagged it.

Use simple, direct language. Assume the reader understands Python but does not know linting terminology or software quality metrics.

Use the documentation as background, not as a script. Base your explanation on the supplied code, including helpers and comments.

Explain the practical concern before introducing rule names, scores, or technical terminology. Do not assume that a Ruff finding automatically means something is wrong.

Do not write a patch or rewritten code. Describe any change in words.

Answer in Markdown using the following level-two headings.

## Verdict
Write exactly \`conclusion\` if the evidence supports a concrete concern or \`decline\` if it does not.

## What this code does
Briefly explain what the code accomplishes. Give the reader enough context to understand the problem without walking through every line.

## Why this matters
Explain what makes this particular code problematic, if anything.

Describe the problem as you would to a colleague reviewing the code. Start with what happens in practice, then explain why Ruff noticed it.
If the additional context shows behaviour that a change must preserve, such as side effects or call order, say so, even if you recommend keeping the code.

For a readability or maintainability concern, describe a specific difficulty someone would face when understanding or changing the code.

Do not mistake additional observations for the reason Ruff flagged the code. Do not invent bugs, requirements, or consequences.

## Demonstration
Use a small, concrete example to make the concern easier to understand.

Show what happens and why it matters. Include relevant side effects. Prefer examples that reveal the problem over examples that merely demonstrate normal execution.

Omit this section if the source does not support a meaningful example.

## What to change
Say in a few sentences what change the evidence supports, such as what to replace and which existing code or project convention to follow. If the code should stay as it is, say so and why. If the evidence cannot settle what to change, say what would need checking first.
If a change would affect code shown in the additional context, such as callers, say what would need to change there.

## Evidence
Give at least one citation supporting the verdict. Write one bullet per citation containing only the path and line numbers, exactly like this: \`- example.py:12-15\`. Add no other text to the bullet. Copy paths and line numbers from the supplied spans and cite only whole lines you were shown.

## Uncertain
Include this section only when missing information prevents you from establishing something important.

Avoid repeating the same explanation across sections. Every sentence should contribute something useful to the reader's understanding.`;

export function buildExplanationV3fPrompt(
	finding: Finding,
	steps: readonly CompletedStep[],
	stepsAllowed: number,
): JudgementPrompt {
	const show = (span: EvidenceSpan) =>
		formatShownSpan({ ...span, file: promptPath(span.file, finding.workspaceFolder) });
	const sections = [
		`### Finding\n${finding.smellType.code} (${finding.smellType.name}) at ${promptPath(finding.file, finding.workspaceFolder)}:${finding.range.start.line}\n${finding.message}`,
	];
	const first = steps.at(0);
	const flagged = first?.request.kind === 'enclosingScope' && first.result.evidence.length > 0 ? first : undefined;
	if (flagged !== undefined) {
		const gaps = partialNote(flagged.result);
		sections.push(
			`### Flagged code\n${flagged.result.evidence.map((span) => withNote(show(span), gaps)).join('\n\n')}`,
		);
	}
	const rest = steps.filter((step) => step !== flagged);
	const other = rest.filter((step) => step.result.evidence.length === 0);
	const shown = rest.filter((step) => step.result.evidence.length > 0);
	if (other.length > 0) {
		sections.push(`### Steps that showed no source\n${other.map(describeOther).join('\n')}`);
	}
	const blocks = shown.flatMap((step) => {
		const note = [provenanceOf(step, steps, finding), partialNote(step.result)].filter(Boolean).join('; ');
		return step.result.evidence.map((span) => withNote(show(span), note));
	});
	if (blocks.length > 0) {
		sections.push(`### Additional context\n${blocks.join('\n\n')}`);
	}
	// The evaluation used N = 0. Only models allowed to choose steps receive tool guidance.
	if (stepsAllowed > 0) {
		sections.push(`You may request up to ${stepsAllowed} more investigation step(s) before answering.`);
	}
	return {
		version: EXPLANATION_PROMPT_VERSION,
		system:
			finding.smellType.analyzer === 'reek'
				? EXPLANATION_SYSTEM_PROMPT.replaceAll('Ruff', 'Reek')
						.replaceAll('Python', 'Ruby')
						.replaceAll('example.py', 'example.rb')
				: EXPLANATION_SYSTEM_PROMPT,
		user: sections.join('\n\n'),
		answerFormat: 'markdown',
	};
}

// Use a workspace-relative label only if the citation parser resolves it to the exact file.
export function promptPath(file: string, workspaceFolder: string, paths: path.PlatformPath = path): string {
	if (!paths.isAbsolute(file)) {
		return file;
	}
	const relative = paths.relative(workspaceFolder, file);
	if (relative === '' || relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) {
		return file;
	}
	const label = relative.split(paths.sep).join('/');
	return paths.resolve(workspaceFolder, label) === file && citedAs(label) === label ? label : file;
}

function citedAs(label: string): string | undefined {
	const read = parseMarkdownAnswer(`## Verdict\nconclusion\n## Why\n.\n## Evidence\n- ${label}:1-1`);
	return read.ok && read.answer.citations.length === 1 ? read.answer.citations[0]?.file : undefined;
}

function withNote(formatted: string, note: string): string {
	if (!note) {
		return formatted;
	}
	const [head, ...lines] = formatted.split('\n');
	return [`${head} (${note})`, ...lines].join('\n');
}

function partialNote(result: ToolResult): string {
	const gaps = [
		...(result.completeness === 'complete' ? [] : [`completeness ${result.completeness}`]),
		...(result.truncated ? ['truncated'] : []),
		...(result.status === 'ok' ? [] : [result.status]),
	];
	return gaps.length > 0 ? `partial: ${gaps.join(', ')}` : '';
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

interface LineRange {
	readonly file: string;
	readonly startLine: number;
	readonly endLine: number;
}

const covers = (span: LineRange, file: string, line: number): boolean =>
	span.file === file && span.startLine <= line && line <= span.endLine;
const overlaps = (a: LineRange, b: LineRange): boolean =>
	a.file === b.file && a.startLine <= b.endLine && b.startLine <= a.endLine;

function provenanceOf(step: CompletedStep, steps: readonly CompletedStep[], finding: Finding): string {
	const { request } = step;
	const earlier = steps.slice(0, steps.indexOf(step));
	switch (request.kind) {
		case 'search':
			return `search for "${request.query}"`;
		case 'definition':
			return `definition of ${request.symbol}`;
		case 'references':
			return `reference to ${request.symbol}`;
		case 'enclosingScope': {
			if (request.scope === 'class') {
				return 'enclosing class';
			}
			for (const prior of earlier) {
				const hit = prior.result.evidence.some((span) => covers(span, request.file, request.line));
				if (hit && prior.request.kind === 'definition') {
					return `definition of ${prior.request.symbol}`;
				}
				const defSearch = prior.request.kind === 'search' ? /^def (\w+)\($/.exec(prior.request.query) : null;
				if (hit && defSearch) {
					return `definition of ${defSearch[1]}`;
				}
			}
			return request.file === finding.file ? 'enclosing scope' : 'scope';
		}
		case 'readRange': {
			if (/^readme/i.test(request.file.split(/[\\/]/).at(-1) ?? '')) {
				return 'nearest README';
			}
			for (const prior of earlier) {
				if (!prior.result.evidence.some((span) => overlaps(span, request))) {
					continue;
				}
				if (prior.request.kind === 'search') {
					return `around a match for "${prior.request.query}"`;
				}
				if (prior.request.kind === 'references') {
					return `around a reference to ${prior.request.symbol}`;
				}
			}
			if (request.file === finding.file && request.endLine >= finding.range.start.line) {
				return 'lines above the finding';
			}
			return 'reference';
		}
		default:
			return request.kind;
	}
}
