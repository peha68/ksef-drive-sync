// Zapisuje metadane faktur SPRZEDAŻY spółki (KSEF_COMPANY_NIP) od początku 2026
// do data/company-sales.json. Loguje się tym samym certyfikatem, tylko w
// kontekście NIP-u spółki. Tylko odczyt z KSeF. Osobny proces, bo klient KSeF
// ma jeden kontekst na proces; uruchamia go export-sales.js.
import 'dotenv/config';
import { writeFile, rename } from 'node:fs/promises';

const TARGET = new URL('../data/company-sales.json', import.meta.url);
const FROM = new Date('2026-01-01');

try {
  const nip = process.env.KSEF_COMPANY_NIP;
  if (!/^\d{10}$/.test(nip || '')) throw new Error('Brak poprawnego KSEF_COMPANY_NIP w .env');
  process.env.KSEF_NIP = nip;
  process.env.KSEF_SUBJECT_ROLE = 'seller';
  const { queryInvoices } = await import('../src/ksefClient.js');

  const invoices = (await queryInvoices(FROM, new Date())).map((i) => ({
    ksefNumber: i.ksefNumber,
    invoiceNumber: i.invoiceNumber,
    issueDate: i.issueDate,
    buyerNip: i.buyer?.identifier?.type === 'Nip' ? i.buyer.identifier.value : null,
    buyerName: i.buyer?.name ?? '',
    net: i.netAmount,
    gross: i.grossAmount,
    currency: i.currency,
    type: i.invoiceType,
  }));

  const tmp = new URL(`${TARGET.href}.tmp`);
  await writeFile(tmp, JSON.stringify({ exportedAt: new Date().toISOString(), invoices }, null, 2));
  await rename(tmp, TARGET);
  console.log(`Zapisano ${invoices.length} faktur sprzedaży spółki.`);
  process.exit(0);
} catch (err) {
  console.error(`Eksport faktur spółki nie powiódł się: ${err.message}`);
  process.exit(1);
}
