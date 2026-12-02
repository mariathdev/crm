/** Shared browser protections; trustedHttps is supplied only after server origin validation. */
export function applySecurityHeaders(response,{trustedHttps=false}={}) {
 const headers={
  'Referrer-Policy':'no-referrer',
  'Cache-Control':'no-store',
  'X-Content-Type-Options':'nosniff',
  'X-Frame-Options':'DENY',
  'Cross-Origin-Resource-Policy':'same-origin',
  'Cross-Origin-Opener-Policy':'same-origin-allow-popups',
  'Permissions-Policy':'camera=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), microphone=(self), display-capture=(self)',
  'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
 };
 for(const[name,value]of Object.entries(headers))response.setHeader(name,value);
 if(trustedHttps===true)response.setHeader('Strict-Transport-Security','max-age=15552000');
}
