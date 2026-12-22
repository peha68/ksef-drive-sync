import { parseInvoiceXml } from './invoiceParser.js';

const number = (value) => Number(String(value).replace(',', '.'));

/** Pozycje, adres nabywcy i numer KSeF faktury korygowanej (w korekcie) z XML. */
export function invoiceDetails(xml) {
  const inv = parseInvoiceXml(xml);
  return {
    corrects: inv.korekta?.numerKsef || undefined,
    dueDate: inv.platnosc?.terminPlatnosci || null,
    saleDate: inv.dataDostawy || inv.dataWystawienia,
    buyerAddress: inv.nabywca?.adres ?? '',
    lines: inv.pozycje.filter((p) => !p.stanPrzed).map((p) => ({
      name: p.nazwa,
      unit: p.jednostka,
      quantity: number(p.ilosc || 1),
      net: number(p.wartoscNetto),
      vat: Math.round((number(p.wartoscBrutto) - number(p.wartoscNetto)) * 100) / 100,
      rate: p.stawkaVat,
    })),
  };
}
