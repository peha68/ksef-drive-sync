// Wysyła do KSeF faktury zlecone przez inną aplikację na tym serwerze.
// Zlecenia to pliki JSON w <kolejka>/in (id, env, invoiceNumber, issueDate,
// sellerNip, buyerNip, net, gross, xml, opcjonalnie type "Kor"); wynik trafia do <kolejka>/out.
// Aplikacja zlecająca nie ma dzięki temu dostępu do certyfikatu.
//
// env "prod": prawdziwe KSeF, certyfikat z .env. env "test": środowisko
// testowe MF, zmyślona firma i certyfikat podpisany samodzielnie.
//
// Zlecenie wysyłane jest najwyżej raz: plik wychodzi z in/ przed wysyłką,
// a niepewny wynik to "unknown", nigdy ponowienie.
import { createHash } from 'node:crypto';
import { readFile, writeFile, rename, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  KSeFClient, CertificateService, Environment, QrCodeService, VerificationLinkService, openOnlineSession,
} from 'ksef-client-ts';
import { config } from '../src/config.js';
import { getKsefClient, queryInvoices } from '../src/ksefClient.js';
import { parseInvoiceXml } from '../src/invoiceParser.js';
import { invoiceDetails } from '../src/invoiceDetails.js';
import { renderInvoiceHtml } from '../src/invoiceHtml.js';
import { renderPdfFromHtml } from '../src/pdfRenderer.js';

const QUEUE = process.env.KSEF_QUEUE_DIR;
const SALES = new URL('../data/sales.json', import.meta.url);
const FORM_CODE = { systemCode: 'FA (3)', schemaVersion: '1-0E', value: 'FA' };
const PENDING_CODES = new Set([100, 150]);
const POLL_MS = 2000;
const POLL_LIMIT = 45;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function writeAtomic(file, data) {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, file);
}

async function prodClient(job) {
  if (config.ksef.env.toLowerCase() !== 'prod') throw new Error('Serwer nie jest ustawiony na produkcyjne KSeF.');
  if (job.sellerNip !== config.ksef.nip || !job.xml.includes(`<NIP>${config.ksef.nip}</NIP>`)) {
    throw new Error('NIP sprzedawcy nie zgadza się z certyfikatem.');
  }
  const monthStart = new Date(`${job.issueDate.slice(0, 7)}-01T00:00:00Z`);
  const issued = (await queryInvoices(monthStart, new Date())).filter((i) => i._subjectType === 'Subject1');
  if (issued.some((i) => i.invoiceNumber === job.invoiceNumber)) {
    throw new Error(`Numer ${job.invoiceNumber} jest już w KSeF.`);
  }
  return getKsefClient();
}

async function testClient(job) {
  const cert = await CertificateService.generateCompanySeal('Firma Testowa', `VATPL-${job.sellerNip}`, 'Firma Testowa');
  const client = new KSeFClient({ environment: 'TEST' });
  await client.loginWithCertificate(
    cert.certificatePem || cert.certPem || cert.certificate,
    cert.privateKeyPem || cert.keyPem || cert.privateKey,
    job.sellerNip,
  );
  return client;
}

async function send(job) {
  let session;
  let client;
  try {
    if (!['prod', 'test'].includes(job.env)) throw new Error('Nieznane środowisko.');
    client = job.env === 'prod' ? await prodClient(job) : await testClient(job);
    session = await openOnlineSession(client, { formCode: FORM_CODE });
  } catch (error) {
    return { status: 'failed', message: error.message };
  }

  try {
    // Od tej chwili błąd nie oznacza, że faktura nie doszła.
    const ref = await session.sendInvoice(job.xml);
    await session.close().catch((error) => console.error(`Zamykanie sesji: ${error.message}`));
    for (let i = 0; i < POLL_LIMIT; i += 1) {
      const info = await client.sessionStatus.getSessionInvoice(session.sessionRef, ref).catch((error) => {
        console.error(`Odczyt stanu: ${error.message}`);
        return null;
      });
      if (info && !PENDING_CODES.has(info.status.code)) {
        return info.status.code === 200 && info.ksefNumber
          ? { status: 'accepted', ksefNumber: info.ksefNumber }
          : { status: 'rejected', message: [info.status.code, info.status.description, ...(info.status.details ?? [])].join(' – ') };
      }
      await sleep(POLL_MS);
    }
    return { status: 'unknown', message: 'KSeF nie podał wyniku w wyznaczonym czasie.' };
  } catch (error) {
    return { status: 'unknown', message: error.message };
  }
}

