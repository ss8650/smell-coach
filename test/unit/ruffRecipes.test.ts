import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { Finding } from '../../src/domain';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';
import {
	listedFiles,
	listFilesSummary,
	SCREENING_BUDGET,
	type CompletedStep,
	type ContextRecipe,
	type EvidenceSpan,
	type StepRequest,
	type ToolResult,
} from '../../src/pipeline';
import { memoryTools } from '../../src/pipeline/testing/memory';
import { CALLERS_RECIPE, CONVENTIONS_RECIPE, HELPERS_RECIPE, LOCAL_RECIPE, ruffRecipes } from '../../src/ruff/recipes';

// Cases after the development fixtures P1, P3, C1, C2 and T1-T4, without their rubrics.
const folder = path.resolve('/work/project');
// The recipes' README listing.
const DOC_GLOB = '**/{README,Readme,readme}*';
const at = (name: string) => path.join(folder, name);
const lines = (...text: string[]) => [...text, ''].join('\n');

const P1 = {
	[at('report.py')]: lines('class Report:', '    def magnitude(self, value):', '        return abs(value)'),
	[at('consumer_a.py')]: lines(
		'from report import Report',
		'',
		'def first(value):',
		'    return Report().magnitude(value)',
	),
	[at('consumer_b.py')]: lines(
		'from report import Report',
		'',
		'def second(value):',
		'    return Report().magnitude(value) + 1',
	),
};

const P3 = {
	[at('plugin.py')]: lines('class Plugin:', '    def invoke(self, value):', '        return value + 1'),
	[at('registry.py')]: lines(
		'from plugin import Plugin',
		'',
		'def run(value):',
		'    return getattr(Plugin(), "invoke")(value)',
	),
	[at('README.md')]: lines('Plugins expose instance method invoke(value).'),
};

// Methods with no blank line between them: just above `scale` is the end of
// `magnitude`, not the class.
const P1_PACKED = {
	[at('report.py')]: lines(
		'class Report:',
		'    def magnitude(self, value):',
		'        return abs(value)',
		'    def scale(self, value):',
		'        return value * 2',
	),
};

const C1 = {
	[at('choose.py')]: lines(
		'def choose(value):',
		'    if value < 0:',
		'        return "negative"',
		'    if value == 0:',
		'        return "zero"',
		'    return "large"',
	),
};

const C2 = {
	[at('process.py')]: lines(
		'from state import observe',
		'',
		'def process(value):',
		'    # len(value) is never needed here',
		'    if observe(value) < 0:',
		'        log("neg(ative)")',
		'        return "negative"',
		'    if observe(value) == 0:',
		'        return "zero"',
		'    return str(value).upper()',
	),
	[at('state.py')]: lines('events = []', '', 'def observe(value):', '    events.append(value)', '    return value'),
	[at('logs.py')]: lines('def log(message):', '    print(message)'),
};

// The ordering is stated past the README's first 40 lines.
const C1_ORDERED = {
	...C1,
	[at('README.md')]: lines(
		'# Choose',
		...Array.from({ length: 48 }, () => 'Usage notes.'),
		'Classification is ordered: negative, zero, otherwise large.',
	),
};

// Competing loggers in two packages; the other package's comes first.
const T3 = {
	[at('payments/events.py')]: lines('import logging', 'audit = logging.getLogger("payments.audit")'),
	[at('orders/service.py')]: lines('def dispatch(value):', '    print("dispatch", value)', '    return value'),
	[at('orders/events.py')]: lines('import logging', 'logger = logging.getLogger("orders")'),
	[at('orders/worker.py')]: lines(
		'from orders.events import logger',
		'',
		'def report(value):',
		'    logger.debug(value)',
	),
	[at('README.md')]: lines('orders uses orders.events.logger for diagnostics.'),
};

// A shared logger named `log`, configured where it is made and used in
// another module.
const L1 = {
	[at('shop/logging_setup.py')]: lines(
		'import logging',
		'',
		'log = logging.getLogger("shop")',
		'',
		'def configure():',
		'    log.setLevel(logging.INFO)',
	),
	[at('shop/orders.py')]: lines('def pack(order):', '    print("packing", order)', '    return order'),
	[at('shop/storage.py')]: lines(
		'from shop.logging_setup import log',
		'',
		'def save(order):',
		'    log.info("saved %s", order)',
	),
};

