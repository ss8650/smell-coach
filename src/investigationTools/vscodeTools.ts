// Use registered VS Code language providers. Read open buffers for unsaved edits and read other files from disk.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { isWithin } from '../domain';
import type { EvidenceSpan, StepRequest, ToolResult, ToolSurface } from '../pipeline';
import { ABORTED, abortable } from '../pipeline/cancellation';
import { listFilesSummary } from '../pipeline/listing';
import { withoutBom } from '../snapshots';
import {
	abortStatus,
	boundWindow,
	count,
	EXCLUDE_GLOB,
	LIMITS,
	preview,
	previewSpan,
	rangeLines,
	result,
	splitLines,
	symbolColumn,
	windowSpan,
} from './bounds';

class Stop extends Error {
	constructor(readonly outcome: ToolResult) {
		super(outcome.summary);
	}
}

export function createVscodeTools(workspaceFolder: string): ToolSurface {
	const folder = path.resolve(workspaceFolder);
	const folderUri = vscode.Uri.file(folder);
	const realFolder = fs.realpath(folder).catch(() => folder);
	const label = (file: string) => path.relative(folder, file).split(path.sep).join('/') || path.basename(file);

	// Check both the requested path and its symlink target before reading.
	async function inScope(file: string): Promise<boolean> {
		if (!isWithin(folder, file)) {
			return false;
		}
		const real = await fs.realpath(file).catch(() => file);
		return isWithin(await realFolder, real);
	}

	async function scoped(file: string): Promise<string> {
		const resolved = path.resolve(folder, file);
		if (!(await inScope(resolved))) {
			throw new Stop(result('outOfScope', `${file} is outside the workspace folder`));
		}
		return resolved;
	}

	async function textOf(file: string): Promise<string | undefined> {
		// Read the same text that EditorSnapshots hashes.
		const open = vscode.workspace.textDocuments.find(
			(document) => document.uri.scheme === 'file' && document.uri.fsPath === file,
		);
		if (open) {
			return open.getText();
		}
		try {
			const stat = await fs.stat(file);
			if (!stat.isFile() || stat.size > LIMITS.fileBytes) {
				return undefined;
			}
			const text = withoutBom(await fs.readFile(file, 'utf8'));
			return text.includes('\0') ? undefined : text;
		} catch {
			return undefined;
		}
	}

	async function linesOf(file: string): Promise<string[]> {
		const text = await textOf(file);
		if (text === undefined) {
			throw new Stop(result('notFound', `${label(file)} not found or not readable`));
		}
		return splitLines(text);
	}

	function window(file: string, lines: readonly string[], start: number, end: number, focus?: number) {
		const shown = boundWindow(lines, start, end, focus);
		if (!shown) {
			throw new Stop(
				result('notFound', `${label(file)} has ${count(lines.length, 'line')}; ${start}-${end} is past the end`),
			);
		}
		return shown;
	}

	async function readRange(request: Extract<StepRequest, { kind: 'readRange' }>): Promise<ToolResult> {
		const file = await scoped(request.file);
		const lines = await linesOf(file);
		const shown = window(file, lines, request.startLine, request.endLine);
		return result('ok', `${label(file)}:${shown.startLine}-${shown.endLine}`, [windowSpan(file, shown)], {
			truncated: shown.truncated,
			completeness: shown.truncated ? 'partial' : 'complete',
		});
	}

	async function enclosingScope(
		request: Extract<StepRequest, { kind: 'enclosingScope' }>,
		signal: AbortSignal,
	): Promise<ToolResult> {
		const file = await scoped(request.file);
		const lines = await linesOf(file);
		if (request.line < 1 || request.line > lines.length) {
			return result('notFound', `${label(file)} has no line ${request.line}`);
		}
		const symbols = await provider<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(
			signal,
			'vscode.executeDocumentSymbolProvider',
			vscode.Uri.file(file),
		);
		const wanted = request.scope === 'class' ? CLASS_KINDS : SCOPE_KINDS;
		const scope = innermostScope(symbols ?? [], request.line - 1, wanted);
		if (!scope && request.scope === 'class' && symbols?.length) {
			return result('empty', `No class encloses ${label(file)}:${request.line}`);
		}
		const [start, end, name] = scope
			? [scope.startLine, scope.endLine, scope.name]
			: [1, lines.length, symbols?.length ? 'top level' : 'no symbol provider'];
		const shown = window(file, lines, start, end, request.line);
		return result('ok', `${label(file)}:${shown.startLine}-${shown.endLine} (${name})`, [windowSpan(file, shown)], {
			truncated: shown.truncated,
			completeness: shown.truncated ? 'partial' : 'complete',
		});
	}

	async function search(request: Extract<StepRequest, { kind: 'search' }>, signal: AbortSignal): Promise<ToolResult> {
		if (request.query === '') {
			return result('error', 'Search query is empty');
		}
		const uris = await withToken(signal, (token) =>
			vscode.workspace.findFiles(
				new vscode.RelativePattern(folderUri, '**/*'),
				EXCLUDE_GLOB,
				LIMITS.searchFiles + 1,
				token,
			),
		);
		const files = uris
			.map((uri) => uri.fsPath)
			.sort()
			.slice(0, LIMITS.searchFiles);
		let skipped = uris.length - files.length;
		let outside = 0;
		let total = 0;
		const matchedFiles = new Set<string>();
		const evidence: EvidenceSpan[] = [];
		for (const file of files) {
			if (signal.aborted) {
				throw new Stop(result(abortStatus(signal), 'Search stopped before it finished'));
			}
			if (!(await inScope(file))) {
				outside += 1;
				continue;
			}
			const text = await textOf(file);
			if (text === undefined) {
				skipped += 1;
				continue;
			}
			splitLines(text).forEach((line, index) => {
				if (!line.includes(request.query)) {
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
			`${count(total, 'match', 'matches')} for "${request.query}" in ${count(matchedFiles.size, 'file')}` +
			(truncated ? `, showing ${evidence.length}` : '') +
			(skipped ? `; ${count(skipped, 'file')} not searched` : '') +
			(outside ? `; ${count(outside, 'file')} leading outside the workspace folder not read` : '');
		return result(total ? 'ok' : 'empty', summary, evidence, {
			truncated,
			completeness: truncated || skipped ? 'partial' : 'complete',
		});
	}

	async function listFiles(
		request: Extract<StepRequest, { kind: 'listFiles' }>,
		signal: AbortSignal,
	): Promise<ToolResult> {
		const uris = await withToken(signal, (token) =>
			vscode.workspace.findFiles(
				new vscode.RelativePattern(folderUri, request.glob),
				EXCLUDE_GLOB,
				LIMITS.listFiles + 1,
				token,
			),
		);
		const names = uris.map((uri) => label(uri.fsPath)).sort();
		const truncated = names.length > LIMITS.listFiles;
		const shown = names.slice(0, LIMITS.listFiles);
		const summary = listFilesSummary(request.glob, shown, truncated, LIMITS.listFiles);
		return result(shown.length ? 'ok' : 'empty', summary, [], {
			truncated,
			completeness: truncated ? 'partial' : 'complete',
		});
	}

	async function navigate(
		request: Extract<StepRequest, { kind: 'definition' | 'references' }>,
		signal: AbortSignal,
	): Promise<ToolResult> {
		const file = await scoped(request.file);
		const lines = await linesOf(file);
		if (request.line < 1 || request.line > lines.length) {
			return result('notFound', `${label(file)} has no line ${request.line}`);
		}
		const lineText = lines[request.line - 1] ?? '';
		const column = symbolColumn(lineText, request.symbol);
		if (column === undefined) {
			return result(
				'notFound',
				`"${request.symbol}" is not on ${label(file)}:${request.line}: ${preview(lineText.trim())}`,
			);
		}
		const uri = vscode.Uri.file(file);
		const position = new vscode.Position(request.line - 1, column);
		const command =
			request.kind === 'definition' ? 'vscode.executeDefinitionProvider' : 'vscode.executeReferenceProvider';
		const found = (await provider<(vscode.Location | vscode.LocationLink)[]>(signal, command, uri, position)) ?? [];
		if (found.length === 0) {
			return (await hasSymbolProvider(uri, lines, signal))
				? result('empty', emptySummary(request), [], { completeness: 'unknown' })
				: result('noProvider', `No language provider answered for ${label(file)}`);
		}
		return request.kind === 'definition' ? definitions(found, signal) : references(found, signal);
	}

	async function definitions(found: readonly (vscode.Location | vscode.LocationLink)[], signal: AbortSignal) {
		const evidence: EvidenceSpan[] = [];
		const outside: string[] = [];
		let chars = 0;
		let truncated = found.length > LIMITS.definitions;
		for (const location of found.slice(0, LIMITS.definitions)) {
			checkAborted(signal);
			const { file, range } = normalize(location);
			if (!(await inScope(file))) {
				outside.push(path.basename(file));
				continue;
			}
			const text = await textOf(file);
			const { startLine, endLine } = rangeLines(range.start, range.end);
			const shown = text === undefined ? undefined : boundWindow(splitLines(text), startLine, endLine);
			if (!shown || chars + shown.text.length > LIMITS.readChars) {
				truncated = true;
				continue;
			}
			chars += shown.text.length;
			truncated ||= shown.truncated;
			evidence.push(windowSpan(file, shown));
		}
		const where = evidence.map((span) => `${label(span.file)}:${span.startLine}`);
		const summary =
			count(found.length, 'definition') +
			(where.length ? ` at ${where.join(', ')}` : '') +
			(outside.length ? `; outside the workspace folder: ${outside.join(', ')}` : '');
		const status = evidence.length === 0 && outside.length > 0 && !truncated ? 'outOfScope' : 'ok';
		return result(status, summary, evidence, { truncated, completeness: 'unknown' });
	}

	async function references(found: readonly (vscode.Location | vscode.LocationLink)[], signal: AbortSignal) {
		const seen = new Set<string>();
		const inside: { file: string; line: number }[] = [];
		let outside = 0;
		const scopeOf = new Map<string, boolean>();
		for (const location of found) {
			checkAborted(signal);
			const { file, range } = normalize(location);
			const key = `${file}:${range.start.line}`;
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			if (!scopeOf.has(file)) {
				scopeOf.set(file, await inScope(file));
			}
			if (scopeOf.get(file) === true) {
				inside.push({ file, line: range.start.line + 1 });
			} else {
				outside += 1;
			}
		}
		inside.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
		const evidence: EvidenceSpan[] = [];
		const cache = new Map<string, string[] | undefined>();
		for (const { file, line } of inside.slice(0, LIMITS.references)) {
			checkAborted(signal);
			if (!cache.has(file)) {
				const text = await textOf(file);
				cache.set(file, text === undefined ? undefined : splitLines(text));
			}
			const text = cache.get(file)?.[line - 1];
			if (text !== undefined) {
				evidence.push(previewSpan(file, line, text));
			}
		}
		const files = new Set(inside.map((item) => item.file)).size;
		const truncated = inside.length > evidence.length;
		const summary =
			`${count(inside.length, 'reference')} in ${count(files, 'file')}` +
			(truncated ? `, showing ${evidence.length}` : '') +
			(outside ? `; ${outside} outside the workspace folder` : '') +
			'. Dynamic or unindexed uses may be missing.';
		return result(evidence.length ? 'ok' : 'outOfScope', summary, evidence, { truncated, completeness: 'unknown' });
	}

	// For a non-blank file, no document symbols is used as a proxy for no language provider.
	async function hasSymbolProvider(uri: vscode.Uri, lines: readonly string[], signal: AbortSignal): Promise<boolean> {
		if (lines.every((line) => line.trim() === '')) {
			return true;
		}
		const symbols = await provider<unknown[]>(signal, 'vscode.executeDocumentSymbolProvider', uri);
		return (symbols?.length ?? 0) > 0;
	}

	function emptySummary(request: Extract<StepRequest, { kind: 'definition' | 'references' }>): string {
		return request.kind === 'definition'
			? `No definition found for "${request.symbol}"`
			: `No static references found for "${request.symbol}". This is not proof there are none: dynamic use (getattr, string imports, decorators, registries), unindexed files or provider warm-up may hide callers.`;
	}

	async function dispatch(request: StepRequest, signal: AbortSignal): Promise<ToolResult> {
		switch (request.kind) {
			case 'readRange':
				return readRange(request);
			case 'enclosingScope':
				return enclosingScope(request, signal);
			case 'search':
				return search(request, signal);
			case 'listFiles':
				return listFiles(request, signal);
			case 'definition':
			case 'references':
				return navigate(request, signal);
		}
	}

	return {
		async run(request, signal) {
			const stopped = () => result(abortStatus(signal), 'Stopped before it finished');
			if (signal.aborted) {
				return stopped();
			}
			try {
				const outcome = await abortable(dispatch(request, signal), signal);
				return outcome === ABORTED ? stopped() : outcome;
			} catch (error) {
				if (error instanceof Stop) {
					return error.outcome;
				}
				if (isAborted(signal)) {
					return stopped();
				}
				const where = 'file' in request ? ` (${label(request.file)})` : '';
				return result(
					'error',
					`${request.kind} failed${where}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		},
	};
}

// Discard results on abort because executeCommand accepts no cancellation token.
async function provider<T>(signal: AbortSignal, command: string, ...args: unknown[]): Promise<T | undefined> {
	const value = await abortable(vscode.commands.executeCommand<T | undefined>(command, ...args), signal);
	checkAborted(signal);
	return value === ABORTED ? undefined : value;
}

async function withToken<T>(signal: AbortSignal, work: (token: vscode.CancellationToken) => Thenable<T>): Promise<T> {
	const source = new vscode.CancellationTokenSource();
	const cancel = () => {
		source.cancel();
	};
	signal.addEventListener('abort', cancel, { once: true });
	try {
		const value = await work(source.token);
		checkAborted(signal);
		return value;
	} finally {
		signal.removeEventListener('abort', cancel);
		source.dispose();
	}
}

const isAborted = (signal: AbortSignal): boolean => signal.aborted;

function checkAborted(signal: AbortSignal): void {
	if (signal.aborted) {
		throw new Stop(result(abortStatus(signal), 'Stopped before it finished'));
	}
}

function normalize(location: vscode.Location | vscode.LocationLink): { file: string; range: vscode.Range } {
	return 'targetUri' in location
		? { file: location.targetUri.fsPath, range: location.targetRange }
		: { file: location.uri.fsPath, range: location.range };
}

const SCOPE_KINDS = new Set([
	vscode.SymbolKind.Function,
	vscode.SymbolKind.Method,
	vscode.SymbolKind.Constructor,
	vscode.SymbolKind.Class,
]);

const CLASS_KINDS = new Set([vscode.SymbolKind.Class]);

function innermostScope(
	symbols: readonly (vscode.DocumentSymbol | vscode.SymbolInformation)[],
	line: number,
	kinds: ReadonlySet<vscode.SymbolKind> = SCOPE_KINDS,
): { name: string; startLine: number; endLine: number } | undefined {
	let best: { name: string; range: vscode.Range } | undefined;
	let visited = 0;
	const visit = (items: readonly (vscode.DocumentSymbol | vscode.SymbolInformation)[]) => {
		for (const symbol of items) {
			if (++visited > LIMITS.symbols) {
				return;
			}
			const range = 'location' in symbol ? symbol.location.range : symbol.range;
			if (range.start.line > line || range.end.line < line) {
				continue;
			}
			if (kinds.has(symbol.kind) && (!best || best.range.contains(range))) {
				best = { name: symbol.name, range };
			}
			if ('children' in symbol) {
				visit(symbol.children);
			}
		}
	};
	visit(symbols);
	return best && { name: best.name, ...rangeLines(best.range.start, best.range.end) };
}
