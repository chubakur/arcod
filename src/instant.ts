// One definition of "a moment in time" for the compiler. A trigger `at(...)`,
// a schema default and the DDL literal that carries it all mean the same
// instant, so they share this rule.
//
// The zone is mandatory: 12:00 in whose clock? Date.parse alone is not enough
// either, because it rolls 2026-02-30 over into March.
const ISO = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;

function withColonOffset(text: string): string {
  return text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
}

export function isIsoInstant(text: string): boolean {
  const parts = ISO.exec(text);
  if (!parts) return false;
  // Date.parse accepts 24:00 and rolls it into the next day, but the runtime
  // field validator refuses any hour past 23: a default written 24:00 passed
  // check and was published as the next day while the same string in a body
  // answered 400 (B165). A time of day has hours 00-23.
  const [hour, minute] = parts[2].split(':').map(Number);
  const second = parts[3] === undefined ? 0 : Number(parts[3]);
  if (hour > 23 || minute > 59 || second > 59) return false;
  const at = Date.parse(withColonOffset(text));
  if (Number.isNaN(at)) return false;
  // Date.parse rolls an impossible day over into the next month; compare the
  // calendar day the spec wrote with the day that date names in its own zone.
  // Comparing the UTC day would refuse a valid offset that crosses midnight:
  // 2026-11-30T00:30:00+03:00 is the 30th where it was written and the 29th in
  // UTC, and dropping it as "impossible" is a wrong verdict on a valid value.
  const [year, month, day] = parts[1].split('-').map(Number);
  const written = new Date(Date.UTC(year, month - 1, day));
  return written.getUTCFullYear() === year && written.getUTCMonth() === month - 1 && written.getUTCDate() === day;
}

// The one spelling a stored instant has (a default, an insert, a `where`
// filter): UTC, milliseconds, `T`, `Z`. Two drivers and the model read the
// same value only if the text is the same, so the compiler resolves a default
// through this function instead of publishing it as written.
export function canonicalInstant(text: string): string | null {
  if (!isIsoInstant(text)) return null;
  const at = Date.parse(withColonOffset(text));
  if (Number.isNaN(at)) return null;
  const iso = new Date(at).toISOString();
  const fraction = iso.slice(20, 23);
  return iso.slice(0, 19) + (fraction === '000' ? '' : '.' + fraction) + 'Z';
}

// The spelling MySQL accepts in a DATETIME literal: no `T`, no zone, UTC and
// milliseconds (`DATETIME(3)`). An offset is converted, not stripped: dropping
// `+03:00` would move the instant three hours.
export function utcDateTime(text: string): string | null {
  // One resolver decides the instant; this only respells it for MySQL.
  const canonical = canonicalInstant(text);
  return canonical === null ? null : canonical.replace('T', ' ').replace('Z', '');
}