// A method a subclass overrides, with search hits in an unhelpful order: a
// README mention and an import first, then two nearby calls, then the override.
const P4 = {
	[at('README.md')]: lines('Carriers implement accept(order).'),
	[at('desk.py')]: lines(
		'from carriers import Carrier, accept_all',
		'',
		'def check(order):',
		'    return Carrier().accept(order)',
		'',
		'def check_all(orders):',
		'    return [Carrier().accept(o) for o in orders]',
	),
	[at('carriers.py')]: lines(
		'class Carrier:',
		'    def accept(self, order):',
		'        return True',
		'',
		'',
		'class Regional(Carrier):',
		'    def __init__(self, prefixes):',
		'        self.prefixes = prefixes',
		'',
		'    def accept(self, order):',
		'        return order.startswith(self.prefixes)',
	),
};

// An unused argument in a signature split over lines, and its caller.
const A1 = {
	[at('pricing.py')]: lines('def total(', '    items,', '    discount,', '):', '    return sum(items)'),
	[at('cart.py')]: lines('from pricing import total', '', 'def checkout(items):', '    return total(items, 0)'),
};

// A module-level global set in a function, and a settings object used elsewhere.
const G1 = {
	[at('cache.py')]: lines('_cache = None', '', 'def reset():', '    global _cache', '    _cache = {}'),
	[at('settings.py')]: lines('class Settings:', '    timeout = 5', '', 'settings = Settings()'),
	[at('app.py')]: lines('from settings import settings', '', 'def run():', '    return settings.timeout'),
};

function finding(smellType: Finding['smellType'], file: string, line: number, message: string): Finding {
	return {
		id: 'f',
		smellType,
		message,
		file,
		workspaceFolder: folder,
		range: { start: { line, column: 9 }, end: { line, column: 18 } },
		analyzerFix: 'none',
	};
}

const noSelfUse = (file: string, line: number, name: string) =>
	finding(
		SAMPLE_SMELL_TYPES.PLR6301,
		file,
		line,
		`Method \`${name}\` could be a function, class method, or static method`,
	);
const complex = (file: string, line: number, name: string) =>
	finding(SAMPLE_SMELL_TYPES.C901, file, line, `\`${name}\` is too complex (11 > 10)`);
const rule = (code: string, name: string): Finding['smellType'] => ({ ...SAMPLE_SMELL_TYPES.PLR5501, code, name });

const ok = (evidence: EvidenceSpan[], completeness: ToolResult['completeness'] = 'complete'): ToolResult => ({
	status: evidence.length ? 'ok' : 'empty',
	completeness,
	truncated: false,
	summary: `${evidence.length} result(s)`,
	evidence,
});
const hit = (file: string, line: number, text = ''): EvidenceSpan => ({ file, startLine: line, endLine: line, text });
const noProvider: ToolResult = {
	status: 'noProvider',
	completeness: 'unknown',
	truncated: false,
	summary: 'No language provider',
	evidence: [],
};

// The innermost def or class around a line (or, with scope 'class', the
// innermost class), as a language server reports it. The default in-memory
// surface only knows top-level scopes.
function innermostScope(files: Readonly<Record<string, string>>) {
	return (request: StepRequest): ToolResult => {
		if (request.kind !== 'enclosingScope') {
			return noProvider;
		}
		const text = (files[request.file] ?? '').split('\n');
		const indent = (s: string) => s.length - s.trimStart().length;
		const headerLine = request.scope === 'class' ? /^\s*class\s/ : /^\s*(def|class)\s/;
		for (let start = request.line; start >= 1; start -= 1) {
			const header = text[start - 1] ?? '';
			if (!headerLine.test(header)) {
				continue;
			}
			let end = start;
			while (end < text.length && (text[end] === '' || indent(text[end] ?? '') > indent(header))) {
				end += 1;
			}
			while (end > start && text[end - 1] === '') {
				end -= 1;
			}
			if (end >= request.line) {
				return ok([
					{ file: request.file, startLine: start, endLine: end, text: text.slice(start - 1, end).join('\n') },
				]);
			}
		}
		return noProvider;
	};
}

