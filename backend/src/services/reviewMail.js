const { withTransaction } = require('./contractWorkflow');
const { validAddress, createRelay, deliveryFailure, failure } = require('./smtpRelay');

const notices = {
  submitted: 'A signed contract review is waiting for your verification.',
  changes_requested: 'The Partner requested changes to a submitted contract review.',
  approved: 'The Partner approved a submitted contract review.',
  rejected: 'The Partner rejected a submitted contract review.',
};
const MAX_ATTEMPTS = 10;
let defaultRelay;
function send(to, subject, text, messageId) {
  if (!defaultRelay) {
    const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM, NODE_ENV } = process.env;
    if (!SMTP_HOST && NODE_ENV !== 'production' && NODE_ENV !== 'test') {
      defaultRelay = {
        async send(recipient, mailSubject, mailText) {
          console.log(`\n[DEV MAIL / OTP] To: ${recipient} | Subject: ${mailSubject}\n${mailText}\n`);
        },
      };
    } else if (['127.0.0.1', 'localhost'].includes(SMTP_HOST) && Number(SMTP_PORT) === 1025 && NODE_ENV !== 'production') {
      const nodemailer = require('nodemailer');
      const localTransport = nodemailer.createTransport({ host: SMTP_HOST, port: 1025, secure: false, ignoreTLS: true });
      const fromAddr = SMTP_FROM || 'clausify@local.dev';
      defaultRelay = {
        async send(recipient, mailSubject, mailText, msgId) {
          await localTransport.sendMail({ from: fromAddr, to: recipient, subject: mailSubject, text: mailText, ...(msgId ? { messageId: msgId } : {}) });
        },
      };
    } else {
      defaultRelay = createRelay({ host: SMTP_HOST, port: Number(SMTP_PORT || 587), user: SMTP_USER,
        password: SMTP_PASSWORD, from: SMTP_FROM });
    }
  }
  return defaultRelay.send(to, subject, text, messageId);
}

function createOtpSender(transportSend) {
  return async (email, otp, purpose) => {
    if (!['enroll', 'submit', 'decision'].includes(purpose)) throw failure('INVALID_OTP_PURPOSE');
    const action = purpose === 'enroll'
      ? 'register your browser signing key'
      : purpose === 'decision'
        ? 'sign this Partner contract decision'
        : 'sign this contract review';
    await transportSend(email, 'Clausify verification code',
      `Your code to ${action} is ${otp}. It expires in 10 minutes. If you did not request this, ignore the message.`, undefined,
      { otp, purpose });
  };
}

const sendOtp = createOtpSender(send);

function enqueueNotice(client, snapshotId, kind, recipientId) {
  return client.query('INSERT INTO public.review_mail_outbox (snapshot_id, kind, recipient_id) VALUES ($1,$2,$3)',
    [snapshotId, kind, recipientId]);
}

async function publishNotice(transportSend = send, { mode = 'any', recipients = [] } = {}) {
  // Commit a reservation before contacting the relay. A process exit after acceptance
  // leaves a claim for operator review and never triggers an automatic second send.
  const job = await withTransaction(async client => {
    const { rows: [candidate] } = await client.query(
      `SELECT o.snapshot_id, o.kind, o.attempts,
         CASE WHEN u.is_active AND u.organization_id = s.organization_id AND
           ((o.kind = 'submitted' AND o.recipient_id = s.partner_id AND u.role = 'partner') OR
            (o.kind <> 'submitted' AND o.recipient_id = s.signer_id AND u.role = 'associate'))
           THEN u.email END AS email
       FROM public.review_mail_outbox o JOIN public.submission_signatures s ON s.snapshot_id=o.snapshot_id
       JOIN public.users u ON u.id=o.recipient_id
       WHERE o.delivered_at IS NULL AND o.relay_claimed_at IS NULL AND o.next_attempt_at <= clock_timestamp()
         AND o.attempts < $3 AND ($1='any' OR ($1='mock' AND lower(u.email) LIKE '%@clausify.demo.invalid')
           OR ($1='smtp' AND lower(u.email)=ANY($2::text[])))
       ORDER BY o.next_attempt_at,o.snapshot_id,o.kind LIMIT 1 FOR UPDATE OF o SKIP LOCKED`,
      [mode, recipients, MAX_ATTEMPTS]);
    if (!candidate) return null;
    const { rows: [claim] } = await client.query(
      `UPDATE public.review_mail_outbox SET attempts=attempts+1, relay_claimed_at=clock_timestamp(), relay_error=NULL
       WHERE snapshot_id=$1 AND kind=$2 RETURNING relay_claimed_at::text AS relay_claim`,
      [candidate.snapshot_id, candidate.kind]);
    return { ...candidate, relay_claim: claim.relay_claim };
  });
  if (!job) return null;

  let errorCode = null;
  try {
    if (!validAddress(job.email)) throw failure('RECIPIENT_INELIGIBLE');
    await transportSend(job.email, 'Clausify review update', `${notices[job.kind]} Sign in to Clausify to view the review.`,
      `<clausify.${job.snapshot_id}.${job.kind}@clausify.invalid>`);
  } catch (error) {
    errorCode = deliveryFailure(error);
  }
  const retry = errorCode === 'SMTP_TRANSIENT' && job.attempts + 1 < MAX_ATTEMPTS;
  const persistedError = errorCode === 'SMTP_TRANSIENT' && !retry ? 'RETRY_LIMIT' : errorCode;
  await withTransaction(async client => {
    const { rowCount } = await client.query(
      `UPDATE public.review_mail_outbox
       SET delivered_at=CASE WHEN $4::text IS NULL THEN clock_timestamp() ELSE NULL END,
           relay_error=$4,
           relay_claimed_at=CASE WHEN $4 IS NULL OR $5::boolean THEN NULL ELSE relay_claimed_at END,
           next_attempt_at=CASE WHEN $5 THEN clock_timestamp()+make_interval(secs => $6) ELSE next_attempt_at END
       WHERE snapshot_id=$1 AND kind=$2 AND relay_claimed_at=$3::timestamptz AND delivered_at IS NULL`,
      [job.snapshot_id, job.kind, job.relay_claim, persistedError, retry, Math.min(3600, 60 * 2 ** job.attempts)]);
    if (rowCount !== 1) throw new Error('Review mail claim no longer active');
  });
  if (!errorCode) return 'SENT';
  if (retry) return 'RETRY';
  return errorCode === 'SMTP_UNCERTAIN' ? 'UNCERTAIN' : 'FAILED';
}

module.exports = { validAddress, sendOtp, createOtpSender, enqueueNotice, publishNotice };
