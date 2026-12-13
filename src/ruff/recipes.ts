import * as path from 'node:path';
import type { EvidenceReference, Finding } from '../domain';
import { DEFAULT_RECIPE, listedFiles, SCREENING_BUDGET } from '../pipeline';
import type { CompletedStep, ContextRecipe, EvidenceSpan, RecipeSource, StepRequest, ToolResult } from '../pipeline';

const CONTEXT_LINES = 3;

// ---- local (default): is this code itself the problem? ------------------

export const LOCAL_RECIPE: ContextRecipe = DEFAULT_RECIPE;

// ---- callers: who depends on this signature? ----------------------------

const CALL_SITE_READS = 2;
// A finding can sit below the def line in a multiline signature.
const SIGNATURE_LINES = 10;

// Look up the enclosing function rather than references to the flagged argument.
// Incomplete references also need a text search to find dynamic uses.
export const CALLERS_RECIPE: ContextRecipe = {
	id: 'ruff/callers',
	version: 4,
	next(finding, done): StepRequest | undefined {
		const scope = done.at(0);
		if (scope === undefined) {
			return scopeOf(finding);
		}
		let at = 1;
		let def = definitionLine(finding, evidenceOf(done.slice(0, at)));
		if (def === undefined || isMethodAlone(finding, scope)) {
			if (done.length === at) {
				return def === undefined
					? signatureOf(finding)
					: { kind: 'enclosingScope', file: finding.file, line: finding.range.start.line, scope: 'class' };
			}
			at += 1;
			def ??= definitionLine(finding, evidenceOf(done.slice(0, at)));
		}
		if (def === undefined) {
			return undefined;
		}
		const references = done.at(at);
		if (references === undefined) {
			return { kind: 'references', file: finding.file, line: def.line, symbol: def.name };
		}
		at += 1;
		const { result } = references;
		if (result.status !== 'ok' || result.completeness !== 'complete') {
			if (done.length === at) {
				return { kind: 'search', query: def.name };
			}
			at += 1;
		}
		const read = done.length - at;
		if (read >= CALL_SITE_READS || done.length >= RECIPE_CALLS) {
			return undefined;
		}
		return callSiteReads(def.name, done.slice(0, at)).at(read);
	},
};

const signatureOf = (finding: Finding): StepRequest => ({
	kind: 'readRange',
	file: finding.file,
	startLine: Math.max(1, finding.range.start.line - SIGNATURE_LINES),
	endLine: finding.range.start.line,
});

// Ruff reports signature findings on the function name or an argument.
function definitionLine(finding: Finding, spans: readonly EvidenceSpan[]): { line: number; name: string } | undefined {
	for (let line = finding.range.start.line; line >= 1; line -= 1) {
		const text = lineAt(spans, finding.file, line);
		if (text === undefined || CLASS_LINE.test(text)) {
			return undefined;
		}
		const name = DEF_LINE.exec(text)?.[1];
		if (name !== undefined) {
			return { line, name };
		}
	}
	return undefined;
}

// A method returned on its own needs a separate read of its class.
function isMethodAlone(finding: Finding, scope: CompletedStep): boolean {
	const span = scope.result.evidence.at(0);
	if (scope.result.status !== 'ok' || span?.file !== finding.file) {
		return false;
	}
	const first = span.text.split('\n')[0] ?? '';
	return !CLASS_LINE.test(first) && /^\s/.test(first);
}

function callSites(steps: readonly CompletedStep[]): EvidenceSpan[] {
	const shown = evidenceOf(steps.filter((s) => s.request.kind === 'enclosingScope' || s.request.kind === 'readRange'));
	const sites: EvidenceSpan[] = [];
	for (const step of steps) {
		if (step.request.kind !== 'references' && step.request.kind !== 'search') {
			continue;
		}
		for (const hit of step.result.evidence) {
			const duplicate = sites.some((s) => s.file === hit.file && s.startLine === hit.startLine);
			if (!duplicate && !covers(shown, hit)) {
				sites.push(hit);
			}
		}
	}
	return sites;
}

