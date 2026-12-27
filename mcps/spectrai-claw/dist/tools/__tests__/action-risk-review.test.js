import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { listTools } from '../registry.js';
import { registerSemanticDesktopTools } from '../semantic-desktop-tools.js';
import { collectUnapprovedBatchRisks, reviewSemanticActionRisk, windowsRiskLabels } from '../action-risk-review.js';
describe('semantic action risk preflight', () => {
    before(() => {
        if (!listTools().some(t => t.name === 'desktop_act'))
            registerSemanticDesktopTools();
    });
    it('allows benign element labels', () => {
        for (const label of ['Apply', 'Save', 'Next', 'Cancel', 'Search', '打开', '保存']) {
            assert.equal(reviewSemanticActionRisk({ action: 'click', labels: [label] }), null, label);
        }
    });
    it('flags destructive labels in English and Chinese', () => {
        const en = reviewSemanticActionRisk({ action: 'click', labels: ['Delete permanently'] });
        assert.equal(en?.level, 'high');
        assert.equal(en?.category, 'destructive');
        assert.equal(en?.rule, 'destructive_verb');
        assert.equal(en?.matched, 'Delete');
        assert.match(en?.reason ?? '', /Delete permanently/);
        assert.match(en?.next ?? '', /allowRiskyAction=true/);
        const zh = reviewSemanticActionRisk({ action: 'invoke', labels: ['删除文件'] });
        assert.equal(zh?.category, 'destructive');
        assert.equal(zh?.matched, '删除');
    });
    it('matches word-separated and camelCase automation ids', () => {
        for (const id of ['btn_delete', 'deleteButton', 'ConfirmDelete', 'DELETE_BUTTON']) {
            const risk = reviewSemanticActionRisk({ action: 'click', labels: ['Confirm', id] });
            assert.equal(risk?.category, 'destructive', id);
            assert.equal(risk?.evidence, id);
        }
    });
    it('does not treat a UIA control value echoed into text as an action label', () => {
        const labels = windowsRiskLabels({
            name: 'Recent files',
            automationId: 'recentCombo',
            text: 'how-to-delete-a-folder.txt',
            value: 'how-to-delete-a-folder.txt',
        });
        assert.equal(labels.includes('how-to-delete-a-folder.txt'), false);
        assert.equal(reviewSemanticActionRisk({ action: 'click', labels }), null);
        // A real visible text label on a textless control still counts.
        assert.equal(reviewSemanticActionRisk({
            action: 'click',
            labels: windowsRiskLabels({ text: 'Delete' }),
        })?.category, 'destructive');
    });
    it('flags external-commit labels', () => {
        const en = reviewSemanticActionRisk({ action: 'click', labels: ['Submit payment'] });
        assert.equal(en?.category, 'external_commit');
        assert.equal(en?.rule, 'external_commit_verb');
        assert.match(en?.reason ?? '', /Submit payment/);
        const zh = reviewSemanticActionRisk({ action: 'click', labels: ['发送消息'] });
        assert.equal(zh?.category, 'external_commit');
        assert.equal(zh?.matched, '发送');
    });
    it('does not preflight value edits or read-only intent', () => {
        assert.equal(reviewSemanticActionRisk({ action: 'setValue', labels: ['Delete'] }), null);
        assert.equal(reviewSemanticActionRisk({ action: 'clear', labels: ['Delete'] }), null);
    });
    it('ignores empty and undefined labels', () => {
        assert.equal(reviewSemanticActionRisk({ action: 'click', labels: [undefined, null, '', '   '] }), null);
    });
    it('batch approval covers only the approved step index, never other risky steps', () => {
        const steps = [
            { stepIndex: 0, action: 'click', labels: ['Send'] },
            { stepIndex: 1, action: 'click', labels: ['Delete'] },
            { stepIndex: 2, action: 'setValue', labels: ['Delete'] },
        ];
        assert.deepEqual(collectUnapprovedBatchRisks(steps, []).map(r => r.stepIndex), [0, 1]);
        assert.deepEqual(collectUnapprovedBatchRisks(steps, [0]).map(r => r.stepIndex), [1]);
        assert.deepEqual(collectUnapprovedBatchRisks(steps, [0, 1]), []);
    });
    it('exposes allowRiskyAction on desktop_act and per-step allowRiskySteps on desktop_batch', () => {
        const act = listTools().find(t => t.name === 'desktop_act');
        assert.ok(act);
        assert.equal(act.inputSchema.properties.allowRiskyAction.type, 'boolean');
        const batch = listTools().find(t => t.name === 'desktop_batch');
        assert.ok(batch);
        assert.equal(batch.inputSchema.properties.allowRiskyAction, undefined);
        assert.equal(batch.inputSchema.properties.allowRiskySteps.type, 'array');
        assert.equal(batch.inputSchema.properties.allowRiskySteps.items.type, 'integer');
    });
});
