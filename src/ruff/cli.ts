// Adapted from reek-viewer's src/ruff/cli.ts (findRuff, runRuff, selectExtras).
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as z from 'zod';
import { AnalyzerError, type SkippedSmellType, type SmellType } from '../domain';
import { runProcess, type ProcessResult, type RunProcess } from '../process';
import { DEMO_SMELL_TYPES, extraCodes, staticFixability, toSmellType } from './smellTypes';

export const RUFF_MISSING_MESSAGE =
	"Ruff isn't installed in this project's environment. Install it in .venv, then rescan.";

// Every analysis failure starts "Ruff failed: ", because the tree and the
// rescan notification show the message as is. Ruff's own stderr already
// begins "ruff failed" and "Cause:", so those are dropped, not repeated.
export function ruffFailed(detail: string): AnalyzerError {
	const reason = detail
		.trim()
		.replace(/^ruff failed\s*/i, '')
		.replace(/^Cause:\s*/, '');
	return new AnalyzerError('analyzerFailed', `Ruff failed: ${reason}`);
}

// The project's own Ruff: the workspace folder's .venv or venv. A global or
// bundled Ruff is never used.
export type FindRuff = (workspaceFolder: string) => Promise<string>;

export const findRuff: FindRuff = async (workspaceFolder) => {
	for (const name of ['.venv', 'venv']) {
		const executable =
			process.platform === 'win32'
				? path.join(workspaceFolder, name, 'Scripts', 'ruff.exe')
				: path.join(workspaceFolder, name, 'bin', 'ruff');
		try {
			await access(executable, constants.X_OK);
			return executable;
		} catch {
			continue;
		}
	}
	throw new AnalyzerError('analyzerMissing', RUFF_MISSING_MESSAGE);
};

// Only rule codes, so a setting value can never be read as an option.
export const isRuleCode = (code: string): boolean => /^[A-Z]+[0-9]+$/.test(code);

export type RuleLookup =
	| {
			readonly kind: 'rule';
			readonly code: string;
			readonly name: string;
			// Stable, Preview, Deprecated or Removed.
			readonly status: string;
			readonly fixAvailability: unknown;
			readonly explanation: string | undefined;
	  }
	| { readonly kind: 'unknown'; readonly reason: string };

// Fields that vary between Ruff versions fall back instead of hiding the rule.
const ruleOutput = z.object({
	code: z.string(),
	name: z.string(),
	status: z.record(z.string(), z.unknown()).optional().catch(undefined),
	preview: z.unknown().optional(),
	fix_availability: z.unknown().optional(),
	explanation: z.string().optional().catch(undefined),
});

export function parseRule(code: string, result: ProcessResult): RuleLookup {
	let output: unknown;
	try {
		output = result.exitCode === 0 ? JSON.parse(result.stdout) : undefined;
	} catch {
		output = undefined;
	}
	const { data: rule } = ruleOutput.safeParse(output);
	if (rule?.code !== code) {
		const tip = /tip: (.*)/.exec(result.stderr)?.[1]?.trim();
		return {
			kind: 'unknown',
			reason: `isn't a rule of the project's Ruff.${tip ? ` Ruff's tip: ${tip}.` : ''}`,
		};
	}
	// Ruff 0.1+ reports {"status": {"Preview": {...}}}; older versions only "preview": true.
	const status = rule.status ? (Object.keys(rule.status)[0] ?? 'Stable') : rule.preview === true ? 'Preview' : 'Stable';
	return {
		kind: 'rule',
		code,
		name: rule.name,
		status,
		fixAvailability: rule.fix_availability,
		explanation: rule.explanation,
	};
}

export interface Selection {
	// In table order, then in the order the setting lists the extras.
	readonly smellTypes: readonly SmellType[];
	readonly skipped: readonly SkippedSmellType[];
	// Preview mode applies to the whole run, so it is on when any selected code needs it.
	readonly preview: boolean;
}

