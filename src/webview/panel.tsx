import { useState } from 'preact/hooks';
import type { InvestigationPanelView } from '../panel/investigationView';
import type { DocumentationView, PanelView } from '../panel/view';
import { Button, Link, Notice, Spinner } from './controls';
import { Investigation } from './section';

export const OUTDATED = 'Line numbers may have moved. Save to rescan.';

function Documentation({ view, secondary }: { view: DocumentationView; secondary: boolean }) {
	const [open, setOpen] = useState(false);
	switch (view.state) {
		case 'loading':
			return (
				<section class="documentation" data-state="loading">
					<p class="muted">
						<Spinner />
						<span>{view.message}</span>
					</p>
				</section>
			);
		case 'unavailable':
			return (
				<section class="documentation" data-state="unavailable">
					<Notice tone="error" text={view.message} />
					<p class="notice-detail">{view.detail}</p>
					<Button intention={{ action: 'retryDocumentation' }} focusKey="retryDocumentation">
						Try again
					</Button>
				</section>
			);
		case 'ready': {
			// Only HTML escaped by the host's Markdown renderer is inserted as HTML.
			const article = <article class="markdown-body" dangerouslySetInnerHTML={{ __html: view.html }} />;
			return secondary ? (
				<section class="documentation" data-state="ready">
					<details
						class="disclosure documentation-disclosure"
						open={open}
						onToggle={(event) => {
							setOpen(event.currentTarget.open);
						}}
					>
						<summary class="documentation-label" data-key="documentation:summary">
							{view.label}
						</summary>
						{article}
					</details>
				</section>
			) : (
				<section class="documentation" data-state="ready" aria-labelledby="documentation-label">
					<h2 class="documentation-label" id="documentation-label">
						{view.label}
					</h2>
					{article}
				</section>
			);
		}
	}
}

const Actions = ({ explain, suggest }: InvestigationPanelView) => (
	<>
		<div class="actions" role="group" aria-label="Investigate this finding">
			<Button
				intention={{ action: 'explain', basis: explain.basis }}
				focusKey="explain"
				enabled={explain.enabled}
				primary={explain.primary}
			>
				Explain
			</Button>
			<Button
				intention={{ action: 'suggest', basis: suggest.basis }}
				focusKey="suggest"
				enabled={suggest.enabled}
				primary={suggest.primary}
			>
				Suggest change
			</Button>
		</div>
		<p class="muted small disclaimer">
			SmellCoach uses AI and can make mistakes. Check the cited evidence and review every change.
		</p>
	</>
);

export function Panel({ view }: { view: PanelView }) {
	const { investigation } = view;
	const suggestion = investigation?.suggestion;
	const saved = suggestion?.kind === 'suggested' ? suggestion.saved : undefined;
	const resolved = saved?.tone === 'success' ? saved : undefined;
	const quiet = resolved !== undefined || view.outdated;
	return (
		<>
			<header class="header">
				<h1 class="heading">
					<span class="smell-name">{view.smellTypeName}</span> <span class="smell-code">{view.smellTypeCode}</span>
				</h1>
				<p class="message" dangerouslySetInnerHTML={{ __html: view.messageHtml }} />
				<div class="facts">
					<Link
						intention={{ action: 'revealLocation' }}
						focusKey="location"
						class="location"
						icon="go-to-file"
						title={`Go to ${view.location}`}
						text={view.location}
					/>
				</div>
			</header>
			{resolved ? (
				<Notice tone="success" id="resolved-notice" text={`Resolved. ${resolved.text}`} />
			) : (
				view.outdated && <Notice tone="warning" id="outdated-notice" text={OUTDATED} />
			)}
			{investigation && !resolved && <Actions {...investigation} />}
			{investigation?.explanation && (
				<Investigation section="explanation" title="Explanation" view={investigation.explanation} quiet={quiet} />
			)}
			{suggestion && <Investigation section="suggestion" title="Suggested change" view={suggestion} quiet={quiet} />}
			<Documentation view={view.documentation} secondary={investigation?.documentationSecondary ?? false} />
		</>
	);
}
