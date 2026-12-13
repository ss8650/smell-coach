// The Ruff analyzer adapter. Only src/analysis/ imports it; everything else
// reads the domain types.
export { createRuffAdapter, type RuffAdapter } from './adapter';
export { RuffCli, RUFF_MISSING_MESSAGE, findRuff, type FindRuff } from './cli';
export { DEMO_SMELL_TYPES } from './smellTypes';
export { PREVIEW_NOTE, translateRuff, type RuffRawAnalysis } from './translate';
// Composition (src/extension.ts) wires candidate validation and the adapter's
// comparison into the application; shared code sees only the domain ports.
export { RuffCandidateValidator, type RuffCandidateValidatorOptions } from './validation';
export { compareRuffFindings } from './recognise';
