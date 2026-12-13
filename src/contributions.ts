// Keep contributed IDs in sync with package.json.

export const COMMANDS = {
	explain: 'smellCoach.explain',
	suggestChange: 'smellCoach.suggestChange',
	previewChange: 'smellCoach.previewChange',
	cancelInvestigation: 'smellCoach.cancelInvestigation',
	revealEvidence: 'smellCoach.revealEvidence',
	showDocumentation: 'smellCoach.showDocumentation',
	rescanWorkspace: 'smellCoach.rescanWorkspace',
	showOutput: 'smellCoach.showOutput',
	turnOff: 'smellCoach.turnOff',
	turnOn: 'smellCoach.turnOn',
	filterAll: 'smellCoach.filterAll',
	filterNeedsJudgement: 'smellCoach.filterNeedsJudgement',
	filterCurrentFile: 'smellCoach.filterCurrentFile',
	setApiKey: 'smellCoach.setApiKey',
	clearApiKey: 'smellCoach.clearApiKey',
} as const;

export const VIEW_CONTAINER = 'smellCoachPanel';
export const FINDINGS_VIEW = 'smellCoachFindings';
export const FOCUS_FINDINGS_VIEW = `${FINDINGS_VIEW}.focus`;

export const FILTER_CONTEXT_KEY = 'smellCoach.filter';
export type FindingsFilter = 'all' | 'needsJudgement' | 'currentFile';

export const SETTINGS = {
	section: 'smellCoach',
	enabled: 'enabled',
	extraSmellTypes: 'ruff.extraSmellTypes',
	modelProvider: 'model.provider',
	modelBaseUrl: 'model.baseUrl',
	modelName: 'model.name',
} as const;

export const OUTPUT_CHANNEL_NAME = 'SmellCoach';
export const APPLICATION_READY_CONTEXT_KEY = 'smellCoach.applicationReady';
export const APPLICATION_FINDING_CONTEXT_KEY = 'smellCoach.hasFinding';
export const INVESTIGATION_RUNNING_CONTEXT_KEY = 'smellCoach.investigationRunning';
export const ENABLED_CONTEXT_KEY = 'smellCoach.enabled';
export const DIAGNOSTIC_SOURCE = 'SmellCoach';
