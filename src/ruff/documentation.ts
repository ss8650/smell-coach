// Ruff's smell documentation from the project's installed Ruff. Ported from
// reek-viewer's src/ruff/documentation.ts: the rule's explanation from
// `ruff rule`, labelled with the installed version.
import { AnalyzerError, type SmellDocumentation } from '../domain';
import { isRuleCode, type RuffCli } from './cli';
import { RUFF_ID, RUFF_NAME } from './smellTypes';

export async function smellDocumentation(
	cli: RuffCli,
	workspaceFolder: string,
	smellType: string,
): Promise<SmellDocumentation> {
	const executable = await cli.find(workspaceFolder);
	const version = await cli.version(executable, workspaceFolder);
	const missing = () => new AnalyzerError('analyzerFailed', `Ruff ${version} has no documentation for ${smellType}.`);
	if (!isRuleCode(smellType)) {
		throw missing();
	}
	const rule = await cli.rule(executable, workspaceFolder, version, smellType);
	const markdown = rule.kind === 'rule' ? rule.explanation?.trim() : undefined;
	if (!markdown) {
		throw missing();
	}
	return { analyzer: RUFF_ID, analyzerName: RUFF_NAME, analyzerVersion: version, smellType, markdown };
}
