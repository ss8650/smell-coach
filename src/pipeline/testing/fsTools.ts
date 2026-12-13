// For tests outside VS Code, infer Python scope from indentation and report language lookups as unavailable.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
	abortStatus,
	boundWindow,
	count,
	LIMITS,
	previewSpan,
	result,
	splitLines,
	windowSpan,
} from '../../investigationTools/bounds';
import {
	isWithin,
	type EnclosingScope,
	type EvidenceSpan,
	type StepRequest,
	type ToolResult,
	type ToolSurface,
} from '../../domain';
import { ABORTED, abortable } from '../cancellation';
import { listFilesSummary } from '../listing';

const SKIPPED_DIRECTORIES = new Set([
	'.git',
	'.venv',
	'venv',
	'node_modules',
	'__pycache__',
	'.ruff_cache',
	'.mypy_cache',
	'.tox',
]);

class Stop extends Error {
	constructor(readonly outcome: ToolResult) {
		super(outcome.summary);
	}
}

export function createFsTools(root: string): ToolSurface {
	const folder = path.resolve(root);
	const realFolder = fs.realpath(folder).catch(() => folder);
	const label = (file: string) => path.relative(folder, file).split(path.sep).join('/') || path.basename(file);

	async function scoped(file: string): Promise<string> {
		const resolved = path.resolve(folder, file);
		const real = await fs.realpath(resolved).catch(() => resolved);
		if (!isWithin(folder, resolved) || !isWithin(await realFolder, real)) {
			throw new Stop(result('outOfScope', `${file} is outside the workspace folder`));
		}
		return resolved;
	}

	async function linesOf(file: string): Promise<string[]> {
		const text = await readText(file);
		if (text === undefined) {
			throw new Stop(result('notFound', `${label(file)} not found or not readable`));
		}
		return splitLines(text);
	}

	function shownResult(file: string, lines: readonly string[], start: number, end: number, focus: number, note = '') {
		const shown = boundWindow(lines, start, end, focus);
		if (!shown) {
			return result('notFound', `${label(file)} has ${count(lines.length, 'line')}; ${start}-${end} is past the end`);
		}
		return result('ok', `${label(file)}:${shown.startLine}-${shown.endLine}${note}`, [windowSpan(file, shown)], {
			truncated: shown.truncated,
			completeness: shown.truncated ? 'partial' : 'complete',
		});
	}

	async function search(query: string, signal: AbortSignal): Promise<ToolResult> {
		if (query === '') {
			return result('error', 'Search query is empty');
		}
		const { files, complete } = await walk(folder, signal, () => true, LIMITS.searchFiles);
		let skipped = 0;
		let total = 0;
		const matchedFiles = new Set<string>();
		const evidence: EvidenceSpan[] = [];
		for (const file of files) {
			if (signal.aborted) {
				throw new Stop(result(abortStatus(signal), 'Search stopped before it finished'));
			}
			const text = await readText(file);
			if (text === undefined) {
				skipped += 1;
				continue;
			}
			splitLines(text).forEach((line, index) => {
				if (!line.includes(query)) {
					return;
				}
				total += 1;
				matchedFiles.add(file);
				if (evidence.length < LIMITS.searchMatches) {
					evidence.push(previewSpan(file, index + 1, line));
				}
			});
		}
		const truncated = total > evidence.length;
		const summary =
			`${count(total, 'match', 'matches')} for "${query}" in ${count(matchedFiles.size, 'file')}` +
			(truncated ? `, showing ${evidence.length}` : '') +
			(skipped ? `; ${count(skipped, 'file')} not searched` : '') +
			(complete ? '' : `; stopped after ${count(files.length, 'file')}`);
		return result(total ? 'ok' : 'empty', summary, evidence, {
			truncated,
			completeness: truncated || skipped || !complete ? 'partial' : 'complete',
		});
	}

	async function listFiles(glob: string, signal: AbortSignal): Promise<ToolResult> {
		const matcher = globMatcher(glob);
		// Bound matches separately so unrelated files cannot crowd them out.
		const walked = await walk(folder, signal, (file) => matcher.test(label(file)), LIMITS.listFiles + 1);
		const names = walked.files.map(label);
		const truncated = names.length > LIMITS.listFiles;
		const shown = names.slice(0, LIMITS.listFiles);
		const summary = listFilesSummary(glob, shown, truncated, LIMITS.listFiles);
		return result(shown.length ? 'ok' : 'empty', summary, [], {
			truncated,
			completeness: truncated || !walked.complete ? 'partial' : 'complete',
		});
	}

	async function answer(request: StepRequest, signal: AbortSignal): Promise<ToolResult> {
		switch (request.kind) {
			case 'readRange': {
				const file = await scoped(request.file);
				return shownResult(file, await linesOf(file), request.startLine, request.endLine, request.startLine);
			}
			case 'enclosingScope': {
				const file = await scoped(request.file);
				const lines = await linesOf(file);
				if (request.line < 1 || request.line > lines.length) {
					return result('notFound', `${label(file)} has no line ${request.line}`);
				}
				const scope = enclosingPythonScope(lines, request.line, request.scope === 'class' ? 'class' : 'innermost');
				if (!scope && request.scope === 'class') {
					return result('empty', `No class encloses ${label(file)}:${request.line}`);
				}
				const [start, end, name] = scope
					? [scope.startLine, scope.endLine, scope.name]
					: [1, lines.length, 'top level'];
				return shownResult(file, lines, start, end, request.line, ` (${name})`);
			}
			case 'search':
				return search(request.query, signal);
			case 'listFiles':
				return listFiles(request.glob, signal);
			case 'definition':
			case 'references':
				return result('noProvider', `No language provider outside the editor for "${request.symbol}"`);
		}
	}

	return {
		async run(request, signal) {
			if (signal.aborted) {
				return result(abortStatus(signal), 'Stopped before it started');
			}
			try {
				const outcome = await abortable(answer(request, signal), signal);
				return outcome === ABORTED ? result(abortStatus(signal), 'Stopped before it finished') : outcome;
			} catch (error) {
				if (error instanceof Stop) {
					return error.outcome;
				}
				return result('error', error instanceof Error ? error.message : String(error));
			}
		},
	};
}