// Runs a recipe alone against a tool surface, within the screening budget;
// the steps it completed are left in `done`.
async function drive(
	recipe: ContextRecipe,
	target: Finding,
	tools: ReturnType<typeof memoryTools>,
	done: CompletedStep[] = [],
) {
	for (let request = recipe.next(target, done); request !== undefined; request = recipe.next(target, done)) {
		assert.ok(done.length < SCREENING_BUDGET.maxToolCalls, 'the recipe exceeds the screening budget');
		done.push({ origin: 'recipe', request, result: await tools.run(request, new AbortController().signal) });
	}
	return tools.calls;
}

suite('ruff recipes', () => {
	test('the rule map gives each listed rule its recipe, and any other rule the local one', () => {
		const expected: [ContextRecipe, string[]][] = [
			[LOCAL_RECIPE, ['PLR2004', 'E722', 'BLE001', 'B006', 'PLR5501']],
			[CALLERS_RECIPE, ['PLR6301', 'ARG001', 'ARG002', 'PLR0913', 'FBT001']],
			[CONVENTIONS_RECIPE, ['T201', 'PLW0603']],
			[HELPERS_RECIPE, ['C901', 'PLR0911', 'PLR0912', 'PLR0915']],
		];
		for (const [recipe, codes] of expected) {
			for (const code of codes) {
				assert.equal(ruffRecipes.recipeFor(code)?.id, recipe.id, code);
				assert.equal(ruffRecipes.suggestionWithheld?.(code), undefined, code);
			}
		}
	});

	test('local reads the enclosing function alone', async () => {
		const choose = at('choose.py');
		const bare = finding(rule('E722', 'bare-except'), choose, 2, 'Do not use bare `except`');
		assert.deepEqual(await drive(LOCAL_RECIPE, bare, memoryTools(C1)), [
			{ kind: 'enclosingScope', file: choose, line: 2 },
		]);
	});

	test('callers reads the function, its class and its callers, searching when references are incomplete', async () => {
		// A method: the class, complete references, two call sites read.
		const report = at('report.py');
		const callers = () => ok([hit(report, 2), hit(at('consumer_a.py'), 4), hit(at('consumer_b.py'), 4)]);
		const methodTools = memoryTools(P1, { enclosingScope: innermostScope(P1), references: callers });
		assert.deepEqual(await drive(CALLERS_RECIPE, noSelfUse(report, 2, 'magnitude'), methodTools), [
			{ kind: 'enclosingScope', file: report, line: 2 },
			{ kind: 'enclosingScope', file: report, line: 2, scope: 'class' },
			{ kind: 'references', file: report, line: 2, symbol: 'magnitude' },
			{ kind: 'readRange', file: at('consumer_a.py'), startLine: 1, endLine: 7 },
			{ kind: 'readRange', file: at('consumer_b.py'), startLine: 1, endLine: 7 },
		]);

		// Empty references are not proof of no callers: a text search finds the dynamic one.
		const plugin = at('plugin.py');
		const unknownTools = memoryTools(P3, { enclosingScope: innermostScope(P3), references: () => ok([], 'unknown') });
		assert.deepEqual(await drive(CALLERS_RECIPE, noSelfUse(plugin, 2, 'invoke'), unknownTools), [
			{ kind: 'enclosingScope', file: plugin, line: 2 },
			{ kind: 'enclosingScope', file: plugin, line: 2, scope: 'class' },
			{ kind: 'references', file: plugin, line: 2, symbol: 'invoke' },
			{ kind: 'search', query: 'invoke' },
			{ kind: 'readRange', file: at('registry.py'), startLine: 1, endLine: 7 },
			{ kind: 'readRange', file: at('README.md'), startLine: 1, endLine: 4 },
		]);

		// Uses in code before imports and prose; an overlapping window is
		// skipped, and the override is read with its class.
		const carriers = at('carriers.py');
		const rankedTools = memoryTools(P4, { enclosingScope: innermostScope(P4), references: () => ok([], 'unknown') });
		assert.deepEqual(await drive(CALLERS_RECIPE, noSelfUse(carriers, 2, 'accept'), rankedTools), [
			{ kind: 'enclosingScope', file: carriers, line: 2 },
			{ kind: 'enclosingScope', file: carriers, line: 2, scope: 'class' },
			{ kind: 'references', file: carriers, line: 2, symbol: 'accept' },
			{ kind: 'search', query: 'accept' },
			{ kind: 'readRange', file: at('desk.py'), startLine: 1, endLine: 7 },
			{ kind: 'enclosingScope', file: carriers, line: 10, scope: 'class' },
		]);

		// An argument finding with no scope provider: the lines above find the
		// def, and the references are the function's, not the argument's.
		const pricing = at('pricing.py');
		const argTools = memoryTools(A1, {
			enclosingScope: () => noProvider,
			references: () => ok([hit(at('cart.py'), 4)]),
		});
		const unused = finding(
			rule('ARG001', 'unused-function-argument'),
			pricing,
			3,
			'Unused function argument: `discount`',
		);
		assert.deepEqual(await drive(CALLERS_RECIPE, unused, argTools), [
			{ kind: 'enclosingScope', file: pricing, line: 3 },
			{ kind: 'readRange', file: pricing, startLine: 1, endLine: 3 },
			{ kind: 'references', file: pricing, line: 1, symbol: 'total' },
			{ kind: 'readRange', file: at('cart.py'), startLine: 1, endLine: 7 },
		]);
	});

	test("conventions reads the nearest README, then runs the rule's searches and reads the nearest sites", async () => {
		// T201: the package's own README wins over the project's and a longer
		// name; the nearest logger's name is searched for; one read left, a
		// logging call in orders/ rather than payments/.
		const service = at('orders/service.py');
		const readmes = {
			...T3,
			[at('orders/README.md')]: lines('orders: diagnostics go to orders.events.logger.'),
			[at('orders/README.old.md')]: lines('Superseded.'),
			[at('payments/README.md')]: lines('payments'),
		};
		const printed = finding(SAMPLE_SMELL_TYPES.T201, service, 2, '`print` found');
		assert.deepEqual(await drive(CONVENTIONS_RECIPE, printed, memoryTools(readmes)), [
			{ kind: 'enclosingScope', file: service, line: 2 },
			{ kind: 'listFiles', glob: DOC_GLOB },
			{ kind: 'readRange', file: at('orders/README.md'), startLine: 1, endLine: 64 },
			{ kind: 'search', query: 'getLogger' },
			{ kind: 'search', query: 'logger.' },
			{ kind: 'readRange', file: at('orders/worker.py'), startLine: 1, endLine: 7 },
		]);

		// A logger named `log`: its uses are searched for, and a logging call in
		// another module is read before the logger's own configuration.
		const orders = at('shop/orders.py');
		const shopPrint = finding(SAMPLE_SMELL_TYPES.T201, orders, 2, '`print` found');
		assert.deepEqual(await drive(CONVENTIONS_RECIPE, shopPrint, memoryTools(L1)), [
			{ kind: 'enclosingScope', file: orders, line: 2 },
			{ kind: 'listFiles', glob: DOC_GLOB },
			{ kind: 'search', query: 'getLogger' },
			{ kind: 'search', query: 'log.' },
			{ kind: 'readRange', file: at('shop/storage.py'), startLine: 1, endLine: 7 },
			{ kind: 'readRange', file: at('shop/logging_setup.py'), startLine: 1, endLine: 6 },
		]);

		// No logger made anywhere: the usual name.
		const choose = at('choose.py');
		const bare = finding(SAMPLE_SMELL_TYPES.T201, choose, 2, '`print` found');
		assert.deepEqual((await drive(CONVENTIONS_RECIPE, bare, memoryTools(C1))).slice(2), [
			{ kind: 'search', query: 'getLogger' },
			{ kind: 'search', query: 'logger.' },
		]);

		// PLW0603: other searches from the map; the global the scope already
		// shows is not read again, and no README is an ancestor.
		const cache = at('cache.py');
		const global = finding(
			rule('PLW0603', 'global-statement'),
			cache,
			4,
			'Using the global statement to update `_cache` is discouraged',
		);
		const files = {
			...G1,
			[at('payments/README.md')]: lines('payments'),
			[path.join(path.dirname(folder), 'README.md')]: lines('outside'),
		};
		assert.deepEqual(await drive(CONVENTIONS_RECIPE, global, memoryTools(files)), [
			{ kind: 'enclosingScope', file: cache, line: 4 },
			{ kind: 'listFiles', glob: DOC_GLOB },
			{ kind: 'search', query: 'global ' },
			{ kind: 'search', query: 'config.' },
			{ kind: 'search', query: 'settings.' },
			{ kind: 'readRange', file: at('app.py'), startLine: 1, endLine: 7 },
		]);
	});

	test('helpers looks up the first two helpers called, falls back to a search, and reads docs when calls are left', async () => {
		const process = at('process.py');
		const state = at('state.py');
		const target = complex(process, 3, 'process');

		// With a definition provider: builtins, comments and strings skipped.
		const defTools = memoryTools(C2, {
			definition: (request) =>
				request.kind === 'definition' && request.symbol === 'observe'
					? ok([hit(state, 3, 'def observe(value):')])
					: ok([{ file: at('logs.py'), startLine: 1, endLine: 2, text: C2[at('logs.py')] ?? '' }]),
		});
		assert.deepEqual(await drive(HELPERS_RECIPE, target, defTools), [
			{ kind: 'enclosingScope', file: process, line: 3 },
			{ kind: 'definition', file: process, line: 5, symbol: 'observe' },
			{ kind: 'enclosingScope', file: state, line: 3 },
			// The definition already showed the whole helper, so no scope step.
			{ kind: 'definition', file: process, line: 6, symbol: 'log' },
			{ kind: 'listFiles', glob: DOC_GLOB },
		]);

		// Without one: a literal search for the def, and the helpers use all six calls.
		assert.deepEqual(await drive(HELPERS_RECIPE, target, memoryTools(C2)), [
			{ kind: 'enclosingScope', file: process, line: 3 },
			{ kind: 'definition', file: process, line: 5, symbol: 'observe' },
			{ kind: 'search', query: 'def observe(' },
			{ kind: 'enclosingScope', file: state, line: 3 },
			{ kind: 'search', query: 'def log(' },
			{ kind: 'enclosingScope', file: at('logs.py'), line: 1 },
		]);

		// No helpers: the README, which may state the order the branches
		// implement, read far enough to reach it.
		const choose = at('choose.py');
		const done: CompletedStep[] = [];
		assert.deepEqual(await drive(HELPERS_RECIPE, complex(choose, 1, 'choose'), memoryTools(C1_ORDERED), done), [
			{ kind: 'enclosingScope', file: choose, line: 1 },
			{ kind: 'listFiles', glob: DOC_GLOB },
			{ kind: 'readRange', file: at('README.md'), startLine: 1, endLine: 64 },
		]);
		assert.match(done.at(-1)?.result.evidence.at(0)?.text ?? '', /\nClassification is ordered/);
	});
});

