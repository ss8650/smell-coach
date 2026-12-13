import * as assert from 'node:assert/strict';
import { mkdtemp, writeFile, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { MAX_CONCURRENT_READS, SourceSnapshots } from '../../src/snapshots';

suite('Source snapshots', () => {
	test('buffer content, dirty state and disk bytes independently invalidate results', async () => {
		let source = { content: 'before', saved: Buffer.from('before'), dirty: false };
		const service = new SourceSnapshots(() => Promise.resolve(source));
		const baseline = await service.capture(['/workspace/a.py']);
		assert.equal(await service.isCurrent(baseline), true);
		source = { ...source, dirty: true };
		assert.equal(await service.isCurrent(baseline), false);
		source = { content: 'after', saved: Buffer.from('before'), dirty: false };
		assert.equal(await service.isCurrent(baseline), false);
		source = { content: 'before', saved: Buffer.from('after'), dirty: false };
		assert.equal(await service.isCurrent(baseline), false);
		service.dispose();
	});

	test('capture and isCurrent keep a bounded number of reads in flight', async () => {
		let inFlight = 0;
		let peak = 0;
		const service = new SourceSnapshots(async () => {
			peak = Math.max(peak, ++inFlight);
			await new Promise((resolve) => setImmediate(resolve));
			inFlight--;
			return { content: 'same', saved: Buffer.from('same'), dirty: false };
		});
		const files = Array.from({ length: 200 }, (_, index) => `/workspace/f${index}.py`);
		const captured = await service.capture(files);
		assert.equal(captured.files.length, 200);
		assert.equal(peak, MAX_CONCURRENT_READS);
		peak = 0;
		assert.equal(await service.isCurrent(captured), true);
		assert.equal(peak, MAX_CONCURRENT_READS);
		service.dispose();
	});

	test('directory deletion and recreation invalidate identical evidence', async () => {
		const service = new SourceSnapshots(() =>
			Promise.resolve({ content: 'same', saved: Buffer.from('same'), dirty: false }),
		);
		const baseline = await service.capture(['/workspace/support/a.py']);
		service.invalidate('/workspace/support');
		assert.equal(await service.isCurrent(baseline), false);
		assert.equal(await service.isCurrent(await service.capture(['/workspace/support/a.py'])), true);
		service.dispose();
	});

	test('cannot capture a set that changed partway through reading', async () => {
		const service = new SourceSnapshots((file) => {
			service.invalidate(file);
			return Promise.resolve({ content: 'same', saved: Buffer.from('same'), dirty: false });
		});
		await assert.rejects(service.capture(['/workspace/a.py']), /changed while capturing/);
		service.dispose();
	});

	test('a saved rewrite and deletion are detected before watcher delivery', async () => {
		const dir = await mkdtemp(path.join(tmpdir(), 'smell-coach-snapshots-'));
		const file = path.join(dir, 'a.py');
		const service = new SourceSnapshots();
		try {
			await writeFile(file, 'value = 1\n');
			const baseline = await service.capture([file]);
			await writeFile(file, 'value = 1\n');
			assert.equal(await service.isCurrent(baseline), false);
			const updated = await service.capture([file]);
			await unlink(file);
			assert.equal(await service.isCurrent(updated), false);
		} finally {
			service.dispose();
			await rm(dir, { recursive: true, force: true });
		}
	});
});
