export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function generationCode(): string {
  return crypto.randomUUID().toUpperCase();
}

function padControlSequence(value: number): string {
  return String(value).padStart(15, "0");
}

export function normalizeControlPrefix(controlPrefix: string): string {
  const normalized = controlPrefix.replace(/[^A-Z0-9]/gi, "").toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(normalized)) {
    throw new Error("El prefijo de control debe tener exactamente 8 caracteres alfanuméricos");
  }
  return normalized;
}

// A control series is one run of control numbers that starts at 1: a prefix within one
// fiscal year, the year being that of fecEmi. Its key names the counter and the stored
// reservation. Everything up to 2026 shares the original key, the bare prefix.
export function controlSeriesKey(controlPrefix: string, fecEmi: string): string {
  const prefix = normalizeControlPrefix(controlPrefix);
  const year = /^(\d{4})-\d{2}-\d{2}$/.exec(fecEmi)?.[1];
  if (!year) throw new Error("La fecha de emisión no permite asignar el número de control");
  return Number(year) <= 2026 ? prefix : `${prefix}@${year}`;
}

// The eight characters the number itself carries.
export function controlSeriesPrefix(seriesKey: string): string {
  if (!/^[A-Z0-9]{8}(@\d{4})?$/.test(seriesKey)) throw new Error("Serie de control inválida");
  return seriesKey.slice(0, 8);
}

export function numeroControl(controlPrefix: string, sequence: number): string {
  return `DTE-15-${normalizeControlPrefix(controlPrefix)}-${padControlSequence(sequence)}`;
}
