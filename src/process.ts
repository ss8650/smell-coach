import { execFile } from 'node:child_process';

export interface ProcessResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

export interface ProcessOptions {
	readonly cwd: string;
	readonly timeoutMs: number;
	// Written to standard input, which is then closed.
	readonly input?: Uint8Array;
	readonly signal?: AbortSignal;
}

// Runs an executable without a shell, so arguments are never interpreted.
// Resolves with any exit code; rejects when the process couldn't run to
// completion. Rejections keep spawn error codes (ENOENT, EACCES) and are
// named AbortError for cancellation.
export type RunProcess = (
	executable: string,
	args: readonly string[],
	options: ProcessOptions,
) => Promise<ProcessResult>;

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const cancelled = (): Error => Object.assign(new Error('Checking was cancelled.'), { name: 'AbortError' });

export const runProcess: RunProcess = (executable, args, { cwd, timeoutMs, input, signal }) =>
	new Promise((resolve, reject) => {
		// execFile would still start the process for a signal that has already aborted.
		if (signal?.aborted) {
			reject(cancelled());
			return;
		}
		const child = execFile(
			executable,
			[...args],
			{
				cwd,
				timeout: timeoutMs,
				// execFile waits for the exit, so a process ignoring SIGTERM would outlive its timeout.
				killSignal: 'SIGKILL',
				maxBuffer: MAX_OUTPUT_BYTES,
				encoding: 'utf8',
				windowsHide: true,
				...(signal === undefined ? {} : { signal }),
			},
			(error, stdout, stderr) => {
				if (error === null) {
					resolve({ exitCode: 0, stdout, stderr });
				} else if (error.name === 'AbortError') {
					reject(cancelled());
				} else if (typeof error.code === 'number') {
					resolve({ exitCode: error.code, stdout, stderr });
				} else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
					reject(new Error('its output was too large.'));
				} else if (error.killed) {
					reject(new Error(`it timed out after ${timeoutMs / 1000} seconds.`));
				} else if (error.signal) {
					reject(new Error(`it was stopped by ${error.signal}.`));
				} else {
					reject(Object.assign(new Error(error.message), { code: error.code }));
				}
			},
		);
		// A process that exits before reading all input closes the pipe; its
		// exit status, not this write error, then decides the result.
		child.stdin?.on('error', () => undefined);
		child.stdin?.end(input);
	});