// Od razu dopisuje fakturę do eksportu, nie czekając na jego następny przebieg.
async function addToSales(job, ksefNumber) {
  const sales = JSON.parse(await readFile(SALES, 'utf8'));
  if (sales.invoices.some((i) => i.ksefNumber === ksefNumber)) return;
  sales.invoices.unshift({
    ksefNumber, invoiceNumber: job.invoiceNumber, issueDate: job.issueDate, buyerNip: job.buyerNip,
    buyerName: job.buyerName, net: job.net, gross: job.gross, currency: 'PLN', type: job.type ?? 'Vat',
    ...invoiceDetails(job.xml),
  });
  await writeAtomic(SALES.pathname, sales);
}

// Egzemplarz dla nabywcy w out/<id>.pdf, z kodem QR do sprawdzenia w KSeF.
async function savePdf(job, ksefNumber, target) {
  const { qrUrl } = job.env === 'prod' ? Environment.PROD : Environment.TEST;
  const hash = createHash('sha256').update(job.xml, 'utf8').digest('base64');
  const verifyUrl = new VerificationLinkService(qrUrl).buildInvoiceVerificationUrl(job.sellerNip, job.issueDate, hash);
  const qrPng = (await QrCodeService.generateQrCode(verifyUrl, { width: 360, margin: 1 })).toString('base64');
  const html = renderInvoiceHtml(parseInvoiceXml(job.xml), 'przychod', { ksefNumber, qrPng, verifyUrl });
  await writeFile(`${target}.tmp`, await renderPdfFromHtml(html));
  await rename(`${target}.tmp`, target);
}

if (!QUEUE) throw new Error('Brak KSEF_QUEUE_DIR.');
for (const name of (await readdir(path.join(QUEUE, 'in'))).filter((n) => /^[a-f0-9]{24}\.json$/.test(n))) {
  const work = path.join(QUEUE, 'work', name);
  await rename(path.join(QUEUE, 'in', name), work);
  const job = JSON.parse(await readFile(work, 'utf8'));
  const result = await send(job);
  if (result.status === 'accepted' && job.env === 'prod') {
    await addToSales(job, result.ksefNumber).catch((error) => console.error(`Dopisanie do eksportu: ${error.message}`));
  }
  if (result.status === 'accepted') {
    // PDF przed wynikiem: kto widzi "accepted", ma już załącznik.
    await savePdf(job, result.ksefNumber, path.join(QUEUE, 'out', name.replace('.json', '.pdf')))
      .catch((error) => console.error(`PDF ${job.invoiceNumber}: ${error.message}`));
  }
  await writeAtomic(path.join(QUEUE, 'out', name), { ...job, ...result, finishedAt: new Date().toISOString() });
  await unlink(work);
  console.log(`${job.env} ${job.invoiceNumber}: ${result.status} ${result.ksefNumber ?? result.message}`);
}

// Dorabia brakujące PDF-y (np. gdy poprzednim razem się nie udało).
const done = await readdir(path.join(QUEUE, 'out'));
for (const name of done.filter((n) => n.endsWith('.json') && !done.includes(n.replace('.json', '.pdf')))) {
  const job = JSON.parse(await readFile(path.join(QUEUE, 'out', name), 'utf8'));
  if (job.status !== 'accepted') continue;
  await savePdf(job, job.ksefNumber, path.join(QUEUE, 'out', name.replace('.json', '.pdf')))
    .catch((error) => console.error(`PDF ${job.invoiceNumber}: ${error.message}`));
}
process.exit(0);