// Prefer uses in Python code to imports or prose. Expand overrides to their
// enclosing classes so the surrounding state is visible.
function callSiteReads(name: string, steps: readonly CompletedStep[]): StepRequest[] {
	const ranked = callSites(steps)
		.map((hit) => ({ hit, use: useOf(name, hit) }))
		// Array.prototype.sort is stable, so each group keeps result order.
		.sort((a, b) => Number(a.use === undefined) - Number(b.use === undefined));
	const reads: { request: StepRequest; window: EvidenceReference }[] = [];
	for (const { hit, use } of ranked) {
		const window = windowAround(hit);
		if (reads.some((r) => overlaps(r.window, window))) {
			continue;
		}
		reads.push({
			request:
				use === 'override'
					? { kind: 'enclosingScope', file: hit.file, line: hit.startLine, scope: 'class' }
					: { kind: 'readRange', ...window },
			window,
		});
		if (reads.length === CALL_SITE_READS) {
			break;
		}
	}
	return reads.map((r) => r.request);
}

// How a hit's line uses a name in Python code, if it does: an indented
// `def name(` (an override in another class), or the whole name in code
// outside comments, or a string that is exactly the name (getattr, registries).
// Undefined for other files, import lines, comments and partial-word matches.
function useOf(name: string, hit: EvidenceSpan): 'override' | 'code' | undefined {
	const text = hit.text.split('\n')[0] ?? '';
	if (!PYTHON_FILE.test(hit.file) || IMPORT_LINE.test(text)) {
		return undefined;
	}
	if (DEF_LINE.exec(text)?.[1] === name && /^\s/.test(text)) {
		return 'override';
	}
	const strings = [...text.matchAll(STRING_LITERAL)].map((m) => m[0].slice(1, -1));
	const code = text.replace(STRING_LITERAL, '""').replace(/#.*$/, '');
	return wholeWord(name).test(code) || strings.includes(name) ? 'code' : undefined;
}

const PYTHON_FILE = /\.pyi?$/i;
const IMPORT_LINE = /^\s*(?:from\s+\S+\s+)?import\s/;
const STRING_LITERAL = /(["'])(?:\\.|(?!\1).)*\1/g;
// The definition regex only returns identifiers that are safe in a regex.
const wholeWord = (name: string) => new RegExp(`(?<![\\w])${name}(?!\\w)`);

const overlaps = (a: EvidenceReference, b: EvidenceReference): boolean =>
	a.file === b.file && a.startLine <= b.endLine && b.startLine <= a.endLine;

// ---- conventions: what does this project already do? --------------------

const CONVENTION_SITE_READS = 2;

// Read local documentation and examples to distinguish project conventions
// from intentional exceptions, such as CLI output.
export const CONVENTIONS_RECIPE: ContextRecipe = {
	id: 'ruff/conventions',
	version: 4,
	next(finding, done): StepRequest | undefined {
		if (done.length === 0) {
			return scopeOf(finding);
		}
		const docs = projectDocs(finding, done, 1);
		if (typeof docs !== 'number') {
			return docs;
		}
		let at = docs;
		const { search = [], discover } = RULES[finding.smellType.code] ?? {};
		const queries: ((steps: readonly CompletedStep[]) => string)[] = search.map((query) => () => query);
		if (discover !== undefined) {
			const found = at + search.length;
			queries.push(
				() => discover.query,
				(steps) => `${discoveredName(finding, discover, steps[found]) ?? discover.fallback}.`,
			);
		}
		for (const query of queries) {
			if (done.length >= RECIPE_CALLS) {
				return undefined;
			}
			if (done.length === at) {
				return { kind: 'search', query: query(done) };
			}
			at += 1;
		}
		const read = done.length - at;
		if (read >= CONVENTION_SITE_READS || done.length >= RECIPE_CALLS) {
			return undefined;
		}
		const steps = done.slice(0, at);
		const name = discover === undefined ? undefined : usedName(steps.at(-1));
		const preferred = name === undefined ? undefined : discover?.uses(name);
		const site = nearestSites(finding, steps, preferred).at(read);
		return site === undefined ? undefined : around(site);
	},
};

function discoveredName(finding: Finding, discover: Discovery, step: CompletedStep | undefined): string | undefined {
	const names = (step?.result.evidence ?? []).flatMap((hit) => {
		const name = discover.assignment.exec(hit.text.split('\n')[0] ?? '')?.[1];
		return name === undefined ? [] : [{ name, closeness: sharedDirectories(hit.file, finding.file) }];
	});
	// Array.prototype.sort is stable, so equal closeness keeps result order.
	return names.sort((a, b) => b.closeness - a.closeness).at(0)?.name;
}

function usedName(step: CompletedStep | undefined): string | undefined {
	const request = step?.request;
	return request?.kind === 'search' ? /^([A-Za-z_]\w*)\.$/.exec(request.query)?.[1] : undefined;
}

// Prefer the finding's package, then the most relevant uses within it.
function nearestSites(finding: Finding, steps: readonly CompletedStep[], preferred?: RegExp): EvidenceReference[] {
	const shown = evidenceOf(steps.filter((s) => s.request.kind !== 'search'));
	const hits = steps.filter((s) => s.request.kind === 'search').flatMap((s) => s.result.evidence);
	const closeness = (file: string) => sharedDirectories(file, finding.file);
	const rank = (hit: EvidenceSpan) => (preferred?.test(hit.text.split('\n')[0] ?? '') ? 0 : 1);
	const sites: EvidenceReference[] = [];
	// Array.prototype.sort is stable, so equal ranks keep result order.
	const ordered = hits.sort((a, b) => closeness(b.file) - closeness(a.file) || rank(a) - rank(b));
	for (const hit of ordered) {
		if (!sites.some((s) => s.file === hit.file) && !covers(shown, hit)) {
			sites.push({ file: hit.file, startLine: hit.startLine, endLine: hit.endLine });
		}
	}
	return sites;
}

// ---- Shared helpers -----------------------------------------------------

const DEF_LINE = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/;
const CLASS_LINE = /^\s*class\s/;

const scopeOf = (finding: Finding): StepRequest => ({
	kind: 'enclosingScope',
	file: finding.file,
	line: finding.range.start.line,
});

const windowAround = (span: EvidenceReference): EvidenceReference => ({
	file: span.file,
	startLine: Math.max(1, span.startLine - CONTEXT_LINES),
	endLine: span.endLine + CONTEXT_LINES,
});

const around = (span: EvidenceReference): StepRequest => ({ kind: 'readRange', ...windowAround(span) });

function lineAt(spans: readonly EvidenceSpan[], file: string, line: number): string | undefined {
	const span = spans.find((s) => s.file === file && s.startLine <= line && line <= s.endLine);
	return span?.text.split('\n')[line - span.startLine];
}

const covers = (spans: readonly EvidenceSpan[], site: EvidenceReference): boolean =>
	spans.some((s) => s.file === site.file && s.startLine <= site.startLine && site.endLine <= s.endLine);

const evidenceOf = (steps: readonly CompletedStep[]): EvidenceSpan[] => steps.flatMap((s) => s.result.evidence);

// Reserve room for optional steps within the screening budget.
const RECIPE_CALLS = SCREENING_BUDGET.maxToolCalls;

// ---- Project documentation (shared) -------------------------------------

const DOC_GLOB = '**/{README,Readme,readme}*';
// Include policy sections that follow the initial usage notes.
const DOC_LINES = 64;
const DOC_CALLS = 2;

// Returns the next documentation request or the index after the documentation steps.
function projectDocs(finding: Finding, done: readonly CompletedStep[], from: number): StepRequest | number {
	const listing = done.at(from);
	if (listing === undefined) {
		return { kind: 'listFiles', glob: DOC_GLOB };
	}
	const doc = nearestDoc(finding, listedFiles(DOC_GLOB, listing.result));
	if (doc === undefined) {
		return from + 1;
	}
	if (done.length === from + 1) {
		return { kind: 'readRange', file: doc, startLine: 1, endLine: DOC_LINES };
	}
	return from + 2;
}

// Prefer the deepest ancestor README inside the workspace. Shorter names
// win ties so README.md comes before README.old.md.
function nearestDoc(finding: Finding, names: readonly string[]): string | undefined {
	const root = path.posix.normalize(slashed(finding.workspaceFolder)).replace(/(?<=.)\/+$/, '');
	const absolute = (name: string) => {
		const forward = slashed(name);
		return path.posix.normalize(/^(?:[A-Za-z]:)?\//.test(forward) ? forward : `${root}/${forward}`);
	};
	const within = (folder: string, file: string) =>
		folder === '/' ? file.startsWith('/') : file.startsWith(`${folder}/`);
	const file = absolute(finding.file);
	const folderOf = (name: string) => path.posix.dirname(absolute(name));
	const contains = (folder: string) => (folder === root || within(root, folder)) && within(folder, file);
	return names
		.filter((name) => contains(folderOf(name)))
		.sort((a, b) => folderOf(b).length - folderOf(a).length || a.length - b.length)
		.at(0);
}

const slashed = (file: string) => file.replace(/\\/g, '/');

function sharedDirectories(a: string, b: string): number {
	const left = slashed(a).split('/').slice(0, -1);
	const right = slashed(b).split('/').slice(0, -1);
	let shared = 0;
	while (shared < left.length && left[shared] === right[shared]) {
		shared += 1;
	}
	return shared;
}

// ---- helpers: what does this function lean on? --------------------------

const COMPLEXITY_HELPERS = 2;

const NOT_HELPERS = new Set([
	'abs',
	'all',
	'any',
	'bool',
	'bytes',
	'callable',
	'dict',
	'divmod',
	'enumerate',
	'filter',
	'float',
	'format',
	'frozenset',
	'getattr',
	'hasattr',
	'hash',
	'id',
	'int',
	'isinstance',
	'issubclass',
	'iter',
	'len',
	'list',
	'map',
	'max',
	'min',
	'next',
	'object',
	'open',
	'ord',
	'chr',
	'print',
	'range',
	'repr',
	'reversed',
	'round',
	'set',
	'setattr',
	'slice',
	'sorted',
	'str',
	'sum',
	'super',
	'tuple',
	'type',
	'vars',
	'zip',
	'and',
	'or',
	'not',
	'if',
	'elif',
	'while',
	'for',
	'in',
	'is',
	'return',
	'yield',
	'await',
	'assert',
	'del',
	'except',
	'lambda',
	'with',
	'raise',
	'from',
	'import',
	'as',
	'match',
	'case',
]);

// Gather helper definitions for side effects that constrain a refactoring.
// Read the project contract too when the tool budget allows it.
export const HELPERS_RECIPE: ContextRecipe = {
	id: 'ruff/helpers',
	version: 5,
	next(finding, done): StepRequest | undefined {
		const scope = done.at(0);
		if (scope === undefined) {
			return scopeOf(finding);
		}
		const helpers = helperCalls(scope.result.evidence);
		let at = 1;
		// Once a definition lookup failed, later helpers go straight to the
		// search, which keeps the recipe within six calls.
		let lookupFailed = false;
		for (const helper of helpers) {
			let found: ToolResult | undefined;
			if (!lookupFailed) {
				const definition = done.at(at);
				if (definition === undefined) {
					return { kind: 'definition', ...helper };
				}
				at += 1;
				found = definition.result;
				lookupFailed = found.status !== 'ok' && found.status !== 'outOfScope';
			}
			if (found === undefined || lookupFailed) {
				const search = done.at(at);
				if (search === undefined) {
					return { kind: 'search', query: `def ${helper.symbol}(` };
				}
				at += 1;
				found = search.result;
			}
			const target = found.evidence.at(0);
			const needsScope =
				found.status === 'ok' &&
				target !== undefined &&
				target.startLine === target.endLine &&
				!covers(evidenceOf(done.slice(0, at - 1)), target);
			if (needsScope) {
				if (done.length === at) {
					return { kind: 'enclosingScope', file: target.file, line: target.startLine };
				}
				at += 1;
			}
		}
		if (at + DOC_CALLS > RECIPE_CALLS) {
			return undefined;
		}
		const docs = projectDocs(finding, done, at);
		return typeof docs === 'number' ? undefined : docs;
	},
};

// Look up direct calls to names defined outside the shown scope.
function helperCalls(spans: readonly EvidenceSpan[]): { file: string; line: number; symbol: string }[] {
	const calls: { file: string; line: number; symbol: string }[] = [];
	const local = new Set<string>();
	for (const span of spans) {
		for (const text of span.text.split('\n')) {
			const def = DEF_LINE.exec(text)?.[1];
			if (def !== undefined) {
				local.add(def);
			}
		}
	}
	for (const span of spans) {
		span.text.split('\n').forEach((text, index) => {
			if (DEF_LINE.test(text) || CLASS_LINE.test(text)) {
				return;
			}
			// Strings first, so a '#' inside one isn't taken for a comment.
			const code = text.replace(STRING_LITERAL, '""').replace(/#.*$/, '');
			for (const match of code.matchAll(/(?<![\w.])([A-Za-z_]\w*)\s*\(/g)) {
				const symbol = match[1];
				const known = calls.some((c) => c.symbol === symbol);
				if (!known && !local.has(symbol) && !NOT_HELPERS.has(symbol)) {
					calls.push({ file: span.file, line: span.startLine + index, symbol });
				}
			}
		});
	}
	return calls.slice(0, COMPLEXITY_HELPERS);
}

// ---- The rule map -------------------------------------------------------

interface RuleRecipe {
	readonly recipe: ContextRecipe;
	// Conventions recipe only: literal project-wide searches for what the
	// project already does instead.
	readonly search?: readonly string[];
	// Conventions recipe only: how to find the name the project gives what it
	// already uses, and then that name's uses (see Discovery).
	readonly discover?: Discovery;
}

// Discover the local name for a convention, then search for its uses.
interface Discovery {
	readonly query: string;
	// A line that names the thing: group 1 is the name.
	readonly assignment: RegExp;
	// The name to search for when no line names it.
	readonly fallback: string;
	// The uses to read around first.
	readonly uses: (name: string) => RegExp;
}

// Discover the logger name from getLogger assignments. Calls such as
// log.info show the reporting convention better than configuration calls.
const LOGGER: Discovery = {
	query: 'getLogger',
	assignment: /^\s*([A-Za-z_]\w*)\s*(?::[^=]*)?=\s*(?:logging\s*\.\s*)?getLogger\s*\(/,
	fallback: 'logger',
	uses: (name) => new RegExp(`(?<![\\w.])${name}\\.(?:debug|info|warning|warn|error|exception|critical|log)\\s*\\(`),
};

// FBT001 needs call-site evidence to tell whether bare booleans are confusing.
const RULES: Readonly<Partial<Record<string, RuleRecipe>>> = {
	PLR2004: { recipe: LOCAL_RECIPE },
	E722: { recipe: LOCAL_RECIPE },
	BLE001: { recipe: LOCAL_RECIPE },
	B006: { recipe: LOCAL_RECIPE },
	FBT001: { recipe: CALLERS_RECIPE },
	PLR6301: { recipe: CALLERS_RECIPE },
	ARG001: { recipe: CALLERS_RECIPE },
	ARG002: { recipe: CALLERS_RECIPE },
	PLR0913: { recipe: CALLERS_RECIPE },
	T201: { recipe: CONVENTIONS_RECIPE, discover: LOGGER },
	PLW0603: { recipe: CONVENTIONS_RECIPE, search: ['global ', 'config.', 'settings.'] },
	C901: { recipe: HELPERS_RECIPE },
	PLR0911: { recipe: HELPERS_RECIPE },
	PLR0912: { recipe: HELPERS_RECIPE },
	PLR0915: { recipe: HELPERS_RECIPE },
};

export const ruffRecipes: RecipeSource = {
	recipeFor: (smellType) => RULES[smellType]?.recipe ?? LOCAL_RECIPE,
};