export interface PythonScope {
	readonly startLine: number;
	readonly endLine: number;
	// e.g. "def total" or "class Basket".
	readonly name: string;
}

const HEADER = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/;
const DECORATOR = /^\s*@/;

const indentOf = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;
const isCode = (line: string | undefined): line is string =>
	line !== undefined && line.trim() !== '' && !line.trim().startsWith('#');

// Find the innermost enclosing def or class from indentation. Include decorators in its range.
export function enclosingPythonScope(
	lines: readonly string[],
	line: number,
	scope: EnclosingScope = 'innermost',
): PythonScope | undefined {
	let at = line;
	while (DECORATOR.test(lines[at - 1] ?? '') && at < lines.length) {
		at += 1;
	}
	const wanted = (text: string) => {
		const kind = HEADER.exec(text)?.[2];
		return kind !== undefined && (scope === 'innermost' || kind === 'class');
	};
	let header: number | undefined;
	let bound = Number.POSITIVE_INFINITY;
	for (let index = at; index >= 1 && bound > 0; index -= 1) {
		const text = lines[index - 1];
		if (!isCode(text)) {
			continue;
		}
		const indent = indentOf(text);
		if ((index === at || indent < bound) && wanted(text)) {
			header = index;
			break;
		}
		bound = Math.min(bound, indent);
	}
	if (header === undefined) {
		return undefined;
	}
	const match = HEADER.exec(lines[header - 1] ?? '');
	const indent = match?.[1]?.length ?? 0;
	let start = header;
	while (start > 1 && DECORATOR.test(lines[start - 2] ?? '') && indentOf(lines[start - 2] ?? '') === indent) {
		start -= 1;
	}
	let index = header;
	let depth = 0;
	for (;;) {
		depth += bracketDepthChange(lines[index - 1] ?? '');
		if (depth <= 0 || index >= lines.length) {
			break;
		}
		index += 1;
	}
	let end = index;
	for (let next = index + 1; next <= lines.length; next += 1) {
		const text = lines[next - 1];
		if (!isCode(text)) {
			continue;
		}
		if (indentOf(text) <= indent) {
			break;
		}
		end = next;
	}
	return { startLine: start, endLine: end, name: `${match?.[2] ?? 'def'} ${match?.[3] ?? ''}` };
}

// Opening minus closing brackets on a line, ignoring strings and comments.
function bracketDepthChange(line: string): number {
	const code = line.replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""').replace(/#.*$/, '');
	let depth = 0;
	for (const char of code) {
		if (char === '(' || char === '[' || char === '{') {
			depth += 1;
		} else if (char === ')' || char === ']' || char === '}') {
			depth -= 1;
		}
	}
	return depth;
}

async function readText(file: string): Promise<string | undefined> {
	try {
		const stat = await fs.stat(file);
		if (!stat.isFile() || stat.size > LIMITS.fileBytes) {
			return undefined;
		}
		const text = await fs.readFile(file, 'utf8');
		return text.includes('\0') ? undefined : text;
	} catch {
		return undefined;
	}
}

// Cap all files visited, including those excluded from the result.
const WALK_FILES = 10 * LIMITS.searchFiles;

async function walk(
	folder: string,
	signal: AbortSignal,
	keep: (file: string) => boolean,
	limit: number,
): Promise<{ files: string[]; complete: boolean }> {
	const files: string[] = [];
	let seen = 0;
	let complete = true;
	const visit = async (directory: string): Promise<void> => {
		const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			if (signal.aborted || !complete) {
				return;
			}
			const full = path.join(directory, entry.name);
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRECTORIES.has(entry.name)) {
					await visit(full);
				}
			} else if (entry.isFile()) {
				seen += 1;
				if (seen > WALK_FILES || (keep(full) && files.length >= limit)) {
					complete = false;
					return;
				}
				if (keep(full)) {
					files.push(full);
				}
			}
		}
	};
	await visit(folder);
	return { files: files.sort(), complete };
}

// A glob over forward-slash relative paths: `**` crosses directories, `*`
// and `?` don't, `{a,b}` is a choice. A glob without a slash matches the
// file name in any directory, like "*.py".
export function globMatcher(glob: string): RegExp {
	let source = '';
	let braces = 0;
	for (let index = 0; index < glob.length; index += 1) {
		const char = glob.charAt(index);
		if (char === '*' && glob[index + 1] === '*') {
			index += 1;
			if (glob[index + 1] === '/') {
				index += 1;
				source += '(?:.*/)?';
			} else {
				source += '.*';
			}
		} else if (char === '*') {
			source += '[^/]*';
		} else if (char === '?') {
			source += '[^/]';
		} else if (char === '{') {
			braces += 1;
			source += '(?:';
		} else if (char === '}' && braces > 0) {
			braces -= 1;
			source += ')';
		} else if (char === ',' && braces > 0) {
			source += '|';
		} else {
			source += char.replace(/[.+^$()|[\]\\]/g, '\\$&');
		}
	}
	return new RegExp(glob.includes('/') ? `^${source}$` : `(?:^|/)${source}$`);
}
