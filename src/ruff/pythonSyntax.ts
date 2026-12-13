// compile() catches errors such as misplaced returns without executing the
// candidate. Run Python isolated so workspace imports and user settings stay out.
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import * as path from 'node:path';
import * as z from 'zod';
import { runProcess, type RunProcess } from '../process';

export interface SyntaxSource {
	// Absolute path, used only in messages.
	readonly file: string;
	readonly source: Uint8Array;
}

export type SyntaxVerdict =
	| { readonly file: string; readonly ok: true }
	| { readonly file: string; readonly ok: false; readonly line?: number; readonly message: string };

export type SyntaxReport =
	| { readonly kind: 'checked'; readonly results: readonly SyntaxVerdict[] }
	// Python couldn't be run or its answer couldn't be read: nothing is known.
	| { readonly kind: 'notRun'; readonly detail: string };

// Reads JSON [{file, source (base64)}] from stdin; bytes, so a coding cookie applies.
const CHECK_SCRIPT = `
import base64, json, sys
results = []
for item in json.load(sys.stdin):
    try:
        compile(base64.b64decode(item["source"]), item["file"], "exec", dont_inherit=True)
        results.append({"file": item["file"], "ok": True})
    except SyntaxError as error:
        results.append({"file": item["file"], "ok": False, "line": error.lineno, "message": error.msg})
    except (ValueError, RecursionError, MemoryError) as error:
        results.append({"file": item["file"], "ok": False, "line": None, "message": str(error)})
sys.stdout.write(json.dumps(results))
`;

// The project's Python (.venv or venv), so the project's Python version
// decides the syntax; otherwise python3 (python on Windows) on the PATH.
export type FindPython = (workspaceFolder: string) => Promise<string>;

export const findPython: FindPython = async (workspaceFolder) => {
	for (const name of ['.venv', 'venv']) {
		const executable =
			process.platform === 'win32'
				? path.join(workspaceFolder, name, 'Scripts', 'python.exe')
				: path.join(workspaceFolder, name, 'bin', 'python');
		try {
			await access(executable, constants.X_OK);
			return executable;
		} catch {
			continue;
		}
	}
	return process.platform === 'win32' ? 'python' : 'python3';
};

const SYNTAX_TIMEOUT_MS = 30_000;

const syntaxOutput = z.array(
	z.discriminatedUnion('ok', [
		z.object({ file: z.string(), ok: z.literal(true) }),
		z.object({ file: z.string(), ok: z.literal(false), line: z.int().nullish(), message: z.string() }),
	]),
);

// Python's answer, or undefined when it isn't one verdict per source in order.
export function parseSyntaxOutput(sources: readonly SyntaxSource[], stdout: string): SyntaxVerdict[] | undefined {
	let output: unknown;
	try {
		output = JSON.parse(stdout);
	} catch {
		return undefined;
	}
	const { data: verdicts } = syntaxOutput.safeParse(output);
	if (verdicts?.length !== sources.length || verdicts.some(({ file }, index) => file !== sources[index].file)) {
		return undefined;
	}
	return verdicts.map((verdict) => {
		if (verdict.ok) return verdict;
		const { line, ...rest } = verdict;
		return typeof line === 'number' ? { ...rest, line } : rest;
	});
}

// Rejects only with an AbortError; every other problem is a notRun report.
export async function checkPythonSyntax(
	python: string,
	cwd: string,
	sources: readonly SyntaxSource[],
	signal: AbortSignal,
	run: RunProcess = runProcess,
): Promise<SyntaxReport> {
	const input = Buffer.from(
		JSON.stringify(sources.map((item) => ({ file: item.file, source: Buffer.from(item.source).toString('base64') }))),
	);
	let result;
	try {
		result = await run(python, ['-I', '-B', '-c', CHECK_SCRIPT], { cwd, input, timeoutMs: SYNTAX_TIMEOUT_MS, signal });
	} catch (error) {
		if ((error as Error).name === 'AbortError') throw error;
		const code = (error as NodeJS.ErrnoException).code;
		return {
			kind: 'notRun',
			detail:
				code === 'ENOENT' || code === 'EACCES'
					? `Python isn't available (${python}). Install Python 3 or create the project's .venv.`
					: `Python failed: ${(error as Error).message}`,
		};
	}
	if (result.exitCode !== 0) {
		return {
			kind: 'notRun',
			detail: `Python failed: ${result.stderr.trim() || `it exited with status ${result.exitCode}.`}`,
		};
	}
	const results = parseSyntaxOutput(sources, result.stdout);
	return results === undefined
		? { kind: 'notRun', detail: "Python's syntax check output couldn't be read." }
		: { kind: 'checked', results };
}
