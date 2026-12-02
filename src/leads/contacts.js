export class InvalidContactIdentifier extends Error {}

export function isContactOptOutMessage(body) {
  return ['sair', 'pare', 'cancelar inscrição', 'descadastrar', 'stop'].includes(body.normalize('NFKC').trim().toLocaleLowerCase('pt-BR'));
}

export function normalizeContactPhone(value) {
  const phone = String(value ?? '').trim().replace(/[+().\s-]/g, '');
  if (phone && !/^\d{8,15}$/.test(phone)) {
    throw new InvalidContactIdentifier('Telefone inválido. Inclua o código do país.');
  }
  return phone;
}

export function isCanonicalWhatsAppPhoneAddress(value) {
  return typeof value === 'string' && /^\d{8,15}@s\.whatsapp\.net$/.test(value);
}

export function normalizeContactEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  if (email && (email.length > 254 || !/^\S+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new InvalidContactIdentifier('E-mail inválido.');
  }
  return email;
}

export function checkedContactProfile(input, previous) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['name', 'email'].includes(key))) {
    throw new InvalidContactIdentifier('Altere somente nome ou e-mail do contato.');
  }
  const name = input.name === undefined ? previous.name : typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 100 || !name.isWellFormed()) throw new InvalidContactIdentifier('Informe um nome de até 100 caracteres.');
  const email = input.email === undefined ? previous.email : typeof input.email === 'string' ? input.email.trim().toLowerCase() : null;
  if ((input.email !== undefined && input.email !== null && typeof input.email !== 'string')
    || (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || !email.isWellFormed()))) {
    throw new InvalidContactIdentifier('Informe um e-mail válido.');
  }
  return { name, email: email || null };
}
