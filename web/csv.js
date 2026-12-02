/** Quote a CSV cell and keep spreadsheet applications from interpreting text as a formula. */
export function csvCell(value) {
  const text = String(value ?? '');
  const start = text.replace(/^[\s\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f]+/u, '');
  const protectedText = /^[\t\r\n]/.test(text) || /^[=+@\-＝＋＠－]/u.test(start) ? "'" + text : text;
  return '"' + protectedText.replaceAll('"', '""') + '"';
}
