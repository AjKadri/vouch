/** Link-preview tags for the customer page. Generic on purpose: no names, no amounts that a stranger holding the link couldn't already see. */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export function withPreview(html: string, url: string): string {
  const title = 'Vouch: a promise to arrive, backed by locked money';
  const desc = 'Open this to see the promise, check that the money is really locked, and accept it. Test money, no account needed.';
  const tags = [
    `<meta name="robots" content="noindex, nofollow" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Vouch" />`,
    `<meta property="og:title" content="${esc(title)}" />`,
    `<meta property="og:description" content="${esc(desc)}" />`,
    `<meta property="og:url" content="${esc(url)}" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="description" content="${esc(desc)}" />`,
  ].join('\n    ');
  return html.replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>\n    ${tags}`);
}
