import type { Finding, SmellDocumentation } from '../domain';
import { fixability, fixabilityLabel, locationLabel } from '../domain';
import type { InvestigationPanelView } from './investigationView';
import { renderInlineMarkdown, renderMarkdown } from './markdown';

export type DocumentationView =
	| { readonly state: 'loading'; readonly message: string }
	// html comes from renderMarkdown(), so the webview may insert it as is.
	| { readonly state: 'ready'; readonly label: string; readonly html: string }
	| { readonly state: 'unavailable'; readonly message: string; readonly detail: string };

export interface PanelView {
	readonly title: string;
	readonly smellTypeName: string;
	readonly smellTypeCode: string;
	// "print_usage.py:5"; selecting it reveals the finding.
	readonly location: string;
	readonly messageHtml: string;
	readonly fixability: 'canFix' | 'sometimes' | 'needsJudgement';
	readonly fixabilityLabel: string;
	// The file changed since analysis, so the line may be wrong.
	readonly outdated: boolean;
	readonly documentation: DocumentationView;
	readonly investigation?: InvestigationPanelView;
	// Increment on each selection or documentation retry to reject stale clicks.
	readonly revision: number;
}

export const OUTDATED_NOTICE = 'Line numbers may have moved. Save to rescan.';

export const documentationLabel = (documentation: SmellDocumentation): string =>
	`${documentation.analyzerName} ${documentation.analyzerVersion} documentation`;

export function loadingDocumentation(finding: Finding): DocumentationView {
	return { state: 'loading', message: `Loading ${finding.smellType.analyzerName} documentation…` };
}

export function readyDocumentation(documentation: SmellDocumentation): DocumentationView {
	return { state: 'ready', label: documentationLabel(documentation), html: renderMarkdown(documentation.markdown) };
}

export function unavailableDocumentation(finding: Finding, error: unknown): DocumentationView {
	const { analyzerName, code } = finding.smellType;
	return {
		state: 'unavailable',
		message: `${analyzerName} documentation for ${code} isn't available.`,
		detail: error instanceof Error ? error.message : String(error),
	};
}

export function panelView(
	finding: Finding,
	outdated: boolean,
	documentation: DocumentationView,
	investigation?: InvestigationPanelView,
	revision = 0,
): PanelView {
	const { code, name } = finding.smellType;
	return {
		title: `${name} (${code})`,
		smellTypeName: name,
		smellTypeCode: code,
		location: locationLabel(finding.workspaceFolder, finding.file, finding.range.start.line),
		messageHtml: renderInlineMarkdown(finding.message),
		fixability: fixability(finding),
		fixabilityLabel: fixabilityLabel(finding),
		outdated,
		documentation,
		...(investigation === undefined ? {} : { investigation }),
		revision,
	};
}