suite('listFiles summary', () => {
	const glob = '**/README*';
	const listing = (summary: string): ToolResult => ({
		status: 'ok',
		completeness: 'complete',
		truncated: false,
		summary,
		evidence: [],
	});

	test('the names written are the names read back', () => {
		const names = ['README.md', 'docs/README.rst'];
		assert.deepEqual(listedFiles(glob, listing(listFilesSummary(glob, names, false, 30))), names);
		assert.deepEqual(listedFiles(glob, listing(listFilesSummary(glob, names, true, 2))), names);
	});

	test('no match, or a failed listing, lists nothing', () => {
		assert.deepEqual(listedFiles(glob, { ...listing(listFilesSummary(glob, [], false, 30)), status: 'empty' }), []);
		assert.deepEqual(listedFiles(glob, noProvider), []);
	});
});

suite('in-memory tools: enclosing class', () => {
	const report = at('report.py');
	const run = (files: Readonly<Record<string, string>>, file: string, line: number) =>
		memoryTools(files).run({ kind: 'enclosingScope', file, line, scope: 'class' }, new AbortController().signal);

	test('a method line gives the whole class, by indentation', async () => {
		const result = await run(P1_PACKED, report, 4);
		assert.equal(result.status, 'ok');
		assert.deepEqual(
			result.evidence.map((s) => [s.startLine, s.endLine]),
			[[1, 5]],
		);
	});

	test('a top-level function has no enclosing class', async () => {
		const result = await run(C1, at('choose.py'), 3);
		assert.equal(result.status, 'empty');
		assert.deepEqual(result.evidence, []);
	});
});
