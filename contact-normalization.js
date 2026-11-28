export class InvalidContactIdentifier extends Error {}

export function normalizeContactPhone(value) {
  const phone = String(value ?? '').trim().replace(/[+().\s-]/g, '');
  if (phone && !/^\d{8,15}$/.test(phone)) {
    throw new InvalidContactIdentifier('Telefone inválido. Inclua o código do país.');
  }
  return phone;
}

export function normalizeContactEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  if (email && (email.length > 254 || !/^\S+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new InvalidContactIdentifier('E-mail inválido.');
  }
  return email;
}
