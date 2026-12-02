export class OperationsError extends Error {
  constructor(status, message, code = 'operations_error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function operationText(value, max, label, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > max || /[\x00\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new OperationsError(400, `${label}: use um texto válido de até ${max} caracteres.`);
  }
  return value.trim();
}

export function operationInstant(value, label = 'Data') {
  const parts = typeof value === 'string'
    && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!parts || value.length > 60 || !Number.isFinite(Date.parse(value))) {
    throw new OperationsError(400, `${label}: informe uma data e hora com fuso.`);
  }
  const [year, month, day, hours, minutes, seconds] = parts.slice(1, 7).map(item => Number(item || 0));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hours, minutes, seconds);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day
    || date.getUTCHours() !== hours || date.getUTCMinutes() !== minutes || date.getUTCSeconds() !== seconds) {
    throw new OperationsError(400, `${label}: informe uma data e hora válidas.`);
  }
  return new Date(value).toISOString();
}
