// Zapisuje metadane faktur SPRZEDAŻY (Subject1) z ostatnich miesięcy do
// data/sales.json, żeby inne programy na tym serwerze
// mogły je odczytać bez własnego dostępu do KSeF. Tylko odczyt z KSeF.
// Do data/finance.json trafia cała sprzedaż i zakupy od początku 2026 (same
// metadane) oraz koszty z rejestru, których w KSeF nie ma (skany).
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { downloadInvoiceXml, queryInvoices } from '../src/ksefClient.js';
import { getAllRegisterRows } from '../src/invoiceRegister.js';
import { invoiceDetails } from '../src/invoiceDetails.js';

const DAYS_BACK = Number(process.env.SALES_EXPORT_DAYS || 150);
// Pozycje wymagają pobrania XML każdej faktury, więc dobieramy je stopniowo
// i zapamiętujemy (KSeF ogranicza liczbę pobrań).
const DETAILS_PER_RUN = 12;
const DETAILS_PAUSE_MS = 1500;
const FINANCE_FROM = new Date('2026-01-01');
const FINANCE_TARGET = new URL('../data/finance.json', import.meta.url);
const TARGET = new URL('../data/sales.json', import.meta.url);

try {
  const to = new Date();
  const from = new Date(to.getTime() - DAYS_BACK * 24 * 60 * 60 * 1000);
  const all = await queryInvoices(from, to);
  const invoices = all
    .filter((i) => i._subjectType === 'Subject1')
    .map((i) => ({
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

  const previous = await readFile(TARGET, 'utf8').then((raw) => JSON.parse(raw).invoices, () => []);
  const details = new Map(previous.filter((i) => i.lines).map(({ ksefNumber, corrects, dueDate, saleDate, buyerAddress, lines }) => [ksefNumber, { corrects, dueDate, saleDate, buyerAddress, lines }]));
  // Bez dueDate (null = faktura bez terminu) są tylko wpisy sprzed jego dodania.
  const missing = invoices.filter((i) => details.get(i.ksefNumber)?.dueDate === undefined).sort((a, b) => b.issueDate.localeCompare(a.issueDate));
  for (const { ksefNumber, invoiceNumber } of missing.slice(0, DETAILS_PER_RUN)) {
    try {
      details.set(ksefNumber, invoiceDetails(await downloadInvoiceXml(ksefNumber)));
    } catch (err) {
      console.error(`Pozycje ${invoiceNumber}: ${err.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, DETAILS_PAUSE_MS));
  }
  invoices.forEach((i) => Object.assign(i, details.get(i.ksefNumber)));

  await save(TARGET, { exportedAt: to.toISOString(), invoices });
  console.log(`Zapisano ${invoices.length} faktur sprzedaży.`);

  // Dodatek do statystyk: jego awaria nie może zepsuć eksportu sprzedaży.
  try {
    const saved = await readFile(FINANCE_TARGET, 'utf8').then(JSON.parse, () => null);
    // KSeF pozwala na ok. 20 zapytań na godzinę, więc starsze miesiące
    // pobieramy tylko raz, a potem dokładamy nowe faktury do zapisanych.
    const older = saved ? [] : await queryInvoices(FINANCE_FROM, from);
    const merge = (key, subjectType) => [...new Map(
      [...(saved?.[key] ?? []), ...metadata([...older, ...all], subjectType)].map((i) => [i.ksefNumber, i]),
    ).values()].sort((a, b) => b.issueDate.localeCompare(a.issueDate));
    const register = await getAllRegisterRows();
    const finance = {
      exportedAt: to.toISOString(),
      sales: merge('sales', 'Subject1'),
      purchases: merge('purchases', 'Subject2'),
      scans: scannedCosts(register),
    };
    addUntaxed(finance.purchases, register);
    await save(FINANCE_TARGET, finance);
    console.log(`Zapisano ${finance.purchases.length} faktur zakupu i ${finance.scans.length} skanów.`);
  } catch (err) {
    console.error(`Eksport zakupów nie powiódł się: ${err.message}`);
  }

  // Na końcu, gdy nasze pliki są już zapisane. Kod błędu wysyła maila z alertem.
  if (process.env.KSEF_COMPANY_NIP) {
    const script = fileURLToPath(new URL('./export-company-sales.js', import.meta.url));
    const { status } = spawnSync(process.execPath, [script], { stdio: 'inherit', timeout: 90000 });
    if (status !== 0) process.exit(1);
  }
  process.exit(0);
} catch (err) {
  console.error(`Eksport faktur sprzedaży nie powiódł się: ${err.message}`);
  process.exit(1);
}

function metadata(invoices, subjectType) {
  return invoices.filter((i) => i._subjectType === subjectType).map((i) => {
    const other = subjectType === 'Subject1' ? i.buyer : i.seller;
    return {
      ksefNumber: i.ksefNumber,
      invoiceNumber: i.invoiceNumber,
      issueDate: i.issueDate,
      nip: other?.nip ?? other?.identifier?.value ?? null,
      name: other?.name ?? '',
      net: i.netAmount,
      gross: i.grossAmount,
      currency: i.currency,
      type: i.invoiceType,
    };
  });
}

function parseAmount(value) {
  return Number(String(value).replace(/\s/g, '').replace(',', '.'));
}

// Metadane KSeF nie mają opłat poza VAT (np. doliczanych do rachunku za
// telefon). Rejestr trzyma kwotę do zapłaty, więc różnica to właśnie one.
function addUntaxed(purchases, register) {
  const due = new Map(register
    .filter((r) => r.kierunek === 'koszt' && /ksef/i.test(r.zrodlo))
    .map((r) => [String(r.plikNazwa).replace(/^ksef_koszt_|\.xml$/g, ''), parseAmount(r.kwotaBrutto)]));
  for (const purchase of purchases) {
    const extra = Math.round((due.get(purchase.ksefNumber) - purchase.gross) * 100) / 100;
    if (extra > 0) purchase.untaxed = extra;
  }
}

function scannedCosts(register) {
  return register
    .filter((r) => r.kierunek === 'koszt' && !/ksef/i.test(r.zrodlo))
    .map((r) => ({
      invoiceNumber: r.numerFaktury,
      issueDate: r.dataWystawienia,
      name: r.nazwaDostawcy,
      gross: parseAmount(r.kwotaBrutto),
      currency: r.waluta || 'PLN',
    }));
}

// Zapis przez plik tymczasowy - czytający nigdy nie trafi na połowę pliku.
async function save(target, data) {
  const tmp = new URL(`${target.href}.tmp`);
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, target);
}
