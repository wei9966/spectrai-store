/**
 * Guardian-lite preflight for semantic desktop actions.
 *
 * Skydive clears every action through a safety check before the local
 * executor runs it; Claw has no remote reviewer, so this deterministic
 * preflight pauses only on elements whose accessible name is unmistakably
 * destructive or commits an external side effect. The caller must confirm
 * with the user and explicitly opt in with allowRiskyAction.
 */

export type SemanticRiskCategory = 'destructive' | 'external_commit'

export interface SemanticActionRisk {
  level: 'high'
  category: SemanticRiskCategory
  rule: 'destructive_verb' | 'external_commit_verb'
  matched: string
  evidence: string
  reason: string
  next: string
}

const RISKY_ACTIONS = new Set(['click', 'invoke', 'toggle', 'select', 'expandCollapse'])

const DESTRUCTIVE_EN = /\b(delete|remove|erase|wipe|purge|uninstall|reset|revoke|format|destroy|discard|truncate)\b/i
const DESTRUCTIVE_ZH = /删除|移除|清除|清空|格式化|卸载|注销|重置|销毁|擦除|永久删除/

const EXTERNAL_EN = /\b(submit|send|publish|pay|purchase|buy|checkout|transfer|subscribe|donate)\b/i
const EXTERNAL_ZH = /提交|发送|发布|付款|支付|购买|下单|结账|转账|订阅|确认支付|确认订单/

export interface SemanticActionRiskInput {
  action: string
  /** User-visible accessible names plus automation ids, in priority order. */
  labels: Array<string | undefined | null>
}

export interface WindowsRiskLabelNode {
  name?: string
  label?: string
  automationId?: string
  text?: string
  value?: string
}

/**
 * Accessible labels for Windows nodes. `text` is often UIA `ValuePattern`
 * data (e.g. a filename in a ComboBox), so it only counts when it is not the
 * control's value — otherwise `how-to-delete-a-folder.txt` would turn an
 * ordinary expand into REVIEW_REQUIRED.
 */
export function windowsRiskLabels(node: WindowsRiskLabelNode): Array<string | undefined> {
  const labels: Array<string | undefined> = [node.name, node.label, node.automationId]
  if (node.text && node.text !== node.value) labels.push(node.text)
  return labels
}

/** Split `btn_delete`, `deleteButton` and `DeleteID` into word-separated evidence. */
function humanizeAutomationLabel(raw: string): string {
  return raw
    .replace(/[_\-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
}

export function reviewSemanticActionRisk(input: SemanticActionRiskInput): SemanticActionRisk | null {
  if (!RISKY_ACTIONS.has(input.action)) return null

  for (const raw of input.labels) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const evidence = humanizeAutomationLabel(trimmed)

    const destructive = DESTRUCTIVE_EN.exec(evidence) ?? DESTRUCTIVE_ZH.exec(evidence)
    if (destructive) {
      return {
        level: 'high',
        category: 'destructive',
        rule: 'destructive_verb',
        matched: destructive[0],
        evidence: trimmed,
        reason: `Semantic action "${input.action}" targets an element labelled "${trimmed}", which the preflight classifies as destructive.`,
        next: 'Confirm this exact action with the user. If they approve, retry this single desktop_act with allowRiskyAction=true (or, in desktop_batch, pass only its step index in allowRiskySteps). The ref must still be fresh.',
      }
    }

    const external = EXTERNAL_EN.exec(evidence) ?? EXTERNAL_ZH.exec(evidence)
    if (external) {
      return {
        level: 'high',
        category: 'external_commit',
        rule: 'external_commit_verb',
        matched: external[0],
        evidence: trimmed,
        reason: `Semantic action "${input.action}" targets an element labelled "${trimmed}", which the preflight classifies as committing an external side effect.`,
        next: 'Confirm sending/publishing/paying with the user. If they approve, retry this single desktop_act with allowRiskyAction=true (or, in desktop_batch, pass only its step index in allowRiskySteps). The ref must still be fresh.',
      }
    }
  }

  return null
}

export interface BatchRiskCandidate {
  stepIndex: number
  action: string
  labels: Array<string | undefined | null>
}

/**
 * Every unapproved risky step, in order. Approving one step must never
 * green-light a different risky step in the same batch.
 */
export function collectUnapprovedBatchRisks<T extends BatchRiskCandidate>(
  candidates: T[],
  approvedStepIndexes: readonly number[],
): Array<T & { risk: SemanticActionRisk }> {
  const approved = new Set(approvedStepIndexes)
  const blocked: Array<T & { risk: SemanticActionRisk }> = []
  for (const candidate of candidates) {
    if (approved.has(candidate.stepIndex)) continue
    const risk = reviewSemanticActionRisk({ action: candidate.action, labels: candidate.labels })
    if (risk) blocked.push({ ...candidate, risk })
  }
  return blocked
}
