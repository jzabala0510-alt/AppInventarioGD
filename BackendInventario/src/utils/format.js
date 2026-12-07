export function toIsoDate(date) {
  if (!date) return null;
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().slice(0, 10);
}

export function toBit(value) {
  if (typeof value === 'string') return value === 'true' || value === '1' ? 1 : 0;
  return value ? 1 : 0;
}

// La app movil (Gson) lee "stock" como int y rechaza cualquier numero que no sea
// un entero exacto. STOCKS.STOCK en ICG es FLOAT y puede traer ruido de punto
// flotante (caso real en TGV: 9.947598300641403e-14 en un solo articulo, que
// tumbaba el parseo de TODA la descarga: "Expected an int but was ...").
// Se redondea al entero mas cercano: los stocks enteros normales quedan igual,
// el ruido se corrige (9.9e-14 -> 0, 2.9999999999999996 -> 3) y null/NaN/-0 -> 0.
export function stockEntero(valor) {
  const n = Math.round(Number(valor));
  return Number.isFinite(n) && n !== 0 ? n : 0;
}

// Mismo saneo que el Java original (quita comodines de LIKE); ya no hace falta
// escapar comillas porque el valor viaja como parametro con tipo, no concatenado.
export function sanitizeLike(value) {
  return value.replace(/%/g, '').replace(/_/g, '');
}
