// What the technician sends the customer. Pure, so a test can prove what it does and doesn't hold.
export type ShareJob = {
  customerName: string; techName: string; windowKind: string; windowMinutes: number | null; closesAt: number | null; payEveryLabel: string;
};

export function whenText(j: Pick<ShareJob, 'windowKind' | 'windowMinutes' | 'closesAt'>): string {
  if (j.windowKind === 'fixed' && j.closesAt) return `by ${new Date(j.closesAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} today`;
  const m = j.windowMinutes ?? 0;
  return `within ${m} minute${m === 1 ? '' : 's'} of you accepting`;
}

/** The message names the customer and carries only the customer link. It is given nothing else to carry. */
export function shareMessage(j: ShareJob, customerLink: string): string {
  return `Hello ${j.customerName}, it's ${j.techName}. I'm promising to arrive ${whenText(j)}. I've locked 10 test CKB behind that promise on Vouch: if I'm late, you're paid 1 CKB ${j.payEveryLabel}. Please look and accept here: ${customerLink}`;
}

/**
 * The phone link: no phone number, so WhatsApp asks who to send it to. It goes through WhatsApp's own landing page, which on a
 * computer offers to open the desktop app (the browser asks to "Allow" it) and can open with no message. So it is only the
 * phone's fallback, for a phone that has no share menu.
 */
export const whatsappUrl = (text: string) => `https://wa.me/?text=${encodeURIComponent(text)}`;

/** On a computer: straight to WhatsApp Web with the message filled in. No landing page, no "open the app?" prompt. */
export const whatsappWebUrl = (text: string) => `https://web.whatsapp.com/send/?text=${encodeURIComponent(text)}`;

/** A phone or tablet: touch, and a browser that says so. An iPad asking for the desktop site calls itself a Mac but still has touch. */
export function isPhone(nav: { userAgent?: string; maxTouchPoints?: number }): boolean {
  const ua = nav.userAgent ?? '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  return /Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1;
}

/** What the "Share on WhatsApp" button does here: the phone's own share menu if it has one, else the WhatsApp link; on a computer, WhatsApp Web. */
export function shareMode(nav: { userAgent?: string; maxTouchPoints?: number; share?: unknown }): 'phone-menu' | 'phone-link' | 'web' {
  if (!isPhone(nav)) return 'web';
  return typeof nav.share === 'function' ? 'phone-menu' : 'phone-link';
}

/** Copy text. Uses the clipboard where the browser allows it, else selects a hidden box. Resolves to whether it worked. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(box);
    box.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* not allowed */ }
    box.remove();
    return ok;
  }
}

/** The arrival-window choices on the create page. */
export const WINDOW_CHOICES: { minutes: number; label: string; hint?: string }[] = [
  { minutes: 1, label: '1 minute (quick try)', hint: 'The clock starts the moment the customer accepts, so be ready.' },
  { minutes: 15, label: '15 minutes' },
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '60 minutes' },
];

/** Where the technician's own page is remembered on this device, so the home page can lead back to a job in progress. */
export const TECH_KEY = 'vouch_tech_job';
export const custKey = (id: string) => `vouch_c_${id}`;
