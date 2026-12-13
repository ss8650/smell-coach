// Provider-backed extension-host tests: the investigation tools against a real
// Python language provider (pinned Basedpyright, bundled server). Unlike
// .vscode-test.mjs, extensions stay enabled, loaded from an extensions and
// user-data directory of their own. `npm run test:host:provider` provisions
// them first (scripts/setup-provider.mjs).
import { defineConfig } from '@vscode/test-cli';
import { EXTENSIONS_DIR, USER_DATA_DIR, VSCODE_VERSION } from './scripts/setup-provider.mjs';

export default defineConfig({
	label: 'provider',
	files: 'out/test/provider/**/*.test.js',
	// Its .vscode/settings.json selects the bundled Basedpyright server.
	workspaceFolder: './test/fixtures/provider-workspace',
	version: VSCODE_VERSION,
	useInstallation: process.env.VSCODE_TEST_PATH ? { fromPath: process.env.VSCODE_TEST_PATH } : undefined,
	launchArgs: [`--extensions-dir=${EXTENSIONS_DIR}`, `--user-data-dir=${USER_DATA_DIR}`],
	mocha: { ui: 'tdd', timeout: 90_000 },
});
