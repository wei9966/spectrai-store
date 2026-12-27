/**
 * Guardian-lite preflight for semantic desktop actions.
 *
 * Skydive clears every action through a safety check before the local
 * executor runs it; Claw has no remote reviewer, so this deterministic
 * preflight pauses only on elements whose accessible name is unmistakably
 * destructive or commits an external side effect. The caller must confirm
 * with the user and explicitly opt in with allowRiskyAction.
 */
export type SemanticRiskCategory = 'destructive' | 'external_commit';
export interface SemanticActionRisk {
    level: 'high';
    category: SemanticRiskCategory;
    rule: 'destructive_verb' | 'external_commit_verb';
    matched: string;
    evidence: string;
    reason: string;
    next: string;
}
export interface SemanticActionRiskInput {
    action: string;
    /** User-visible accessible names plus automation ids, in priority order. */
    labels: Array<string | undefined | null>;
}
export declare function reviewSemanticActionRisk(input: SemanticActionRiskInput): SemanticActionRisk | null;
