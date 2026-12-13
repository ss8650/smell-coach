// The Reek adapter was ported from reek-viewer's src/reek/.
import { readdir } from 'node:fs/promises';
import * as path from 'node:path';
import * as z from 'zod';
import {
	AnalyzerError,
	type AnalysisRequest,
	type AnalyzerAdapter,
	type Finding,
	type FindingComparison,
	type RawAnalysis,
	type SmellDocumentation,
	type SmellType,
	type SyntaxErrorReport,
	type TranslatedAnalysis,
} from '../domain';
import type { SnapshotService } from '../domain/snapshot';
import { compareFindingGroups } from '../ruff/recognise';
import { runProcess, type ProcessResult } from '../process';
import { SourceSnapshots } from '../snapshots';

export const REEK_ID = 'reek';
export const REEK_NAME = 'Reek';
export const REEK_TIMEOUT_MS = 60_000;

const SKIPPED_DIRECTORIES = new Set(['.git', 'vendor', '.bundle', 'node_modules', 'tmp', 'log', 'coverage']);

export interface ReekRawAnalysis extends RawAnalysis {
	readonly analysedFiles: readonly string[];
}

// Loose, so a finding's native record keeps every field Reek reported.
const reekOutput = z.array(
	z.looseObject({
		source: z.string(),
		lines: z.array(z.int().positive()).min(1),
		context: z.string(),
		message: z.string(),
		smell_type: z.string(),
	}),
);

type ReekEntry = z.infer<typeof reekOutput>[number];

const reekDocumentationOutput = z.object({ version: z.string(), text: z.string().regex(/\S/) });

export const reekFailed = (detail: string): AnalyzerError =>
	new AnalyzerError('analyzerFailed', `Reek failed: ${detail}`);

// On Windows, `ruby -S` finds the Bundler script without launching a .bat file.
export const bundleCommand = (
	args: readonly string[],
	platform: NodeJS.Platform = process.platform,
): [executable: string, args: string[]] =>
	platform === 'win32' ? ['ruby', ['-S', 'bundle', 'exec', ...args]] : ['bundle', ['exec', ...args]];

// `bundle exec <args>` from the folder, so the project's Gemfile decides the Reek version.
export async function bundleExec(folder: string, args: readonly string[]): Promise<ProcessResult> {
	try {
		return await runProcess(...bundleCommand(args), { cwd: folder, timeoutMs: REEK_TIMEOUT_MS });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'EACCES') {
			throw new AnalyzerError(
				'analyzerMissing',
				"Bundler isn't installed. Install Ruby and Bundler, then run bundle install.",
			);
		}
		throw reekFailed((error as Error).message);
	}
}

export async function reekVersion(folder: string): Promise<string> {
	const result = await bundleExec(folder, ['reek', '--version']);
	const match = /reek\s+(\S+)/.exec(result.stdout);
	if (result.exitCode !== 0 || !match) {
		throw new AnalyzerError(
			'analyzerMissing',
			`Reek isn't available in this project. Add it with bundle add reek. ${result.stderr.trim()}`.trim(),
		);
	}
	return match[1];
}

// "FeatureEnvy" -> "feature-envy", to match how Ruff names read.
const readableName = (smellType: string) => smellType.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

export const reekSmellType = (code: string): SmellType => ({
	analyzer: REEK_ID,
	analyzerName: REEK_NAME,
	code,
	name: readableName(code),
	fixability: 'never',
	suggestions: 'notEvaluated',
});

// Reek's own syntax-error banner names the file: "Source 'lib/x.rb' cannot be processed".
function syntaxErrorsIn(folder: string, stderr: string): SyntaxErrorReport[] {
	const errors: SyntaxErrorReport[] = [];
	for (const match of stderr.matchAll(/Source '([^']+)' cannot be processed by Reek/g)) {
		const detail = /#<Parser::SyntaxError: ([^>]+)>/.exec(stderr.slice(match.index))?.[1] ?? 'syntax error';
		errors.push({ file: path.resolve(folder, match[1]), line: 1, message: detail });
	}
	return errors;
}

export function translateReek(raw: ReekRawAnalysis): TranslatedAnalysis {
	// Reek exits 0 when clean and 2 when it reports smells; anything else is a failure.
	if (raw.exitCode !== 0 && raw.exitCode !== 2) {
		throw reekFailed(raw.stderr.trim() || `it exited with status ${raw.exitCode}.`);
	}
	let output: unknown;
	try {
		output = JSON.parse(raw.stdout || '[]');
	} catch {
		throw reekFailed("couldn't read its output: expected a JSON array.");
	}
	const { data: entries } = reekOutput.safeParse(output);
	if (entries === undefined) {
		throw reekFailed("couldn't read its output: expected entries with source, lines, context, message and smell_type.");
	}
	const folder = raw.request.workspaceFolder;
	const syntaxErrors = syntaxErrorsIn(folder, raw.stderr);
	const seen = new Map<string, number>();
	const findings: Finding[] = entries.map((entry) => {
		const file = path.resolve(folder, entry.source);
		const line = Math.min(...entry.lines);
		const key = JSON.stringify([file, entry.smell_type, entry.context, line]);
		const ordinal = seen.get(key) ?? 0;
		seen.set(key, ordinal + 1);
		const others = entry.lines.filter((other) => other !== line);
		return {
			id: `reek:${key}:${ordinal}`,
			smellType: reekSmellType(entry.smell_type),
			// Reek's message reads after its context: "Foo#bar has no descriptive comment".
			message: `${entry.context} ${entry.message}${others.length ? ` (also lines ${others.join(', ')})` : ''}`,
			file,
			workspaceFolder: folder,
			// Reek reports whole lines only: cover the first one.
			range: { start: { line, column: 1 }, end: { line: line + 1, column: 1 } },
			analyzerFix: 'none',
			native: structuredClone(entry),
		};
	});
	return {
		findings,
		syntaxErrors,
		skippedSmellTypes: [],
		analysedFiles: [...new Set([...raw.analysedFiles, ...findings.map((f) => f.file)])],
	};
}

