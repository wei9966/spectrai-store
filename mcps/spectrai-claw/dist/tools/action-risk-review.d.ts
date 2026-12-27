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
export interface WindowsRiskLabelNode {
    name?: string;
    label?: string;
    automationId?: string;
    text?: string;
    value?: string;
}
/**
 * Accessible labels for Windows nodes. `text` is often UIA `ValuePattern`
 * data (e.g. a filename in a ComboBox), so it only counts when it is not the
 * control's value — otherwise `how-to-delete-a-folder.txt` would turn an
 * ordinary expand into REVIEW_REQUIRED.
 */
export declare function windowsRiskLabels(node: WindowsRiskLabelNode): Array<string | undefined>;
export declare function reviewSemanticActionRisk(input: SemanticActionRiskInput): SemanticActionRisk | null;
export interface BatchRiskCandidate {
    stepIndex: number;
    action: string;
    labels: Array<string | undefined | null>;
}
/**
 * Every unapproved risky step, in order. Approving one step must never
 * green-light a different risky step in the same batch.
 */
export declare function collectUnapprovedBatchRisks<T extends BatchRiskCandidate>(candidates: T[], approvedStepIndexes: readonly number[]): Array<T & {
    risk: SemanticActionRisk;
}>;
