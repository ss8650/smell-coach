// What a finding's fixability means for the user, and how it is labelled.
import type { Finding } from './finding';

// canFix: the analyzer offers a safe fix for this finding.
// sometimes: the analyzer didn't say, and the smell type is fixable only sometimes.
// needsJudgement: no safe analyzer fix (unsafe, display-only or none).
export type Fixability = 'canFix' | 'sometimes' | 'needsJudgement';

export function fixability(finding: Finding): Fixability {
	switch (finding.analyzerFix) {
		case 'safe':
			return 'canFix';
		case 'unsafe':
		case 'none':
			return 'needsJudgement';
		case 'unknown':
			switch (finding.smellType.fixability) {
				case 'always':
					return 'canFix';
				case 'sometimes':
					return 'sometimes';
				case 'never':
					return 'needsJudgement';
			}
	}
}

// Only a safe analyzer fix counts as the analyzer fixing the finding, so a
// finding whose fix is not known to be safe needs judgement.
export const needsJudgement = (finding: Finding): boolean => fixability(finding) !== 'canFix';

// The tree row's description suffix: "Ruff can fix", "sometimes", or nothing.
export function fixabilityDescription(finding: Finding): string | undefined {
	switch (fixability(finding)) {
		case 'canFix':
			return `${finding.smellType.analyzerName} can fix`;
		case 'sometimes':
			return 'sometimes';
		case 'needsJudgement':
			return undefined;
	}
}

// The sentence in the panel's fixability notice and the tree row's tooltip.
export function fixabilityLabel(finding: Finding): string {
	const analyzer = finding.smellType.analyzerName;
	switch (fixability(finding)) {
		case 'canFix':
			return `${analyzer} can fix this automatically.`;
		case 'sometimes':
			return `${analyzer} can sometimes fix this automatically.`;
		case 'needsJudgement':
			return `${analyzer} can't safely fix this, so it needs your judgement.`;
	}
}