// Numbers in Reek's messages change with the code ("calls 'x' 2 times").
const withoutNumbers = (text: string) => text.replace(/\d+/g, '#');
const native = (finding: Finding) => finding.native as unknown as ReekEntry | undefined;
export const reekKey = (finding: Finding): string =>
	JSON.stringify([
		finding.file,
		finding.smellType.code,
		native(finding)?.context ?? '',
		withoutNumbers(native(finding)?.message ?? finding.message),
	]);

export function compareReekFindings(
	selected: Finding,
	before: readonly Finding[],
	after: readonly Finding[],
): FindingComparison {
	const remaining = new Map<string, number>();
	for (const finding of before) remaining.set(reekKey(finding), (remaining.get(reekKey(finding)) ?? 0) + 1);
	const introduced: Finding[] = [];
	const retained: Finding[] = [];
	for (const finding of after) {
		const count = remaining.get(reekKey(finding)) ?? 0;
		if (count > 0) {
			retained.push(finding);
			remaining.set(reekKey(finding), count - 1);
		} else introduced.push(finding);
	}
	return { selected: compareFindingGroups(reekKey, selected, before, after), introduced, retained };
}

// Ruby files under the folder, skipping vendored gems and tool folders.
async function rubyFiles(folder: string, directory = folder): Promise<string[]> {
	const entries = await readdir(directory, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const full = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.'))
				files.push(...(await rubyFiles(folder, full)));
		} else if (entry.isFile() && entry.name.endsWith('.rb')) files.push(full);
	}
	return files;
}

// Reads the smell description from the project's installed Reek gem, as reek-viewer did.
const DOCS_SCRIPT =
	'require "yaml"; require "json"; spec = Gem.loaded_specs.fetch("reek"); ' +
	'entry = YAML.safe_load_file(File.join(spec.gem_dir, "lib/reek/code_climate/code_climate_configuration.yml"))[ARGV.fetch(0)]; ' +
	'puts JSON.generate({ version: spec.version.to_s, text: entry && entry.fetch("content").strip })';

async function reekDocumentation(folder: string, smellType: string): Promise<SmellDocumentation> {
	const result = await bundleExec(folder, ['ruby', '-e', DOCS_SCRIPT, smellType]);
	let output: unknown;
	try {
		output = JSON.parse(result.stdout);
	} catch {
		throw reekFailed(result.stderr.trim() || "couldn't read the installed gem's documentation.");
	}
	const { data } = reekDocumentationOutput.safeParse(output);
	if (data === undefined) {
		throw new AnalyzerError('analyzerFailed', `Reek has no documentation for ${smellType}.`);
	}
	return { analyzer: REEK_ID, analyzerName: REEK_NAME, analyzerVersion: data.version, smellType, markdown: data.text };
}

export function createReekAdapter(snapshots: SnapshotService = new SourceSnapshots()): AnalyzerAdapter {
	return {
		id: REEK_ID,
		name: REEK_NAME,
		languages: ['ruby'],
		recipeFor: () => undefined,
		compareFindings: compareReekFindings,
		// Reek's smell types aren't listed up front; findings carry their own.
		smellTypes: () => [],

		async run(request: AnalysisRequest): Promise<ReekRawAnalysis> {
			const folder = request.workspaceFolder;
			const analyzerVersion = await reekVersion(folder);
			const discovered = await rubyFiles(folder);
			const analysedFiles =
				request.target.kind === 'folder'
					? discovered
					: request.target.files.map((file) => path.resolve(folder, file)).filter((file) => discovered.includes(file));
			const base = { request, analyzerVersion, smellTypes: [], analysedFiles };
			if (analysedFiles.length === 0) return { ...base, stdout: '[]', stderr: '', exitCode: 0 };
			let savedSnapshots;
			try {
				savedSnapshots = await snapshots.capture(analysedFiles);
			} catch {
				throw reekFailed('saved sources changed or could not be read before analysis. Rescan.');
			}
			const result = await bundleExec(folder, [
				'reek',
				'--format',
				'json',
				'--',
				...analysedFiles.map((file) => path.relative(folder, file)),
			]);
			if (!(await snapshots.isCurrent(savedSnapshots)))
				throw reekFailed('saved sources changed during analysis. Rescan.');
			return { ...base, savedSnapshots, ...result };
		},

		translate: (raw) => translateReek(raw as ReekRawAnalysis),
		documentation: reekDocumentation,
		recognise: (selected, before, after) => compareFindingGroups(reekKey, selected, before, after),
	};
}
