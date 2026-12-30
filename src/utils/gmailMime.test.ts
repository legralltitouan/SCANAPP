import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGmailDraftOpenUrl,
  buildRawMimeEmail,
  stripBase64PrefixAndWhitespace,
  toAsciiFilename,
} from './gmailMime';

test('stripBase64PrefixAndWhitespace removes data URI prefix and line breaks', () => {
  const raw = 'data:application/pdf;filename=generated.pdf;base64, JVBERi0x\nLjQK ';
  assert.equal(stripBase64PrefixAndWhitespace(raw), 'JVBERi0xLjQK');
  assert.equal(stripBase64PrefixAndWhitespace('SGVsbG8gd29ybGQ='), 'SGVsbG8gd29ybGQ=');
});

test('toAsciiFilename normalizes accented French names safely', () => {
  assert.equal(toAsciiFilename('Facture Atelier — Édition.pdf'), 'Facture Atelier _ Edition.pdf');
  assert.equal(toAsciiFilename('   '), 'document.pdf');
});

test('buildRawMimeEmail produces valid RFC 2822 multipart MIME with attachment', () => {
  const pdfSampleB64 = Buffer.from('%PDF-1.4\n%MockPDFContentForTest\n%%EOF', 'utf8').toString('base64');
  const mime = buildRawMimeEmail({
    to: '',
    subject: 'Facture Électricité — Mai',
    body: 'Bonjour,\nVeuillez trouver le PDF ci-joint.',
    attachments: [
      {
        base64: `data:application/pdf;base64,${pdfSampleB64}`,
        filename: 'Facture Électricité.pdf',
        mimeType: 'application/pdf',
      },
    ],
    boundary: 'test_boundary_1',
  });

  // No empty To header when recipient is omitted (draft case)
  assert.equal(/^To:/m.test(mime), false);
  // RFC 2047 UTF-8 Subject preserved cleanly
  const subjectLine = mime.split('\r\n').find((l) => l.startsWith('Subject:'));
  assert.ok(subjectLine);
  assert.match(subjectLine, /^Subject: =\?UTF-8\?B\?.+\?=$/);
  const decodedSubject = Buffer.from(
    subjectLine.replace(/^Subject: =\?UTF-8\?B\?/, '').replace(/\?=$/, ''),
    'base64'
  ).toString('utf8');
  assert.equal(decodedSubject, 'Facture Électricité — Mai');

  // Multipart structure & clean CRLF blank lines around parts
  assert.ok(mime.includes('Content-Type: multipart/mixed; boundary="test_boundary_1"\r\n\r\n--test_boundary_1\r\n'));
  assert.ok(mime.includes('\r\n\r\n--test_boundary_1--'));
  assert.ok(mime.includes(`Content-Disposition: attachment; filename="Facture Electricite.pdf"; filename*=UTF-8''Facture%20%C3%89lectricit%C3%A9.pdf`));
  assert.ok(mime.includes(pdfSampleB64));
  // Ensure data URI prefix was stripped before encoding attachment
  assert.equal(mime.includes('data:application/pdf'), false);
});

test('buildGmailDraftOpenUrl binds authuser when signed-in email is present and targets #inbox?compose=', () => {
  assert.equal(
    buildGmailDraftOpenUrl('190f123abc', 'legralltitouan@gmail.com'),
    'https://mail.google.com/mail/?authuser=legralltitouan%40gmail.com#inbox?compose=190f123abc'
  );
  assert.equal(
    buildGmailDraftOpenUrl('190f123abc'),
    'https://mail.google.com/mail/u/0/#inbox?compose=190f123abc'
  );
  assert.equal(
    buildGmailDraftOpenUrl('', 'user@example.com'),
    'https://mail.google.com/mail/?authuser=user%40example.com#drafts'
  );
});
