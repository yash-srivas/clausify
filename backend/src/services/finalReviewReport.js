const QRCode = require('qrcode');
const { SHA, sha256, requireEvidence } = require('./evidenceFormat');
const { buildQrCertificateText } = require('./qrCertificate');
const { materialFindings, sourceReviewRequired: sourceWarning } = require('./finalReviewPolicy');
const { createLayout, MAX_REPORT } = require('./finalDossierLayout');

const VERSION = '2.1';
const NOT_RECORDED = 'Not recorded';
const actionNames = {
  contract_uploaded: 'Original PDF uploaded', evidence_baseline: 'Evidence tracking started',
  analysis_published: 'Analysis published', review_submitted: 'Frozen review submitted',
  finding_status_changed: 'Finding disposition changed', finding_rewrite_changed: 'Replacement changed',
  finding_comment_added: 'Finding comment added', partner_decision: 'Partner decision', analysis_requested: 'Analysis requested',
};
const dispositions = {
  open: 'OPEN — No Associate disposition recorded.',
  accepted: 'ACCEPTED — The Associate marked the finding accepted in this review.',
  dismissed: 'DISMISSED — The Associate excluded the finding from the review recommendations.',
};
const supplementaryTitles = { record_retention: 'Lawful record retention', survival: 'Survival after termination', invoice_disputes: 'Invoice dispute safeguards' };
const category = finding => supplementaryTitles[finding.clause_type] || finding.template_clause_title || String(finding.clause_type || 'Uncategorized').replaceAll('_', ' ');
const short = (value, max = 115) => !value ? NOT_RECORDED : (value.length > max ? value.slice(0, max).trimEnd() + '…' : value).replace(/\s+/g, ' ');
const ref = value => value ?? NOT_RECORDED;
const labelDecision = value => ({ approved: 'Approved', rejected: 'Rejected', changes_requested: 'Request Changes' }[value] || ref(value));
const placeholder = value => typeof value === 'string' && /^(?:(?:strict compliance revision|mutual commercial revision):\s*)?(?:standard benchmark clause recommended|no meaningful (?:rewrite|replacement)|n\/a)[.\s]*$/i.test(value.trim());
const proposal = value => placeholder(value) ? value + '\nStored placeholder; no usable clause was proposed.' : value;
const date = value => value ? value.replace('T', ' ').replace(/\.\d+Z$/, 'Z').replace(/Z$/, ' UTC') : NOT_RECORDED;
const idSummary = list => list.length ? list.map(item => 'F' + String(item.number).padStart(2, '0')).join(', ') : 'None recorded';
const isSafeguard = finding => finding.analysis_evidence?.status === 'SATISFACTORY_REVIEW';
const excerptRef = finding => finding.analysis_evidence?.source_segments?.length > 1
  ? 'Pages ' + finding.analysis_evidence.source_segments[0].page + '–' + finding.analysis_evidence.source_segments.at(-1).page
  : finding.page == null ? 'No source' : 'Page ' + finding.page;

