import type { AnalysisStatus } from '../domain';

export interface StatusBarState {
	readonly text: string;
	readonly tooltip: string;
	readonly warning: boolean;
}

const CLICK_ON = 'Show Code Smells or turn SmellCoach off';
const CLICK_OFF = 'Turn SmellCoach on or show Code Smells';

export function statusBarState(findingCount: number, status: AnalysisStatus, enabled = true): StatusBarState {
	if (!enabled) {
		return { text: '$(circle-slash) SmellCoach', tooltip: `SmellCoach is off\n\n${CLICK_OFF}`, warning: false };
	}
	const smells = `${findingCount} ${findingCount === 1 ? 'code smell' : 'code smells'}`;
	switch (status.kind) {
		case 'analyzerMissing':
		case 'analyzerFailed':
			return { text: `$(warning) ${findingCount}`, tooltip: `${status.message}\n\n${CLICK_ON}`, warning: true };
		case 'scanning':
			return {
				text: `$(sync~spin) ${findingCount}`,
				tooltip: `Scanning for code smells\n\n${CLICK_ON}`,
				warning: false,
			};
		case 'idle':
		case 'ready':
			return { text: `$(lightbulb) ${findingCount}`, tooltip: `${smells}\n\n${CLICK_ON}`, warning: false };
	}
}
