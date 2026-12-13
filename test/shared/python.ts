import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type {
	Conclusion,
	ExplainRequest,
	Finding,
	Provenance,
	SmellDocumentation,
	SnapshotSet,
	SuggestionBasis,
	SuggestRequest,
} from '../../src/domain';
import { SAMPLE_SMELL_TYPES } from '../../src/domain/testing/fakeFindingsStore';

export async function pythonWorkspace(files: Readonly<Record<string, string>>) {
	const root = await mkdtemp(path.join(tmpdir(), 'smell-coach-python-'));
	try {
		for (const [name, content] of Object.entries(files)) {
			const target = path.resolve(root, name);
			const relative = path.relative(root, target);
			if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
				throw new Error('Fixture path escapes its workspace.');
			await mkdir(path.dirname(target), { recursive: true });
			await writeFile(target, content);
		}
	} catch (error) {
		await rm(root, { recursive: true, force: true });
		throw error;
	}
	return {
		root,
		file: (name: string) => path.join(root, name),
		dispose: () => rm(root, { recursive: true, force: true }),
	};
}

export const fixtureProvenance: Provenance = {
	strategy: 'codeDirected',
	recipe: 'prepared-evidence',
	recipeVersion: 1,
	model: 'fixture:prepared-result',
	modelSteps: 0,
	promptVersion: 'fixture-v1',
};
export function pythonFinding(root: string, file = 'source.py', line = 1): Finding {
	return {
		id: `${file}:${line}`,
		file: path.join(root, file),
		workspaceFolder: root,
		smellType: SAMPLE_SMELL_TYPES.T201,
		message: '`print` found',
		analyzerFix: 'unsafe',
		range: { start: { line, column: 1 }, end: { line, column: 6 } },
	};
}
export function preparedExplanation(finding: Finding): Conclusion {
	return {
		kind: 'conclusion',
		finding,
		provenance: fixtureProvenance,
		text: 'Prepared fixture explanation: this print writes to standard output.',
		evidence: [{ file: finding.file, startLine: finding.range.start.line, endLine: finding.range.end.line }],
		uncertainty: 'Prepared evidence does not establish whether standard output is intentional.',
	};
}

export function explainRequest(
	finding: Finding,
	documentation: SmellDocumentation,
	dependencies: SnapshotSet,
	id = 'explain-1',
): ExplainRequest {
	return { id, operation: 'explain', finding, documentation, dependencies };
}

export function suggestRequest(
	finding: Finding,
	documentation: SmellDocumentation,
	dependencies: SnapshotSet,
	basedOn?: SuggestionBasis,
	id = 'suggest-1',
): SuggestRequest {
	return { id, operation: 'suggest', finding, documentation, dependencies, ...(basedOn ? { basedOn } : {}) };
}

// Use the complete lines shown to the model and the snapshots captured when they were read.
export function preparedSuggestionBasis(
	finding: Finding,
	shownText: string,
	dependencies: SnapshotSet,
): SuggestionBasis {
	const line = finding.range.start.line;
	return {
		explanation: preparedExplanation(finding),
		evidence: [{ file: finding.file, startLine: line, endLine: finding.range.end.line, text: shownText }],
		dependencies,
	};
}