async function createFinalReport(verified, decision) {
  const { snapshot, signingStatus, result } = verified;
  const { approvalId, decidedAt, partner, note, finalRevision, sequence, history = [], receipt, exceptions = [] } = decision;
  const contract = snapshot.contract;
  const analysis = snapshot.analysis?.publication;
  const benchmark = snapshot.benchmark;
  const provider = analysis?.provider;
  const findingNumbers = new Map(snapshot.findings.map((finding, i) => [finding.id, 'F' + String(i + 1).padStart(2, '0')]));
  const title = contract.title || contract.original_filename || 'Untitled contract';
  const documentRef = 'CLR-' + approvalId;
  const risk = contract.overall_risk_score == null ? (analysis?.context?.score_state === 'no_supported_risks' ? 'No scored risks detected' : (analysis?.context?.score_state === 'insufficient_coverage' ? 'Insufficient evidence to score' : NOT_RECORDED))
    : String(contract.overall_risk_score) + '/100' + (analysis?.risk_band ? ' · ' + analysis.risk_band : '');
  const final = labelDecision(decision.decision);
  const approved = decision.decision === 'approved';
  const decisionCaption = approved ? 'Internal workflow approval' : 'Internal workflow rejection';
  const organization = signingStatus.organization_name || contract.organization_id;
  const material = materialFindings(snapshot.findings);
  const exceptionIds = new Set(exceptions);
  const acknowledged = material.filter(item => exceptionIds.has(item.id));
  const count = (key, value) => snapshot.findings.filter(finding => finding[key] === value && (finding.risk_level != null || !finding.analysis_evidence)).length;
  const unscored = snapshot.findings.filter(finding => finding.analysis_evidence && finding.risk_level == null).length;
  const satisfactory = snapshot.findings.filter(f => f.analysis_evidence?.status === 'SATISFACTORY_REVIEW').length;
  const observations = snapshot.findings.filter(f => f.analysis_evidence?.status === 'OBSERVATION').length;
  const warnings = unscored - satisfactory - observations;
  const edits = snapshot.findings.flatMap((finding, i) => finding.associate_replacement != null
    ? [{ number: i + 1, id: finding.id, category: category(finding) }] : []);
  const namedFindings = list => list.length ? list.slice(0, 6).map(item => idSummary([item]) + ' ' + short(item.category, 65)).join('; ') +
    (list.length > 6 ? '. See the risk register for all entries.' : '') : 'None recorded';
  const residual = material.length ? `${material.length} material findings; ${material.filter(item => item.disposition === 'open').length} OPEN at submission; ${acknowledged.length} explicitly acknowledged.`
    : satisfactory ? `${satisfactory} satisfactory checks; no material items recorded.` : 'No material items recorded in this review.';
  const conclusion = !approved ? `The Partner rejected this frozen review.${material.length ? ' Outstanding material findings: ' + namedFindings(material) + '.' : ''} See the recorded rationale in section 7.`
    : material.length ? `The Partner approved this review with residual exposure. Recorded acknowledgments: ${namedFindings(acknowledged)}. Review acknowledgments do not change the contract.`
      : satisfactory ? `The Partner approved the frozen review. The screen recorded ${satisfactory} satisfactory checks${count('status', 'open') ? ' and outstanding findings in the register' : ''}. This review does not establish legal compliance.`
        : 'The Partner approved the frozen review. Consult the register for the scope of the recorded assessment.';
  const layout = createLayout({ title, date: decidedAt, documentRef, version: VERSION, organization });
  const { cover, field, heading, text, table, toc } = layout;
  try {
    cover();
    field('Classification', provider === 'mock' ? 'Confidential · Internal demonstration · Mock analysis' : 'Confidential · Internal legal review');
    field('Final workflow decision', decisionCaption);
    field('Overall recorded risk', risk);
    field('Residual exposure', residual);
    field('Issued / report version', date(decidedAt) + ' / ' + VERSION);
    field('Report reference', documentRef);
    const snapshotId = verified.result?.snapshot_id;
    const snapshotSha = verified.result?.snapshot_sha256;
    if (snapshotId && snapshotSha) {
      const baseUrl = (process.env.APP_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
      const qrPayload = buildQrCertificateText({
        snapshotId,
        snapshotSha256: snapshotSha,
        pdfSha256: verified.pdf?.sha256,
        reportRef: documentRef,
        contractTitle: title,
        overallRiskScore: contract.overall_risk_score,
        status: decision.decision,
        reviewRevision: finalRevision,
        associateName: signingStatus.associate_name,
        associateEmail: signingStatus.associate_email,
        associateFingerprint: signingStatus.credential_sha256,
        partnerName: partner?.name,
        partnerDecision: decision.decision,
        partnerSigned: Boolean(decision.partnerSigned),
        baseUrl,
      });
      const qrPng = await QRCode.toBuffer(qrPayload, {
        width: 240,
        margin: 1,
        errorCorrectionLevel: 'M',
        color: { dark: '#10243B', light: '#FFFFFF' },
      });
      layout.qrBlock(qrPng, 'SCAN TO VIEW & VERIFY CERTIFICATE',
        'Scan with any phone camera to view signed Associate & Partner details, risk score, and SHA-256 fingerprints offline.');
    }
    const contents = toc();
    layout.newPage();
    heading('1. Executive summary', 'summary');
    text('Internal assessment of the identified original PDF, based on the recorded analysis, frozen Associate review and final Partner workflow decision.');
    field('Contract reviewed', title);
    field('Recorded risk', risk + ' · ' + (snapshot.findings.length - unscored) + ' scored findings: ' +
      ['HIGH', 'MEDIUM', 'LOW'].map(level => level + ' ' + count('risk_level', level)).join(' / ') +
      (satisfactory ? ' · ' + satisfactory + ' satisfactory checks' : '') + (observations ? ' · ' + observations + ' unscored observations' : '') +
      (warnings ? ' · ' + warnings + ' coverage or verification items' : ''));
    field('Associate dispositions', ['open', 'accepted', 'dismissed'].map(status => status.toUpperCase() + ' ' + count('status', status)).join(' / '));
    field('Material findings for Partner attention', namedFindings(material));
    if (satisfactory) field('Examples of recorded safeguards', snapshot.findings.filter(isSafeguard).slice(0, 3).map(finding =>
      `${category(finding)} (${excerptRef(finding)})`).join(' · '));
    field('Significant Associate amendments', namedFindings(edits));
    field('Decision implications', conclusion);
    if (note) field('Rationale summary · full wording in section 7', short(note, 220));
    field('Decision scope', 'This internal workflow decision covers the signed review. Legal adoption of proposed wording was not recorded.');
    const score = analysis?.context?.score_calculation;
    if (score) field('How this score was calculated', score.contributions.length
      ? `Highest confirmed severity per category (HIGH 45, MEDIUM 6, LOW 2). ${score.raw_points} raw points${score.capped ? '; capped at 100' : ''}. ` +
        score.contributions.map(item => `${item.category.replaceAll('_', ' ')} ${item.points}`).join(', ') + '. Unscored checks contribute no points.'
      : 'No confirmed contributions. The system does not assign a numerical score when there is nothing supported to score.');

    heading('2. Contract and analysis context', 'context');
    field('Contract / organization reference', contract.id + ' / ' + ref(contract.organization_id));
    const profile = analysis?.context?.extracted_profile;
    if (profile && Object.keys(profile).length) field('Extracted contract profile · confirm against the original', Object.entries(profile).map(([label, entry]) =>
      `${label.replaceAll('_', ' ')}: ${entry.text} (p. ${entry.page})`).join('\n'));
    field('Original PDF / source pages', ref(contract.original_filename) + ' / ' + ref(contract.page_count));
    field('Original PDF SHA-256', verified.pdf.sha256);
    field('Analysis date / source publication event', date(contract.analyzed_at) + ' / ' + ref(snapshot.analysis?.event_sequence));
    const ground = analysis?.context;
    const playbook = ground?.playbook;
    field('Playbook / version', ref(playbook?.name || benchmark?.name_at_submission) + ' / ' + ref(playbook?.version || analysis?.template_version || benchmark?.version_at_submission));
    field('Playbook reference / jurisdiction', ref(playbook?.id || benchmark?.id) + ' / ' + ref(playbook?.jurisdiction || analysis?.template_jurisdiction));
    if (playbook?.provenance) field('Playbook provenance', playbook.provenance);
    if (ground?.contract_law || ground?.benchmark_law) field('Jurisdiction compatibility',
      'Contract: ' + ref(ground.contract_law) + ' · Courts: ' + ref(ground.contract_forum) + ' · Benchmark: ' +
      ref(ground.benchmark_law) + ' · ' + ground.jurisdiction_status.replaceAll('_', ' '));
    field('Analysis mode / model / rules', [provider === 'mock' ? 'Mock · deterministic demonstration' : ref(provider),
      ref(analysis?.model), ref(analysis?.quality_policy), ref(analysis?.prompt_version)].join(' / '));
    if (!analysis?.quality_policy) field('Historical analysis warning',
      'This submission predates evidence-grounding controls. Review each recorded excerpt against the original PDF and confirm that it supports the explanation and severity.');
    field('Scope', 'Clause retrieval and source checks screen selected text. Benchmark language expresses organizational policy. Legal obligations and applicability require separate review.');

    heading('3. Executive risk register', 'register');
    const issues = snapshot.findings.filter(finding => !isSafeguard(finding));
    if (!issues.length) text('No risks or review observations were recorded in the frozen submission.');
    else table([['Finding / category', .19], ['Result / source', .14], ['Recorded issue (summary)', .26],
      ['Disposition', .13], ['Amended', .09], ['State / exception', .19]], issues.map(finding => [
      findingNumbers.get(finding.id) + '\n' + short(category(finding), 76),
      (finding.risk_level || 'Observation') + '\n' + excerptRef(finding),
      short(finding.reason), finding.analysis_evidence?.status === 'SATISFACTORY_REVIEW' ? '—' : String(ref(finding.status)).toUpperCase(), finding.associate_replacement == null ? 'No' : 'Yes',
      (finding.analysis_evidence?.status === 'SATISFACTORY_REVIEW' ? 'Safeguard noted' : finding.status === 'open' ? 'Unresolved' : 'Review recorded') + '\n' + (exceptionIds.has(finding.id) ? 'Ack. recorded' : 'No ack. recorded'),
    ]));

    heading('4. Clause-by-clause analysis', 'clauses');
    if (satisfactory) {
      heading('Satisfactory safeguards');
      table([['Review item', .37], ['Source', .19], ['Safeguard observed', .44]], snapshot.findings.filter(isSafeguard).map(finding => [
        findingNumbers.get(finding.id) + ' · ' + category(finding), [finding.analysis_evidence?.clause_number && 'Clause ' + finding.analysis_evidence.clause_number,
          excerptRef(finding)].filter(Boolean).join(' · '), short(finding.reason, 155),
      ]));
    }
    for (const finding of snapshot.findings.filter(finding => !isSafeguard(finding) || finding.comments?.length)) {
      const number = findingNumbers.get(finding.id);
      heading(number + ' · ' + category(finding));
      field('Finding reference / recorded severity', ref(finding.id) + ' / ' + ref(finding.risk_level));
      if (finding.analysis_evidence) field('Analysis state / source provenance', [finding.analysis_evidence.status,
        finding.analysis_evidence.clause_number && 'Clause ' + finding.analysis_evidence.clause_number,
        finding.analysis_evidence.confidence, finding.analysis_evidence.provider, finding.analysis_evidence.method].filter(Boolean).join(' / '));
      if (finding.analysis_evidence?.source_segments) {
        for (const segment of finding.analysis_evidence.source_segments) field('Source excerpt — PDF page ' + segment.page, segment.text, { exact: true });
      } else if (finding.text_span || !finding.analysis_evidence) {
        field(sourceWarning(finding) ? 'Recorded excerpt — source requires human review' : 'Source excerpt — PDF page ' + ref(finding.page), finding.text_span, { exact: true });
      }
      if (sourceWarning(finding)) field('Source-quality warning', 'The record does not support treating this text as a verified clause. Check the original PDF and confirm the claimed issue.');
      field('Benchmark reference', [finding.template_clause_title, finding.template_clause_id, analysis?.template_version || benchmark?.version_at_submission]
        .filter(Boolean).join(' / '));
      field('Review explanation / ' + ref(finding.source), finding.reason, { exact: true });
      for (const related of finding.analysis_evidence?.related_checks || []) field(`Related · Clause ${related.clause_number} · Page ${related.page}`, related.reason);
      if (finding.original_suggested_rewrite && finding.original_suggested_rewrite !== finding.suggested_rewrite) {
        field('Original AI suggestion', proposal(finding.original_suggested_rewrite), { exact: true });
      }
      if (finding.suggested_rewrite) field(({ draft_requires_values: 'Draft proposal · agree bracketed values', contractual_replacement: 'Contractual proposal' })[finding.analysis_evidence?.proposal_kind] || 'AI or benchmark proposal', proposal(finding.suggested_rewrite), { exact: true });
      if (finding.analysis_evidence?.negotiation_guidance) field('Negotiation guidance', finding.analysis_evidence.negotiation_guidance);
      if (finding.associate_replacement != null) {
        field('Associate-edited replacement (final proposal in review)', finding.associate_replacement, { exact: true });
        field('Amendment author / time / revision', [finding.associate_editor_name || finding.associate_edited_by, date(finding.associate_edited_at),
          finding.associate_edit_revision].filter(Boolean).join(' / '));
      }
      if (finding.analysis_evidence?.status !== 'SATISFACTORY_REVIEW') field('Disposition and legal adoption', (dispositions[finding.status] || NOT_RECORDED) +
        ' Legal adoption of any proposed wording: not recorded.');
      for (const comment of finding.comments || []) {
        field('Review comment · ' + ref(comment.user_name || comment.user_id) + ' · ' + date(comment.created_at), comment.body, { exact: true });
      }
      const related = history.filter(event => event.affected?.finding_id === finding.id);
      if (related.length) field('Finding change references', related.map(event => 'E' + event.sequence).join(', '));
      if (exceptionIds.has(finding.id)) field('Partner acknowledgment', 'Material risk acknowledged at final approval. See the decision rationale in section 7.');
    }

    heading('5. Review and revision history', 'timeline');
    const milestones = history.filter(event => ['evidence_baseline', 'contract_uploaded', 'analysis_published', 'review_submitted', 'partner_decision'].includes(event.action));
    if (!milestones.length) text('Earlier workflow milestones were not recorded in the available evidence.');
    for (const event of milestones) {
      field('E' + event.sequence + ' / ' + (actionNames[event.action] || event.action) + ' / ' + date(event.changes?.decided_at || event.recorded_at),
        [event.actor?.role, event.changes?.actor_name || event.actor?.id, 'revision ' + event.revision_after,
          event.affected?.snapshot_id && 'snapshot ' + event.affected.snapshot_id,
          event.changes?.decision && labelDecision(event.changes.decision)].filter(Boolean).join(' · '));
      if (event.action === 'partner_decision') field('Partner feedback · ' + ref(event.affected.approval_id), event.historyNote, { exact: true });
      if (event.action === 'review_submitted') field('Submission evidence',
        (event.changes?.signing_proof_sha256 ? 'Individual signature recorded' : 'Individual signature not recorded') +
        ' · Snapshot SHA-256 ' + ref(event.changes?.snapshot_sha256));
    }
    field('Final decision / E' + ref(sequence), final + ' · ' + date(decidedAt) + ' · revision ' + finalRevision);
    field('History coverage', 'Section 9 identifies recorded edits and references. Earlier feedback is linked to its own submission. Finding-specific instructions appear only where the record supports that relationship.');

    heading('6. Associate signature', 'signature');
    field('Signer / role / organization', ref(signingStatus.associate_name) + ' / ' + ref(signingStatus.role || 'associate') + ' / ' + ref(organization));
    field('Authenticated account reference / signing time', signingStatus.associate_id + ' / ' + date(signingStatus.signed_at));
    field('Frozen revision / snapshot', snapshot.pending_review_revision + ' / ' + result.snapshot_id);
    field('Snapshot SHA-256', signingStatus.snapshot_sha256);
    field('Original contract SHA-256', verified.pdf.sha256);
    field('Mechanism / public key fingerprint', 'Browser ECDSA P-256 with SHA-256. Key fingerprint: ' + ref(signingStatus.credential_sha256));
    field('Identity and verification', ref(signingStatus.status) + ' · Organization account, fresh email code and individual registered browser key. Identity certification by an external provider was not recorded.');

    heading('7. Partner decision and sign-off', 'decision');
    field('Decision / decision-maker', final + ' / ' + ref(partner.name) + ' · Partner · ' + partner.id);
    field('Decision time / reference', date(decidedAt) + ' / ' + approvalId);
    field('Linked signed submission / revision', result.snapshot_id + ' / ' + snapshot.pending_review_revision);
    field('Partner comments and rationale', note, { exact: true });
    field('Material findings / acknowledged exceptions', idSummary(material) + ' / ' + idSummary(material.filter(item => exceptionIds.has(item.id))));
    field('Sign-off scope', 'The Partner recorded an electronic workflow decision against the identified submission. See the independent evidence record for its verification.');

    heading('8. Evidence and verification', 'evidence');
    field('Witness at decision time', ref(result.state) + ' · sequence ' + ref(result.checkpoint_sequence) + ' · stream ' + ref(result.stream_id));
    field('Witness store / receipt timestamp', ref(receipt?.store_id) + ' / ' + date(receipt?.timestamp));
    field('Witnessed chain head SHA-256', result.chain_head);
    field('Decision-event reference', 'E' + ref(sequence) + ' / ' + (approved ? 'approval ' : 'rejection ') + approvalId +
      '. The witness above predates issuance. Verify the final decision and artifact against the later checkpoint in Clausify.');
    const evidence = '/api/contracts/' + contract.id + '/evidence/' + result.snapshot_id;
    field('Authenticated verification / evidence export', evidence + '/verify\n' + evidence + '/export');
    field('Report artifact / version', documentRef + ' / ' + VERSION + '. The artifact digest is recorded separately in final decision evidence and served in the verification manifest.');

    heading('9. Conclusions, limitations and event appendix', 'appendix');
    field('Recorded conclusion', conclusion);
    field('Glossary', 'OPEN: no Associate disposition. ACCEPTED: finding accepted in the review. DISMISSED: finding excluded from recommendations. Checkpoint: independently retained evidence-chain reference.');
    field('Evidence limitations', 'Frozen comments are reproduced under their findings. Earlier comment bodies and superseded wording may only be represented by change digests in the event chain.');
    // The timeline already records milestones; the appendix adds the granular review changes.
    for (const event of history.filter(item => !milestones.includes(item))) {
      const who = [event.actor?.role, event.changes?.actor_name || event.actor?.id].filter(Boolean).join(' ') || 'System / actor not recorded';
      const change = event.action === 'finding_status_changed' ? [event.changes?.before, event.changes?.after].filter(Boolean).join(' → ') : '';
      text([`E${event.sequence} · ${actionNames[event.action] || event.action} · rev ${event.revision_after}`, date(event.recorded_at), who, change,
        event.affected?.finding_id && (findingNumbers.get(event.affected.finding_id) || event.affected.finding_id)].filter(Boolean).join(' / '), { size: 9.5, gap: 4 });
    }
    return await layout.finish(contents);
  } catch (error) {
    layout.abort();
    throw error;
  }
}

function finalReportMetadata(event) {
  if (!event?.changes?.final_report_sha256) return null;
  return {
    version: event.changes.final_report_version || '1.0',
    issued_at: event.changes.decided_at || event.recorded_at,
    historical: !event.changes.final_report_version,
  };
}

async function loadFinalReport(client, snapshotId, decision, event) {
  if (!decision || decision.decision === 'changes_requested') {
    throw Object.assign(new Error('A finalized decision is required for this report'), { status: 404, code: 'FINAL_REPORT_NOT_FOUND' });
  }
  const { rows: [report] } = await client.query(
    'SELECT pdf_bytes, pdf_sha256 FROM public.final_review_reports WHERE snapshot_id=$1 AND approval_id=$2', [snapshotId, decision.id]);
  requireEvidence(report && Buffer.isBuffer(report.pdf_bytes) && report.pdf_bytes.length <= MAX_REPORT &&
    report.pdf_bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) && SHA.test(report.pdf_sha256) &&
    report.pdf_sha256 === event?.changes?.final_report_sha256 && sha256(report.pdf_bytes) === report.pdf_sha256,
  'Final report failed evidence verification');
  return report;
}

module.exports = { createFinalReport, loadFinalReport, finalReportMetadata, VERSION };
