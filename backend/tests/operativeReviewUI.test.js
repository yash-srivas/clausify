const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('redline independently reconstructs both the exact original and the proposed wording', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../frontend/assets/js/findingsPanel.js'), 'utf8')
    .replace(/^import .*;\r?$/gm, '').replace('export class FindingsPanel', 'class FindingsPanel')
    .replace('export default FindingsPanel;', 'renderDiffHtml;');
  const render = vm.runInNewContext(source);
  const original = 'Provider may sell client data.\nThe buyer may accept by silence.';
  const proposal = 'Provider shall not sell client data.\nThe buyer shall accept in writing.';
  const html = render(original, proposal);
  expect(html).toMatch(/<del class="redline-del">/);
  expect(html).toMatch(/<ins class="redline-add">/);
  const reconstruct = remove => html.replace(new RegExp(`<${remove}\\b[^>]*>[\\s\\S]*?</${remove}>`, 'g'), '')
    .replace(/<span class="visually-hidden">[^<]*<\/span>/g, '').replace(/<\/?(?:ins|del)\b[^>]*>/g, '');
  expect(reconstruct('ins')).toBe(original);
  expect(reconstruct('del')).toBe(proposal);
  expect(render('word '.repeat(2500), 'replacement '.repeat(2500))).toBe('');
});

test('review cards render numeric source pages and omit quote and redline controls for coverage gaps', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../frontend/assets/js/findingsPanel.js'), 'utf8')
    .replace(/^import .*;\r?$/gm, '').replace('export class FindingsPanel', 'class FindingsPanel')
    .replace('export default FindingsPanel;', 'FindingsPanel;');
  const FindingsPanel = vm.runInNewContext(source);
  const panel = Object.create(FindingsPanel.prototype);
  Object.assign(panel, {
    activeRiskFilter: 'ALL', activeClauseFilter: 'ALL', canSubmit: true,
    contract: { status: 'analyzed', review_revision: '2' },
    findings: [
      { id: 'rule', clause_type: 'non_compete', risk_level: 'HIGH', page: 2, verified: true,
        text_span: 'The supplier may not compete.', analysis_evidence: { status: 'CONFIRMED_FINDING', clause_number: '4',
          confidence: 'exact_text_match', provider: 'mock', method: 'operative_rule' } },
      { id: 'coverage', clause_type: 'auto_renewal', risk_level: null, page: null,
        text_span: '', analysis_evidence: { status: 'NOT_APPLICABLE', provider: 'mock', method: 'coverage_check' } },
    ],
  });
  const content = panel.renderFindingsList();
  const [finding, coverage] = content.split('id="finding-card-coverage"');
  expect(finding).toContain('Clause 4 · Page 2');
  expect(finding).toContain('Exact text match');
  expect(finding).toContain('Edit Clause');
  expect(finding).not.toContain('VISUAL REDLINE');
  expect(coverage).toContain('Not applicable to apparent scope');
  expect(coverage).not.toMatch(/ORIGINAL CONTRACT TEXT|Edit Clause|null RISK|Page null|Delaware/);
});
