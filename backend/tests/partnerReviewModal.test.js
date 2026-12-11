const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadPage() {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      value: '', disabled: false, textContent: '', innerHTML: '', events: {},
      addEventListener(event, fn) { this.events[event] = fn; }, querySelectorAll: () => [],
    });
    return elements.get(id);
  };
  const api = { get: jest.fn(), post: jest.fn().mockResolvedValue({}) };
  const modal = { show: jest.fn(), hide: () => element('decisionModal').events['hide.bs.modal']() };
  const document = { addEventListener: jest.fn(), getElementById: element };
  const window = { bootstrap: { Modal: { getOrCreateInstance: () => modal } } };
  const signPartnerDecision = jest.fn(async (opts) => {
    const payload = { note: opts.note || '', review_revision: opts.reviewRevision, snapshot_id: opts.snapshotId };
    if (opts.acknowledgeMaterialRisks) payload.acknowledge_material_risks = true;
    await api.post(`/contracts/${opts.contractId}/${opts.action}`, payload);
    return { ok: true };
  });
  const source = fs.readFileSync(path.join(__dirname, '../../frontend/assets/js/pages/partnerApprovals.js'), 'utf8')
    .replace(/^import .*;\r?$/gm, '');
  const page = vm.runInNewContext(`${source}\n decisionRole = 'partner'; decisionUserId = 'partner-id';
    contracts = [{ id: 'first' }, { id: 'second' }];
    setupDecisionButtons(); ({ openDecisionModal });`, { document, window, api, signPartnerDecision, showToast: jest.fn() });
  return { ...page, api, element };
}

function review(id, revision, text = 'Finding', status = 'escalated', snapshot = { id: 'snapshot', sha256: 'snapshot-hash' }) {
  return { contract: { id, status, review_revision: revision, submission_snapshot: snapshot }, findings: [{ text_span: text }] };
}

function verified(id, revision, overrides = {}) {
  return {
    snapshot_id: 'snapshot', stream_id: id, state: 'VERIFIED_THROUGH_CHECKPOINT',
    signing: { snapshot_sha256: 'snapshot-hash', partner_id: 'partner-id', review_revision: revision,
      status: 'VERIFIED_LOCAL_SIGNATURE', associate_name: 'Associate A', signed_at: '2026-01-01' },
    ...overrides,
  };
}

test('decisions wait for findings and send the revision of the displayed review', async () => {
  const { openDecisionModal, api, element } = loadPage();
  let resolveFindings;
  api.get.mockReturnValueOnce(new Promise((resolve) => { resolveFindings = resolve; }));
  api.get.mockResolvedValueOnce(verified('first', '9007199254740993'));
  api.get.mockResolvedValue({ contracts: [] });
  const opening = openDecisionModal('first');
  expect(element('approveBtn').disabled).toBe(true);
  await element('approveBtn').events.click();
  expect(api.post).not.toHaveBeenCalled();
  resolveFindings(review('first', '9007199254740993'));
  await opening;
  expect(element('approveBtn').disabled).toBe(false);
  await element('approveBtn').events.click();
  expect(api.post).toHaveBeenCalledWith('/contracts/first/approve', { note: '', review_revision: '9007199254740993', snapshot_id: 'snapshot' });
});

test('an earlier modal response cannot replace the visible findings or decision revision', async () => {
  const { openDecisionModal, api, element } = loadPage();
  let resolveFirst;
  api.get.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }));
  api.get.mockResolvedValueOnce(review('second', '20', 'Visible finding'));
  api.get.mockResolvedValueOnce(verified('second', '20'));
  api.get.mockResolvedValue({ contracts: [] });
  const first = openDecisionModal('first');
  await openDecisionModal('second');
  resolveFirst(review('first', '10', 'Stale finding'));
  await first;
  expect(element('modalFindingsAccordion').innerHTML).toContain('Visible finding');
  expect(element('modalFindingsAccordion').innerHTML).not.toContain('Stale finding');
  await element('approveBtn').events.click();
  expect(api.post).toHaveBeenCalledWith('/contracts/second/approve', { note: '', review_revision: '20', snapshot_id: 'snapshot' });
});

test('an unwitnessed signature cannot enable decisions', async () => {
  const { openDecisionModal, api, element } = loadPage();
  api.get.mockResolvedValueOnce(review('first', '20')).mockResolvedValueOnce(verified('first', '20', { state: 'PENDING_CHECKPOINT' }));
  await openDecisionModal('first');
  expect(element('approveBtn').disabled).toBe(true);
  expect(element('modalSigningStatus').textContent).toContain('awaiting independent checkpoint');
});

test.each(['failed', 'wrong contract', 'approved'])('keeps decisions disabled when findings are %s', async (state) => {
  const { openDecisionModal, api, element } = loadPage();
  if (state === 'failed') api.get.mockRejectedValueOnce(new Error('Unavailable'));
  else api.get.mockResolvedValueOnce(review(state === 'wrong contract' ? 'second' : 'first', '20', 'Finding', state));
  await openDecisionModal('first');
  for (const id of ['approveBtn', 'rejectBtn', 'requestChangesBtn']) {
    expect(element(id).disabled).toBe(true);
    await element(id).events.click();
  }
  expect(api.post).not.toHaveBeenCalled();
});

test('legacy pending findings remain viewable with all decision buttons disabled', async () => {
  const { openDecisionModal, api, element } = loadPage();
  api.get.mockResolvedValueOnce(review('first', '20', 'Legacy finding', 'escalated', null));
  await openDecisionModal('first');
  expect(element('modalFindingsAccordion').innerHTML).toContain('Legacy finding');
  expect(element('modalFindingsAccordion').innerHTML).toContain('no frozen submission');
  expect(element('approveBtn').disabled).toBe(true);
  await element('approveBtn').events.click();
  expect(api.post).not.toHaveBeenCalled();
});
