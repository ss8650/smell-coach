// Parse ## Verdict and ## Evidence as required sections and ## Uncertain as optional.
// Keep all other sections as explanation text. checkAnswer() verifies the citations.

import MarkdownIt from 'markdown-it';

export interface MarkdownAnswer {
	readonly kind: 'conclusion' | 'decline';
	readonly text: string;
	readonly citations: readonly { readonly file: string; readonly startLine: number; readonly endLine: number }[];
	readonly uncertainty: string;
}

export type MarkdownAnswerParse =
	{ readonly ok: true; readonly answer: MarkdownAnswer } | { readonly ok: false; readonly problem: string };

interface Section {
	readonly heading: string;
	readonly body: string;
}

type Kind = MarkdownAnswer['kind'];

export function parseMarkdownAnswer(reply: string): MarkdownAnswerParse {
	const sections = splitSections(unwrapFence(reply.replace(/\r\n?/g, '\n')));

	let verdict: { readonly kind: Kind | undefined } | undefined;
	const explanation: string[] = [];
	const evidence: string[] = [];
	const uncertain: string[] = [];
	for (const section of sections) {
		const role = roleOf(section.heading);
		if (role.kind === 'verdict') {
			verdict ??= { kind: kindOf(role.inline ?? firstLine(section.body)) };
		} else if (role.kind === 'evidence') {
			evidence.push(section.body);
		} else if (role.kind === 'uncertain') {
			uncertain.push(section.body.trim());
		} else if (section.body.trim() !== '') {
			explanation.push(`## ${section.heading}\n${section.body.trim()}`);
		}
	}
	const read = evidence.map(citationsIn);
	const citations = read.flatMap((section) => section.citations);
	const crowded = read.flatMap((section) => section.crowded);

	// Report all format problems so the model can fix them in one turn.
	const problems: string[] = [];
	if (verdict === undefined) {
		problems.push('It has no "## Verdict" section: start with "## Verdict" followed by "conclusion" or "decline".');
	} else if (verdict.kind === undefined) {
		problems.push('The "## Verdict" section must say "conclusion" or "decline".');
	}
	if (explanation.length === 0) {
		problems.push(
			verdict?.kind === 'decline'
				? 'It gives no reason for declining: add at least one "## " section with text giving it.'
				: 'It has no explanation: add at least one "## " section with text explaining the finding.',
		);
	}
	if (crowded.length > 0) {
		problems.push(
			`Each "## Evidence" line must hold one citation; put each of these on its own line: ${crowded.map((line) => `"${line}"`).join(', ')}.`,
		);
	} else if (citations.length === 0) {
		problems.push(
			'It has no citations in a "## Evidence" section: list each cited range on its own line as path:start-end.',
		);
	}
	if (problems.length > 0 || verdict?.kind === undefined) {
		return { ok: false, problem: `The answer is incomplete. ${problems.join(' ')}` };
	}
	return {
		ok: true,
		answer: {
			kind: verdict.kind,
			text: explanation.join('\n\n'),
			citations,
			uncertainty: uncertain.filter(Boolean).join('\n\n'),
		},
	};
}

// Keep explanation sections nested under the suggestion prompt’s ## Explanation heading.
export function demoteHeadings(markdown: string): string {
	const { lines, headings } = readBlocks(markdown);
	for (const { line, level } of headings) {
		if (level < 6) {
			lines[line] = lines[line].replace('#', '##');
		}
	}
	return lines.join('\n');
}

function unwrapFence(text: string): string {
	const whole = /^\s*```(?:markdown|md)[ \t]*\n([\s\S]*?)\n[ \t]*```\s*$/i.exec(text);
	return whole?.[1] ?? text;
}

// Only the blocks that decide where a section starts. Lists are included so a
// fence nested in one is recognized and its code can't be read as a citation.
const blocks = new MarkdownIt('zero').enable(['heading', 'fence', 'list']);

interface Blocks {
	readonly lines: string[];
	readonly headings: readonly { readonly line: number; readonly level: number; readonly text: string }[];
	// Indexes of the lines belonging to fenced code, including its markers.
	readonly fenced: ReadonlySet<number>;
}

