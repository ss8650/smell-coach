import { defineConfig } from '@vscode/test-cli';
import { INTEGRATION_FIXTURE, prepareFixtureWorkspace } from './scripts/fixture-workspace.mjs';

const common = {
	useInstallation: process.env.VSCODE_TEST_PATH ? { fromPath: process.env.VSCODE_TEST_PATH } : undefined,
	launchArgs: ['--disable-extensions'],
	mocha: { ui: 'tdd', timeout: 20000 },
};

export default defineConfig([
	{
		label: 'host',
		files: 'out/test/host/**/*.test.js',
		// The purpose-built Python fixture; `npm run fixture` creates its .venv.
		workspaceFolder: './test/fixtures/workspace',
		...common,
	},
	{
		label: 'integration',
		files: 'out/test/integration/**/*.test.js',
		workspaceFolder: prepareFixtureWorkspace(),
		env: { SMELL_COACH_FIXTURE: INTEGRATION_FIXTURE, SMELL_COACH_FIXTURE_STEP_DELAY_MS: '0' },
		...common,
	},
]);
