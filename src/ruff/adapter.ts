import * as path from 'node:path';
import { SourceSnapshots } from '../snapshots';
import type { SnapshotService } from '../domain/snapshot';
import { type AnalysisOptions, type AnalysisRequest, type AnalyzerAdapter, type SmellType } from '../domain';
import type { ProcessResult } from '../process';
import { RuffCli, ruffFailed } from './cli';
import { smellDocumentation } from './documentation';
import { compareFindingGroups, groupKey, compareRuffFindings } from './recognise';
import { ruffRecipes } from './recipes';
import { DEMO_SMELL_TYPES, RUFF_ID, RUFF_NAME, extraCodes, toSmellType } from './smellTypes';
import { PREVIEW_NOTE, parseShowFiles, translateRuff, type RuffRawAnalysis } from './translate';

export interface RuffAdapter extends AnalyzerAdapter {
	run(request: AnalysisRequest): Promise<RuffRawAnalysis>;
}

// Leave room for quoting below Windows' roughly 32K character command line limit.
export const MAX_COMMAND_CHARS = 24_000;

export interface RuffAdapterOptions {
	// Total characters of one Ruff command line, executable included.
	readonly maxCommandChars?: number;
}

export function createRuffAdapter(
	cli: RuffCli = new RuffCli(),
	snapshots: SnapshotService = new SourceSnapshots(),
	adapterOptions: RuffAdapterOptions = {},
): RuffAdapter {
	const maxCommandChars = adapterOptions.maxCommandChars ?? MAX_COMMAND_CHARS;
	// Extras the project's Ruff accepted in a run, so smellTypes() can list them
	// without running Ruff.
	const validExtras = new Map<string, SmellType>();

	return {
		id: RUFF_ID,
		name: RUFF_NAME,
		languages: ['python'],
		recipeFor: (smellType) => ruffRecipes.recipeFor(smellType),
		compareFindings: compareRuffFindings,

		smellTypes(options: AnalysisOptions): readonly SmellType[] {
			const extras = extraCodes(options.extraSmellTypes).flatMap((code) => validExtras.get(code) ?? []);
			return [...DEMO_SMELL_TYPES.map(toSmellType), ...extras];
		},

		async run(request: AnalysisRequest): Promise<RuffRawAnalysis> {
			const folder = request.workspaceFolder;
			const executable = await cli.find(folder);
			const analyzerVersion = await cli.version(executable, folder);
			const selection = await cli.select(executable, folder, analyzerVersion, request.options.extraSmellTypes ?? []);
			for (const type of selection.smellTypes) {
				if (!DEMO_SMELL_TYPES.some((entry) => entry.code === type.code)) {
					validExtras.set(type.code, type);
				}
			}
			const codes = selection.smellTypes.map((type) => type.code);
			const base = {
				request,
				analyzerVersion,
				smellTypes: codes,
				smellTypeCatalog: selection.smellTypes,
				skippedSmellTypes: selection.skipped,
				...(selection.preview ? { analysisNote: PREVIEW_NOTE } : {}),
			};
			if (codes.length === 0) {
				throw ruffFailed(`version ${analyzerVersion} knows none of the selected smell types.`);
			}
			if (request.target.kind === 'files' && request.target.files.length === 0) {
				return { ...base, stdout: '[]', stderr: '', exitCode: 0, analysedFiles: [] };
			}
			// Discover before linting explicit paths, which bypass Git ignores.
			// Notebooks report cell-relative positions.
			const common = ['check', '--isolated', '--no-cache', '--force-exclude', '--extend-exclude', '*.ipynb'];
			const shown = await cli.check(executable, folder, [...common, '--show-files', '--', '.']);
			if (shown.exitCode !== 0 || shown.stderr.includes('Failed to lint')) {
				throw ruffFailed(shown.stderr.trim() || `file discovery exited with status ${shown.exitCode}.`);
			}
			const discovered = new Set(parseShowFiles(folder, shown.stdout));
			const analysedFiles =
				request.target.kind === 'folder'
					? [...discovered]
					: [...new Set(request.target.files.map((file) => path.resolve(folder, file)))].filter((file) =>
							discovered.has(file),
						);
			if (analysedFiles.length === 0) {
				return { ...base, stdout: '[]', stderr: '', exitCode: 0, analysedFiles };
			}
			let savedSnapshots;
			try {
				// Capture the saved baseline before Ruff can read any files.
				savedSnapshots = await snapshots.capture(analysedFiles);
			} catch {
				throw ruffFailed('saved sources changed or could not be read before analysis. Rescan.');
			}
			const fixed = [
				...common,
				...(selection.preview ? ['--preview'] : []),
				'--select',
				codes.join(','),
				'--output-format',
				'json',
				'--',
			];
			const runs: ProcessResult[] = [];
			for (const batch of batches(analysedFiles, maxCommandChars - commandChars(executable, fixed))) {
				const result = await cli.check(executable, folder, [...fixed, ...batch]);
				runs.push(result);
				if (!succeeded(result)) {
					break;
				}
			}
			const check = merged(runs);
			if (!(await snapshots.isCurrent(savedSnapshots))) {
				throw ruffFailed('saved sources changed during analysis. Rescan.');
			}
			return {
				...base,
				savedSnapshots,
				stdout: check.stdout,
				stderr: check.stderr,
				exitCode: check.exitCode,
				analysedFiles,
			};
		},

		translate: translateRuff,

		documentation: (workspaceFolder, smellType) => smellDocumentation(cli, workspaceFolder, smellType),

		recognise: (selected, before, after) => compareFindingGroups(groupKey, selected, before, after),
	};
}

function commandChars(executable: string, args: readonly string[]): number {
	return [executable, ...args].reduce((sum, arg) => sum + arg.length + 1, 0);
}

// A single path longer than the budget still gets its own run.
function batches(files: readonly string[], budget: number): string[][] {
	const result: string[][] = [];
	let current: string[] = [];
	let used = 0;
	for (const file of files) {
		const size = file.length + 1;
		if (current.length > 0 && used + size > budget) {
			result.push(current);
			current = [];
			used = 0;
		}
		current.push(file);
		used += size;
	}
	if (current.length > 0) result.push(current);
	return result;
}

// Exit 1 only means findings were reported.
const succeeded = (run: ProcessResult): boolean =>
	(run.exitCode === 0 || run.exitCode === 1) && !run.stderr.includes('Failed to lint');

// Preserve failed or unparseable output so translateRuff reports the error.
function merged(runs: readonly ProcessResult[]): ProcessResult {
	if (runs.length === 1) return runs[0];
	const failed = runs.find((run) => !succeeded(run));
	if (failed !== undefined) return failed;
	const findings: unknown[] = [];
	for (const run of runs) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(run.stdout);
		} catch {
			return run;
		}
		if (!Array.isArray(parsed)) return run;
		findings.push(...(parsed as unknown[]));
	}
	return {
		exitCode: runs.some((run) => run.exitCode === 1) ? 1 : 0,
		stdout: JSON.stringify(findings),
		stderr: runs.map((run) => run.stderr).join(''),
	};
}
