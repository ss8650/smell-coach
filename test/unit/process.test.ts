import * as assert from 'node:assert/strict';
import { runProcess } from '../../src/process';

suite('running a process', () => {
	const node = (script: string, options: Partial<Parameters<typeof runProcess>[2]> = {}) =>
		runProcess(process.execPath, ['-e', script], { cwd: process.cwd(), timeoutMs: 10_000, ...options });

	test('passes input and resolves with any exit code', async () => {
		const result = await node('process.stdin.pipe(process.stdout); process.exitCode = 3', {
			input: Buffer.from('é\n'),
		});
		assert.deepEqual(result, { exitCode: 3, stdout: 'é\n', stderr: '' });
	});

	test('a process that exits without reading its input still resolves', async () => {
		const result = await node('process.exit(2)', { input: Buffer.alloc(4 * 1024 * 1024) });
		assert.equal(result.exitCode, 2);
	});

	test('a missing executable keeps its error code', async () => {
		const options = { cwd: process.cwd(), timeoutMs: 1000, input: Buffer.from('x') };
		await assert.rejects(runProcess('/nonexistent/tool', [], options), { code: 'ENOENT' });
	});

	test('a timeout ends even a process that ignores SIGTERM', async () => {
		const stubborn = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
		await assert.rejects(node(stubborn, { timeoutMs: 500 }), { message: 'it timed out after 0.5 seconds.' });
	});

	test('cancelling before or during the run is an AbortError', async () => {
		await assert.rejects(node('', { signal: AbortSignal.abort() }), { name: 'AbortError' });
		const controller = new AbortController();
		const running = node('setInterval(() => {}, 1000)', { signal: controller.signal });
		setTimeout(() => {
			controller.abort();
		}, 100);
		await assert.rejects(running, { name: 'AbortError' });
	});

	test('too much output is refused', async () => {
		await assert.rejects(node("process.stdout.write('x'.repeat(65 * 1024 * 1024))"), /output was too large/);
	});
});
