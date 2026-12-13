// How Smell Coach spawns Bundler on each platform.
import * as assert from 'node:assert/strict';
import { bundleCommand } from '../../src/reek/adapter';

suite('bundleCommand', () => {
	test('runs bundle directly off Windows', () => {
		assert.deepEqual(bundleCommand(['reek', '--version'], 'linux'), ['bundle', ['exec', 'reek', '--version']]);
	});

	test('runs ruby -S bundle on Windows, where bundle is a .bat file', () => {
		assert.deepEqual(bundleCommand(['reek', '--version'], 'win32'), [
			'ruby',
			['-S', 'bundle', 'exec', 'reek', '--version'],
		]);
	});
});
