import { useState } from 'preact/hooks';
import type { ExplanationSectionView } from '../panel/explanationView';
import type { EvidenceView, StepView } from '../panel/investigationSection';
import type { Section } from '../panel/investigationView';
import type { SuggestionSectionView } from '../panel/suggestionView';
import { Button, Icon, Label, Link, Markdown, Notice, Spinner } from './controls';
import { SuggestedChange } from './suggestion';

type SectionView = ExplanationSectionView | SuggestionSectionView;

const STEP_ICONS: Readonly<Record<StepView['status'], { icon: string; label: string }>> = {
	running: { icon: 'loading codicon-modifier-spin', label: 'running' },
	succeeded: { icon: 'check', label: 'done' },
	failed: { icon: 'error', label: 'failed' },
	cancelled: { icon: 'circle-slash', label: 'cancelled' },
};

function stepsTitle(kind: SectionView['kind']): string {
	switch (kind) {
		case 'running':
		case 'failed':
			return 'Steps';
		case 'cancelled':
			return 'Completed steps';
		default:
			return 'Investigation steps';
	}
}

function Steps({ section, view }: { section: Section; view: SectionView }) {
	const [open, setOpen] = useState(false);
	if (view.steps.length === 0) {
		return null;
	}
	return (
		<details
			class="disclosure"
			open={open}
			onToggle={(event) => {
				setOpen(event.currentTarget.open);
			}}
		>
			<summary data-key={`steps:${section}:summary`}>
				{stepsTitle(view.kind)} ({view.steps.length})
			</summary>
			<ol class="steps">
				{view.steps.map((step, index) => (
					<li key={index} class={`step step-${step.status}`}>
						<Icon name={STEP_ICONS[step.status].icon} />
						<span class="step-text">
							<span class="step-summary">{step.summary}</span>
							<span class="visually-hidden"> ({STEP_ICONS[step.status].label})</span>
							{step.chosenBy === 'model' && <span class="step-origin">model</span>}
							{step.target && <span class="step-target path">{step.target}</span>}
						</span>
					</li>
				))}
			</ol>
		</details>
	);
}

function Evidence(props: { section: Section; evidence: readonly EvidenceView[]; result: number }) {
	const { section, evidence, result } = props;
	if (evidence.length === 0) {
		return null;
	}
	return (
		<>
			<Label>Evidence</Label>
			<ul class="evidence">
				{evidence.map(({ index, label, description }) => (
					<li key={index}>
						<Link
							intention={{ action: 'revealEvidence', section, index, result }}
							focusKey={`evidence:${section}:${index}`}
							class="evidence-link"
							icon="file-code"
							title={description}
							ariaLabel={description}
							text={label}
						/>
					</li>
				))}
			</ul>
		</>
	);
}

function Body({ section, view }: { section: Section; view: SectionView }) {
	switch (view.kind) {
		case 'running':
			return (
				<div class="progress">
					<p class="progress-text">
						<Spinner />
						<span class="progress-label">{view.label}</span>
						{view.current && <span class="progress-current">{view.current}</span>}
					</p>
					<Button intention={{ action: 'cancel', request: view.request }} focusKey={`cancel:${section}`}>
						Cancel
					</Button>
				</div>
			);
		case 'cancelled':
			return <Notice tone="info" icon="circle-slash" text={view.message} />;
		case 'failed':
			return <Notice tone="error" text={view.message} detail={view.next} />;
		case 'suggested':
			return (
				<>
					<SuggestedChange view={view} />
					<Evidence section={section} evidence={view.evidence} result={view.result} />
				</>
			);
		case 'conclusion':
		case 'decline':
		case 'noChange':
			return (
				<>
					{view.kind !== 'conclusion' && (
						<p class="verdict">
							<Icon name="info" />
							<span>{view.verdict}</span>
						</p>
					)}
					<Markdown html={view.html} />
					<Evidence section={section} evidence={view.evidence} result={view.result} />
					{view.uncertaintyHtml && (
						<>
							<Label>What’s uncertain</Label>
							<Markdown html={view.uncertaintyHtml} />
						</>
					)}
				</>
			);
	}
}

interface InvestigationProps {
	readonly section: Section;
	readonly title: string;
	readonly view: SectionView;
	// The page already says the finding is outdated or resolved.
	readonly quiet: boolean;
}

export function Investigation({ section, title, view, quiet }: InvestigationProps) {
	const headingId = `${section}-heading`;
	return (
		<section class="investigation" id={section} data-state={view.kind} aria-labelledby={headingId}>
			<h2 class="section-heading" id={headingId} tabIndex={-1} data-key={`heading:${section}`}>
				{title}
			</h2>
			{'outdated' in view && view.outdated && !quiet && <Notice tone="warning" text={view.outdated} />}
			<Body section={section} view={view} />
			<Steps section={section} view={view} />
		</section>
	);
}
