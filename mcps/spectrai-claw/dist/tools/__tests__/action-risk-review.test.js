import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { listTools } from '../registry.js';
import { registerSemanticDesktopTools } from '../semantic-desktop-tools.js';
import { reviewSemanticActionRisk } from '../action-risk-review.js';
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
    it('matches word-separated automation ids like btn_delete', () => {
        const risk = reviewSemanticActionRisk({ action: 'click', labels: ['Confirm', 'btn_delete'] });
        assert.equal(risk?.category, 'destructive');
        assert.equal(risk?.evidence, 'btn_delete');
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
    it('exposes allowRiskyAction on desktop_act and desktop_batch schemas', () => {
        for (const name of ['desktop_act', 'desktop_batch']) {
            const tool = listTools().find(t => t.name === name);
            assert.ok(tool, `${name} should be registered`);
            assert.equal(tool.inputSchema.properties.allowRiskyAction.type, 'boolean');
        }
    });
});
