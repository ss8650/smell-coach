import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
	{ ignores: ['out/**', 'dist/**', 'test/fixtures/**', '.vscode-test/**'] },
	{
		files: ['**/*.ts', '**/*.tsx'],
		// Type-aware presets: they read the TypeScript program, so they catch
		// floating promises, unsafe `any` and dead conditions, not just syntax.
		extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
		languageOptions: {
			parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
		},
		rules: {
			curly: 'warn',
			eqeqeq: 'warn',
			'no-throw-literal': 'warn',
			'@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
			'@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
		},
	},
	{
		// Shared code reads only the domain types; it never touches the editor API.
		files: ['src/domain/**/*.ts', 'src/pipeline/**/*.ts', 'src/providers/**/*.ts', 'src/contributions.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [
						{
							name: 'vscode',
							message: 'src/domain/, src/pipeline/ and src/providers/ must stay free of vscode.',
						},
					],
				},
			],
		},
	},
	// Last, so Prettier owns formatting and ESLint keeps only code-quality rules.
	prettier,
);
