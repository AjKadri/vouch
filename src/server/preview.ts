const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function tagged(html: string, p: { title: string; desc: string; url: string; image: string; extra?: string }): string {
  const tags = [
    ...(p.extra ? [p.extra] : []),
    `<meta name="description" content="${esc(p.desc)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Vouch" />`,
    `<meta property="og:title" content="${esc(p.title)}" />`,
    `<meta property="og:description" content="${esc(p.desc)}" />`,
    `<meta property="og:url" content="${esc(p.url)}" />`,
    `<meta property="og:image" content="${esc(p.image)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
  ].join('\n    ');
  return html.replace(/<title>[^<]*<\/title>/, () => `<title>${esc(p.title)}</title>\n    ${tags}`);
}

/** Link-preview tags for the customer page. Generic on purpose: no names, no amounts that a stranger holding the link couldn't already see. */
export function withPreview(html: string, url: string): string {
  return tagged(html, {
    title: 'Vouch: a promise to arrive, backed by locked money',
    desc: 'Open this to see the promise, check that the money is really locked, and accept it. Test money, no account needed.',
    url,
    image: `${url.match(/^https?:\/\/[^/]*/)?.[0] ?? ''}/og.jpg`,
    extra: `<meta name="robots" content="noindex, nofollow" />`,
  });
}

/** Link-preview tags for the landing page and the app. */
export function withSitePreview(html: string, origin: string, path: string): string {
  return tagged(html, {
    title: 'Vouch: put money behind your word',
    desc: "Tradespeople lock a bond on their arrival time. If they're late, the customer is paid for the time they wait. Test money on Fiber.",
    url: `${origin}${path}`,
    image: `${origin}/og.jpg`,
  });
}
