// The fixture development composition answers only for a workspace
// folder holding the prepared sources unchanged (supported-input matching).
import * as assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { fixtureDevelopment } from '../../src/development';
import { pythonWorkspace } from '../shared/python';

// From out/test/unit back to the repository's fixture area.
const FIXTURE_DIR = path.resolve(__dirname, '../../../test/fixtures/scenarios/integration');
const SOURCES = ['orders.py', 'log_setup.py', 'cli.py', 'inventory.py'];

suite('Fixture development composition', () => {
	test('composes only for the folder holding the prepared sources unchanged', async () => {
		const prepared: Record<string, string> = Object.fromEntries(
			await Promise.all(
				SOURCES.map(async (name) => [name, await readFile(path.join(FIXTURE_DIR, name), 'utf8')] as const),
			),
		);
		const other = await pythonWorkspace({ 'app.py': 'print("hello")\n' });
		const edited = await pythonWorkspace({ ...prepared, 'orders.py': `${prepared['orders.py'] ?? ''}# edited\n` });
		const copy = await pythonWorkspace(prepared);
		const log: string[] = [];
		const compose = (folders: string[]) =>
			fixtureDevelopment({
				fixture: FIXTURE_DIR,
				folders,
				stepDelayMs: 0,
				log: (message) => log.push(message),
				applyEdit: () => Promise.resolve(false),
			});
		try {
			assert.equal(await compose([other.root, edited.root]), undefined);
			assert.match(log.join('\n'), /investigation is unavailable/);
			const composition = await compose([other.root, edited.root, copy.root]);
			assert.equal(composition?.handle.root, copy.root);
		} finally {
			await Promise.all([other.dispose(), edited.dispose(), copy.dispose()]);
		}
	});
});
