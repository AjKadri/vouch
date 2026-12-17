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

/** No phone number: WhatsApp asks the technician who to send it to. On a computer this opens WhatsApp Web. */
export const whatsappUrl = (text: string) => `https://wa.me/?text=${encodeURIComponent(text)}`;

/** Where the technician's own page is remembered on this device, so the home page can lead back to a job in progress. */
export const TECH_KEY = 'vouch_tech_job';
export const custKey = (id: string) => `vouch_c_${id}`;
