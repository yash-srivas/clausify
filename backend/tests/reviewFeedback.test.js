const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { priorRequestChanges } = require('../src/services/reviewFeedback');

test.each([
  [undefined, null],
  [{ id: 'latest', decision: 'approved', evidence_snapshot_id: 'signed' }, null],
  [{ id: 'legacy', decision: 'changes_requested', evidence_snapshot_id: null }, null],
  [{ id: 'recent', decision: 'changes_requested', evidence_snapshot_id: 'signed' }, { approval_id: 'recent', snapshot_id: 'signed' }],
])('selects only the latest decision on the contract', async (latest, expected) => {
  const client = { query: jest.fn().mockResolvedValue({ rows: latest ? [latest] : [] }) };
  await expect(priorRequestChanges(client, 'contract-id')).resolves.toEqual(expected);
  expect(client.query).toHaveBeenCalledWith(expect.stringContaining('WHERE contract_id = $1'), ['contract-id']);
  expect(client.query.mock.calls[0][0]).toContain('ORDER BY decided_at DESC, id DESC LIMIT 1');
});

function workspace() {
  const elements = new Map();
  const document = {
    addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { hidden: true, scrollIntoView: jest.fn() });
      return elements.get(id);
    },
  };
  const source = fs.readFileSync(path.join(__dirname, '../../frontend/assets/js/pages/associateReview.js'), 'utf8')
    .replace(/^import .*;\r?$/gm, '');
  const show = vm.runInNewContext(`${source}\n showPartnerFeedback;`, { document, window: { location: { hash: '#partnerFeedback' } } });
  return { show, element: document.getElementById };
}

const decision = { contract_id: 'contract-id', decision: 'changes_requested', note: 'First line\n<b>Preserve this literal text</b>',
  decided_by_name: 'Partner A', decided_at: '2026-01-02T10:04:51.563Z' };

test('shows the complete saved note as text before resubmission', () => {
  const { show, element } = workspace();
  show({ role: 'associate' }, { id: 'contract-id', status: 'in_review' }, [decision]);
  expect(element('partnerFeedback').hidden).toBe(false);
  expect(element('partnerFeedbackAuthor').textContent).toBe('Partner A');
  expect(element('partnerFeedbackTime').dateTime).toBe(decision.decided_at);
  expect(element('partnerFeedbackNote').textContent).toBe(decision.note);
  expect(element('partnerFeedbackNote').innerHTML).toBeUndefined();
  expect(element('partnerFeedback').scrollIntoView).toHaveBeenCalled();
});

test.each([
  ['associate', 'contract-id', 'approved', [decision]],
  ['partner', 'contract-id', 'in_review', [decision]],
  ['associate', 'different-id', 'in_review', [decision]],
  ['associate', 'contract-id', 'in_review', [{ decision: 'approved' }, decision]],
])('does not label another or obsolete decision as actionable', (role, id, status, approvals) => {
  const { show, element } = workspace();
  show({ role }, { id, status }, approvals);
  expect(element('partnerFeedback').hidden).toBe(true);
});
