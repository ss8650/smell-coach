import * as assert from 'node:assert/strict';
import { statusBarState } from '../../src/statusBar/model';

suite('status bar model', () => {
	test('shows the finding count', () => {
		assert.deepEqual(statusBarState(5, { kind: 'ready', analysedFileCount: 4 }), {
			text: '$(lightbulb) 5',
			tooltip: '5 code smells\n\nShow Code Smells or turn SmellCoach off',
			warning: false,
		});
		assert.equal(
			statusBarState(1, { kind: 'idle' }).tooltip,
			'1 code smell\n\nShow Code Smells or turn SmellCoach off',
		);
	});

	test('spins while scanning', () => {
		const state = statusBarState(2, { kind: 'scanning' });
		assert.equal(state.text, '$(sync~spin) 2');
		assert.equal(state.warning, false);
	});

	test('turns to the warning state when Ruff is missing or failed', () => {
		const missing = statusBarState(0, { kind: 'analyzerMissing', workspaceFolder: '/w', message: 'Not installed.' });
		assert.deepEqual(missing, {
			text: '$(warning) 0',
			tooltip: 'Not installed.\n\nShow Code Smells or turn SmellCoach off',
			warning: true,
		});
		const failed = statusBarState(3, { kind: 'analyzerFailed', workspaceFolder: '/w', message: 'Ruff failed.' });
		assert.equal(failed.warning, true);
		assert.equal(failed.text, '$(warning) 3');
	});

	test('names SmellCoach as off, whatever the analysis status', () => {
		for (const status of [{ kind: 'ready', analysedFileCount: 2 }, { kind: 'scanning' }] as const) {
			assert.deepEqual(statusBarState(4, status, false), {
				text: '$(circle-slash) SmellCoach',
				tooltip: 'SmellCoach is off\n\nTurn SmellCoach on or show Code Smells',
				warning: false,
			});
		}
	});
});
