// Syntax-error detection adapted from reek-viewer's analyzeWithConfiguration
// in src/ruff/cli.ts.
import * as path from 'node:path';
import * as z from 'zod';
import {
	AnalyzerError,
	type AnalyzerFix,
	type Finding,
	type RawAnalysis,
	type SkippedSmellType,
	type SmellType,
	type SyntaxErrorReport,
	type TranslatedAnalysis,
} from '../domain';
import { ruffFailed } from './cli';
import { DEMO_SMELL_TYPES, toSmellType } from './smellTypes';

// Optional metadata is unavailable in older recorded Ruff output.
export interface RuffRawAnalysis extends RawAnalysis {
	// The selected smell types with their names and static fixability.
	readonly smellTypeCatalog?: readonly SmellType[];
	readonly skippedSmellTypes?: readonly SkippedSmellType[];
	// Every file Ruff looked at (`ruff check --show-files`), with or without findings.
	readonly analysedFiles?: readonly string[];
}

export const PREVIEW_NOTE = 'Ruff preview mode was on because a selected smell type requires it.';

const ruffPosition = z.looseObject({ row: z.int().positive(), column: z.int().positive() });

// Loose, so a finding's native record keeps every field Ruff reported.
const ruffEntry = z.looseObject({
	code: z.string().nullable(),
	name: z.string().optional(),
	message: z.string(),
	filename: z.string(),
	location: ruffPosition,
	end_location: ruffPosition,
	fix: z.looseObject({ applicability: z.unknown().optional() }).nullish(),
});
const ruffOutput = z.array(ruffEntry);

type RuffEntry = z.infer<typeof ruffEntry>;

// A syntax error is an invalid-syntax entry: code null with that name in Ruff
// 0.17, code 'invalid-syntax' in some versions, a "SyntaxError:" message in older ones.
const isSyntaxError = (entry: RuffEntry): boolean =>
	entry.code === null ||
	entry.code === 'invalid-syntax' ||
	entry.name === 'invalid-syntax' ||
	entry.message.startsWith('SyntaxError');

// Display-only fixes count as no fix. Unknown applicability falls back to the
// smell type's static fixability.
export function analyzerFix(fix: RuffEntry['fix']): AnalyzerFix {
	if (fix === undefined || fix === null) {
		return 'none';
	}
	switch (fix.applicability) {
		case 'safe':
			return 'safe';
		case 'unsafe':
			return 'unsafe';
		case 'display-only':
		case 'displayonly':
		case 'display_only':
			return 'none';
		default:
			return 'unknown';
	}
}

function failure(raw: RawAnalysis): AnalyzerError | undefined {
	// Ruff exits with 1 when it reports something, 0 when clean and 2 on errors.
	if (raw.exitCode !== 0 && raw.exitCode !== 1) {
		return ruffFailed(raw.stderr.trim() || `it exited with status ${raw.exitCode}.`);
	}
	// A file Ruff couldn't read is only a warning on stderr, with exit code 0.
	if (raw.stderr.includes('Failed to lint')) {
		return ruffFailed(raw.stderr);
	}
	return undefined;
}

export function translateRuff(raw: RuffRawAnalysis): TranslatedAnalysis {
	const error = failure(raw);
	if (error) {
		throw error;
	}
	let output: unknown;
	try {
		output = JSON.parse(raw.stdout);
	} catch {
		throw ruffFailed("couldn't read its output: expected a JSON array.");
	}
	const { data: entries } = ruffOutput.safeParse(output);
	if (entries === undefined) {
		throw ruffFailed(
			"couldn't read its output: expected entries with code, message, filename, location and end_location.",
		);
	}

	const folder = raw.request.workspaceFolder;
	const fileOf = (entry: RuffEntry) => path.resolve(folder, entry.filename);
	const catalog = new Map<string, SmellType>(
		(raw.smellTypeCatalog ?? DEMO_SMELL_TYPES.map(toSmellType)).map((type) => [type.code, type]),
	);
	const selected = new Set(raw.smellTypes);

	// The first syntax error in each file; a file Ruff can't parse is reported,
	// never treated as clean, and its partial findings are dropped.
	const syntaxErrors = new Map<string, SyntaxErrorReport>();
	for (const entry of entries.filter(isSyntaxError)) {
		const file = fileOf(entry);
		const known = syntaxErrors.get(file);
		if (known === undefined || entry.location.row < known.line) {
			syntaxErrors.set(file, { file, line: entry.location.row, message: entry.message });
		}
	}

	const seen = new Map<string, number>();
	const findings: Finding[] = [];
	for (const entry of entries) {
		const code = entry.code;
		if (isSyntaxError(entry) || code === null || !selected.has(code) || syntaxErrors.has(fileOf(entry))) {
			continue;
		}
		const file = fileOf(entry);
		const smellType =
			catalog.get(code) ??
			toSmellType({ code, name: entry.name ?? code, fixability: 'never', suggestions: 'notEvaluated' });
		const key = JSON.stringify([file, code, entry.location.row, entry.location.column]);
		const ordinal = seen.get(key) ?? 0;
		seen.set(key, ordinal + 1);
		findings.push({
			id: `ruff:${key}:${ordinal}`,
			smellType,
			message: entry.message,
			file,
			workspaceFolder: folder,
			range: {
				start: { line: entry.location.row, column: entry.location.column },
				end: { line: entry.end_location.row, column: entry.end_location.column },
			},
			analyzerFix: analyzerFix(entry.fix),
			...(raw.analysisNote === undefined ? {} : { analysisNote: raw.analysisNote }),
			native: structuredClone(entry),
		});
	}

	const requested = raw.request.target.kind === 'files' ? raw.request.target.files : [];
	const analysedFiles =
		raw.analysedFiles ??
		[...requested, ...findings.map((finding) => finding.file), ...syntaxErrors.keys()].map((file) =>
			path.resolve(folder, file),
		);

	return {
		findings,
		syntaxErrors: [...syntaxErrors.values()],
		skippedSmellTypes: raw.skippedSmellTypes ?? [],
		analysedFiles: [...new Set(analysedFiles.map((file) => path.resolve(folder, file)))],
	};
}

export const parseShowFiles = (workspaceFolder: string, stdout: string): string[] =>
	stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== '')
		.map((line) => path.resolve(workspaceFolder, line));