function readBlocks(text: string): Blocks {
	const lines = text.split('\n');
	const headings: { line: number; level: number; text: string }[] = [];
	const fenced = new Set<number>();
	const tokens = blocks.parse(text, {});
	for (const [index, { type, map, markup }] of tokens.entries()) {
		if (map === null) {
			continue;
		}
		const [start, end] = map;
		if (type === 'fence') {
			for (let line = start; line < end; line += 1) {
				fenced.add(line);
			}
		} else if (type === 'heading_open' && lines[start].trimStart().startsWith('#')) {
			// A heading on a list item's own line ("- ## Evidence") doesn't start a section.
			headings.push({ line: start, level: markup.length, text: tokens[index + 1].content });
		}
	}
	return { lines, headings, fenced };
}

function splitSections(text: string): Section[] {
	const { lines, headings } = readBlocks(text);
	const starts = headings.filter(({ level }) => level === 2);
	return starts.map(({ line, text: heading }, index) => ({
		heading,
		body: lines.slice(line + 1, starts[index + 1]?.line).join('\n'),
	}));
}

function normalise(text: string): string {
	return text
		.replace(/[*_`]/g, '')
		.trim()
		.replace(/[\s.:;!-]+$/, '')
		.toLowerCase();
}

type Role =
	{ readonly kind: 'verdict'; readonly inline?: string } | { readonly kind: 'evidence' | 'uncertain' | 'explanation' };

// Reserve only exact section names, except that "Verdict: decline" and "Verdict: conclusion" are accepted.
function roleOf(heading: string): Role {
	const name = normalise(heading);
	if (/^(final )?verdict$/.test(name)) {
		return { kind: 'verdict' };
	}
	if (/^(cited )?(evidence|citations?)( cited)?$/.test(name)) {
		return { kind: 'evidence' };
	}
	if (/^(what remains )?(uncertain|uncertainty|uncertainties)$/.test(name)) {
		return { kind: 'uncertain' };
	}
	const colon = heading.indexOf(':');
	const inline = heading.slice(colon + 1);
	if (
		colon > 0 &&
		/^(final )?verdict$/.test(normalise(heading.slice(0, colon))) &&
		/^(conclusion|conclude|concluded|decline|declined)$/.test(normalise(inline))
	) {
		return { kind: 'verdict', inline };
	}
	return { kind: 'explanation' };
}

function firstLine(body: string): string {
	return body.split('\n').find((line) => line.trim() !== '') ?? '';
}

function kindOf(verdict: string): Kind | undefined {
	const word = /^[\s>*_`-]*([a-z]+)/i.exec(verdict)?.[1]?.toLowerCase();
	if (word === 'conclusion' || word === 'conclude' || word === 'concluded') {
		return 'conclusion';
	}
	if (word === 'decline' || word === 'declined') {
		return 'decline';
	}
	return undefined;
}

// Accept one citation per line, outside fenced code. The path may contain spaces or a drive colon.
// Treat incomplete ranges such as a.py:3- as malformed.
const LIST_MARKER = /^\s*(?:(?:[-*+]|\d+[.)])[ \t]+)?/;
const CITATION = /^(.+?):(\d+)(?:[ \t]*[-–—][ \t]*(\d+))?(?=[.,;:]?(?:\s|$))/;
const DANGLING = /^[ \t]*[-–—][ \t]*[.,;:]?[ \t]*$/;
const ANOTHER = /[^\s`]:\d+(?:[ \t]*[-–—][ \t]*\d+)?(?=[.,;:`)]?(?:\s|$))/;

interface EvidenceRead {
	readonly citations: MarkdownAnswer['citations'];
	readonly crowded: readonly string[];
}

function citationsIn(body: string): EvidenceRead {
	const citations: { file: string; startLine: number; endLine: number }[] = [];
	const crowded: string[] = [];
	const { lines, fenced } = readBlocks(body);
	for (const [index, line] of lines.entries()) {
		if (fenced.has(index)) {
			continue;
		}
		const entry = line.replace(LIST_MARKER, '');
		const quoted = /^`([^`]+)`/.exec(entry);
		const candidate = quoted?.[1] ?? entry;
		const match = CITATION.exec(candidate);
		if (match === null || (quoted !== null && match[0] !== candidate)) {
			continue;
		}
		const rest = quoted === null ? candidate.slice(match[0].length) : entry.slice(quoted[0].length);
		if (DANGLING.test(rest)) {
			continue;
		}
		if (ANOTHER.test(rest)) {
			crowded.push(line.trim());
			continue;
		}
		const [, file = '', start = '', end] = match as unknown as [string, string?, string?, string?];
		const startLine = Number(start);
		citations.push({ file: file.trim(), startLine, endLine: end === undefined ? startLine : Number(end) });
	}
	return { citations, crowded };
}
