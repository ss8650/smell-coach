// Recognising a finding again after Apply. Ported from reek-viewer's
// compareFindingGroups (src/analyzer.ts). One analysis now covers a whole
// workspace folder, so the file is part of the group and of "nearby".
import type { Finding, RecognitionVerdict, FindingComparison } from '../domain';

// Match a multiset rather than matching several reports to one baseline
// finding. Location/number changes alone do not invent new Ruff findings.
export function compareRuffFindings(
	selected: Finding,
	before: readonly Finding[],
	after: readonly Finding[],
): FindingComparison {
	const remaining = new Map<string, number>();
	for (const finding of before) {
		const key = groupKey(finding);
		remaining.set(key, (remaining.get(key) ?? 0) + 1);
	}
	const introduced: Finding[] = [];
	const retained: Finding[] = [];
	for (const finding of after) {
		const key = groupKey(finding);
		const count = remaining.get(key) ?? 0;
		if (count > 0) {
			retained.push(finding);
			remaining.set(key, count - 1);
		} else introduced.push(finding);
	}
	return { selected: compareFindingGroups(groupKey, selected, before, after), introduced, retained };
}

// Numbers in Ruff's messages change with the code, e.g. "(14 > 12)" becoming
// "(13 > 12)", so they never decide whether two findings are the same.
const withoutNumbers = (message: string) => message.replace(/\d+/g, '#');

export const groupKey = (finding: Finding): string =>
	JSON.stringify([finding.file, finding.smellType.code, withoutNumbers(finding.message)]);

// A group with exactly one report before and after is the same finding, even if
// it moved. Several reports in a group can't be told apart, and a different
// message may be a rename, so a remaining report of the smell type in the
// file that no other earlier finding accounts for makes the outcome 'nearby'.
// This deliberately favours an honest unknown.
export function compareFindingGroups(
	key: (finding: Finding) => string,
	selected: Finding,
	before: readonly Finding[],
	after: readonly Finding[],
): RecognitionVerdict {
	const group = key(selected);
	if (
		before.filter((item) => key(item) === group).length === 1 &&
		after.filter((item) => key(item) === group).length === 1
	) {
		return 'still';
	}
	// Reports of the smell type left in the file that each match a different
	// finding from before (another function's C901, say) are not the
	// selected one. Only a report that matches none of them, which may be a
	// renamed or reworded selected finding, makes the outcome 'nearby'.
	const others = new Map<string, number>();
	for (const item of before) {
		const itemKey = key(item);
		if (itemKey !== group) others.set(itemKey, (others.get(itemKey) ?? 0) + 1);
	}
	const unexplained = after.some((item) => {
		if (item.file !== selected.file || item.smellType.code !== selected.smellType.code) return false;
		const itemKey = key(item);
		if (itemKey === group) return true;
		const left = others.get(itemKey) ?? 0;
		if (left === 0) return true;
		others.set(itemKey, left - 1);
		return false;
	});
	return unexplained ? 'nearby' : 'gone';
}
