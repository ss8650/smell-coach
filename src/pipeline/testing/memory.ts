import type {
	EvidenceSpan,
	Judge,
	JudgementRequest,
	JudgeReply,
	ModelProfile,
	StepRequest,
	ToolResult,
	ToolSurface,
} from '../../domain';
import { listFilesSummary } from '../listing';
import { globMatcher } from './fsTools';

type Override = (request: StepRequest, signal: AbortSignal) => Promise<ToolResult> | ToolResult;

export interface MemoryTools extends ToolSurface {
	readonly calls: StepRequest[];
}

// Overrides let tests simulate tool failures and stalls by request kind.
export function memoryTools(
	files: Readonly<Record<string, string>>,
	overrides: Partial<Record<StepRequest['kind'], Override>> = {},
): MemoryTools {
	const calls: StepRequest[] = [];
	return {
		calls,
		run(request, signal) {
			calls.push(request);
			const override = overrides[request.kind];
			return Promise.resolve(override ? override(request, signal) : answer(files, request));
		},
	};
}

function answer(files: Readonly<Record<string, string>>, request: StepRequest): ToolResult {
	const linesOf = (file: string): string[] | undefined =>
		Object.hasOwn(files, file) ? (files[file] ?? '').split('\n') : undefined;
	switch (request.kind) {
		case 'readRange': {
			const lines = linesOf(request.file);
			return lines ? read(request.file, lines, request.startLine, request.endLine) : notFound(request.file);
		}
		case 'enclosingScope': {
			const lines = linesOf(request.file);
			if (!lines) {
				return notFound(request.file);
			}
			if (request.scope === 'class') {
				const span = enclosingClass(lines, request.line);
				return span ? read(request.file, lines, ...span) : noClass(request.file, request.line);
			}
			const [start, end] = enclosingTopLevel(lines, request.line);
			return read(request.file, lines, start, end);
		}
		case 'search': {
			const evidence: EvidenceSpan[] = [];
			for (const [file, text] of Object.entries(files)) {
				text.split('\n').forEach((line, index) => {
					if (line.includes(request.query)) {
						evidence.push({ file, startLine: index + 1, endLine: index + 1, text: line });
					}
				});
			}
			return {
				status: evidence.length ? 'ok' : 'empty',
				completeness: 'complete',
				truncated: false,
				summary: `${evidence.length} match(es) for "${request.query}"`,
				evidence,
			};
		}
		case 'listFiles': {
			const matcher = globMatcher(request.glob);
			const names = Object.keys(files)
				.filter((file) => matcher.test(file))
				.sort();
			return {
				status: names.length ? 'ok' : 'empty',
				completeness: 'complete',
				truncated: false,
				summary: listFilesSummary(request.glob, names, false, names.length),
				evidence: [],
			};
		}
		default:
			return {
				status: 'noProvider',
				completeness: 'unknown',
				truncated: false,
				summary: 'No language provider',
				evidence: [],
			};
	}
}

function read(file: string, lines: readonly string[], startLine: number, endLine: number): ToolResult {
	const start = Math.max(1, startLine);
	const end = Math.min(lines.length, endLine);
	return {
		status: 'ok',
		completeness: 'complete',
		truncated: end < endLine,
		summary: `${file}:${start}-${end}`,
		evidence: [{ file, startLine: start, endLine: end, text: lines.slice(start - 1, end).join('\n') }],
	};
}

function notFound(file: string): ToolResult {
	return { status: 'notFound', completeness: 'complete', truncated: false, summary: `${file} not found`, evidence: [] };
}

// Approximate scope in memory. The editor implementation uses language providers.
function enclosingTopLevel(lines: readonly string[], line: number): [number, number] {
	const topLevel = (text: string | undefined) => text !== undefined && /^(async\s+def|def|class)\s/.test(text);
	let start = line;
	while (start > 1 && !topLevel(lines[start - 1])) {
		start -= 1;
	}
	if (!topLevel(lines[start - 1])) {
		return [1, lines.length];
	}
	let end = start;
	while (end < lines.length && !/^\S/.test(lines[end] ?? '')) {
		end += 1;
	}
	return [start, end];
}

// The nearest class header above `line` indented less than every line between
// them, through the last line indented deeper than the header.
function enclosingClass(lines: readonly string[], line: number): [number, number] | undefined {
	const indent = (text: string) => text.length - text.trimStart().length;
	const blank = (text: string | undefined) => (text ?? '').trim() === '';
	let bound = Infinity;
	for (let start = Math.min(line, lines.length); start >= 1; start -= 1) {
		const text = lines[start - 1] ?? '';
		if (blank(text)) {
			continue;
		}
		if (indent(text) < bound && /^\s*class\s/.test(text)) {
			let end = start;
			while (end < lines.length && (blank(lines[end]) || indent(lines[end] ?? '') > indent(text))) {
				end += 1;
			}
			while (end > start && blank(lines[end - 1])) {
				end -= 1;
			}
			return [start, end];
		}
		bound = Math.min(bound, indent(text));
	}
	return undefined;
}

function noClass(file: string, line: number): ToolResult {
	return {
		status: 'empty',
		completeness: 'complete',
		truncated: false,
		summary: `No class encloses ${file}:${line}`,
		evidence: [],
	};
}

export type ScriptedReply = JudgeReply | ((request: JudgementRequest, signal: AbortSignal) => Promise<JudgeReply>);

export interface ScriptedJudge extends Judge {
	readonly requests: JudgementRequest[];
}

export function scriptedJudge(model: ModelProfile, replies: readonly ScriptedReply[]): ScriptedJudge {
	const requests: JudgementRequest[] = [];
	return {
		model,
		requests,
		judge(request, signal) {
			const reply = replies.at(requests.length);
			requests.push(request);
			if (reply === undefined) {
				return Promise.reject(new Error('Script exhausted'));
			}
			return typeof reply === 'function' ? reply(request, signal) : Promise.resolve(reply);
		},
	};
}
