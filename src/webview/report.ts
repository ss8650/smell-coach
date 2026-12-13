// What the page shows, read back from its DOM for the host.
import type { RenderedSummary } from '../panel/messages';
import type { PanelView } from '../panel/view';

export function keyOf(root: Element, node: Element | null): string | null {
	const keyed = node && root.contains(node) ? node.closest<HTMLElement>('[data-key]') : null;
	return keyed?.dataset.key ?? null;
}

export function summarize(root: Element, status: Element, view: PanelView): RenderedSummary {
	const find = (selector: string) => root.querySelector<HTMLElement>(selector);
	const text = (selector: string) => find(selector)?.textContent ?? null;
	const all = (selector: string) => Array.from(root.querySelectorAll<HTMLElement>(selector));
	const texts = (selector: string) => all(selector).map((node) => node.textContent);
	const actions = all('[data-action]:not([aria-disabled="true"])').map((node) => node.dataset.action ?? '');
	return {
		heading: text('.heading') ?? '',
		location: text('.location') ?? '',
		fixability: view.fixabilityLabel,
		outdatedNotice: text('#outdated-notice'),
		documentationLabel: text('.documentation-label'),
		documentationState: view.documentation.state,
		documentationOpen: root.querySelector<HTMLDetailsElement>('.documentation-disclosure')?.open ?? true,
		explanation: find('#explanation')?.dataset.state ?? null,
		suggestion: find('#suggestion')?.dataset.state ?? null,
		actions: [...new Set(actions)],
		evidence: texts('.evidence-link'),
		checks: all('.check').map(
			(node) =>
				`${node.querySelector('.check-name')?.textContent ?? ''}: ${node.querySelector('.check-status')?.textContent ?? ''}`,
		),
		notices: texts('.investigation .notice-text'),
		announcement: status.textContent,
		focused: keyOf(root, document.activeElement),
	};
}