// Which smell types the installed Ruff can run. Pure over the rule lookups.
// Removed rules fail `ruff check`, and deprecated ones can't be combined with
// preview mode, so both are skipped like unknown codes.
export function selectSmellTypes(
	extras: readonly string[],
	lookup: (code: string) => RuleLookup | undefined,
): Selection {
	const smellTypes: SmellType[] = [];
	const skipped: SkippedSmellType[] = [];
	let preview = false;
	const demo = DEMO_SMELL_TYPES.map((entry) => ({ code: entry.code, entry }));
	const extra = extraCodes(extras).map((code) => ({ code, entry: undefined }));
	for (const { code, entry } of [...demo, ...extra]) {
		if (!isRuleCode(code)) {
			skipped.push({
				code,
				reason: "isn't a Ruff rule code. Use a code such as PLR0914; prefixes and rule names aren't accepted.",
			});
			continue;
		}
		const rule = lookup(code);
		if (rule === undefined || rule.kind === 'unknown') {
			skipped.push({ code, reason: rule?.reason ?? "isn't a rule of the project's Ruff." });
			continue;
		}
		if (rule.status !== 'Stable' && rule.status !== 'Preview') {
			skipped.push({
				code,
				reason: `is ${rule.status.toLowerCase()} in the project's Ruff and can't be selected.`,
			});
			continue;
		}
		preview ||= rule.status === 'Preview';
		smellTypes.push(
			toSmellType(
				entry ?? {
					code,
					name: rule.name,
					fixability: staticFixability(rule.fixAvailability),
					suggestions: 'notEvaluated',
				},
			),
		);
	}
	return { smellTypes, skipped, preview };
}

export const parseVersion = (stdout: string): string | undefined => /^ruff (\d+\.\d+\.\d+\S*)/m.exec(stdout)?.[1];

const CHECK_TIMEOUT_MS = 120_000;
const QUERY_TIMEOUT_MS = 30_000;

// The project's Ruff with its answers cached: the version per executable (until
// the executable changes on disk) and rule lookups per version.
export class RuffCli {
	private readonly versions = new Map<string, { mtimeMs: number; version: string }>();
	private readonly rules = new Map<string, Promise<RuleLookup>>();

	constructor(
		readonly find: FindRuff = findRuff,
		private readonly exec: RunProcess = runProcess,
	) {}

	// Runs Ruff from the workspace folder's root. Rejects with AnalyzerError.
	async run(
		executable: string,
		workspaceFolder: string,
		args: readonly string[],
		timeoutMs = QUERY_TIMEOUT_MS,
	): Promise<ProcessResult> {
		try {
			return await this.exec(executable, args, { cwd: workspaceFolder, timeoutMs });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === 'ENOENT' || code === 'EACCES') {
				throw new AnalyzerError('analyzerMissing', RUFF_MISSING_MESSAGE);
			}
			throw ruffFailed(`it didn't finish: ${(error as Error).message}`);
		}
	}

	check(executable: string, workspaceFolder: string, args: readonly string[]): Promise<ProcessResult> {
		return this.run(executable, workspaceFolder, args, CHECK_TIMEOUT_MS);
	}

	async version(executable: string, workspaceFolder: string): Promise<string> {
		const mtimeMs = await stat(executable).then(
			(stats) => stats.mtimeMs,
			() => -1,
		);
		const cached = this.versions.get(executable);
		if (cached?.mtimeMs === mtimeMs) {
			return cached.version;
		}
		const result = await this.run(executable, workspaceFolder, ['--version']);
		const version = result.exitCode === 0 ? parseVersion(result.stdout) : undefined;
		if (version === undefined) {
			throw ruffFailed(result.stderr.trim() || "couldn't read its version.");
		}
		this.versions.set(executable, { mtimeMs, version });
		return version;
	}

	// Only call with a rule code (isRuleCode), so it can't be read as an option.
	rule(executable: string, workspaceFolder: string, version: string, code: string): Promise<RuleLookup> {
		const key = JSON.stringify([executable, version, code]);
		let lookup = this.rules.get(key);
		if (lookup === undefined) {
			lookup = this.run(executable, workspaceFolder, ['rule', code, '--output-format', 'json']).then((result) =>
				parseRule(code, result),
			);
			// A failed lookup isn't cached, so the next run asks again.
			void lookup.catch(() => this.rules.delete(key));
			this.rules.set(key, lookup);
		}
		return lookup;
	}

	async select(
		executable: string,
		workspaceFolder: string,
		version: string,
		extras: readonly string[],
	): Promise<Selection> {
		const codes = [...DEMO_SMELL_TYPES.map((entry) => entry.code), ...extraCodes(extras)].filter(isRuleCode);
		const lookups = new Map(
			await Promise.all(
				codes.map(async (code) => [code, await this.rule(executable, workspaceFolder, version, code)] as const),
			),
		);
		return selectSmellTypes(extras, (code) => lookups.get(code));
	}
}
