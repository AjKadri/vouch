// What each page says once a job is over. Pure, so a test can drive every ending and read both pages' words.
// Each page speaks to the person reading it: the technician's says "returned to you", the customer's says "paid to you".

export type Ending = {
  result: string | null;
  endedBy?: string | null;      // who closed an offer nobody had accepted: 'tech' or 'customer'
  offeredAt?: number | null;    // absent: the bond never finished locking
  acceptedAt?: number | null;
  arrivedAt?: number | null;
  payCount?: number | null;     // how much of the bond goes to the customer, fixed when the job ends
};

/** An offer that ended before anyone accepted it. */
export const closedUnaccepted = (e: Ending) => !e.acceptedAt && (e.result === 'declined' || e.result === 'expired');

export function customerHeading(over: boolean, e: Ending, tech: string): string {
  if (!over) return `${tech} will come to you`;
  return closedUnaccepted(e) ? `${tech}'s offer is closed` : `Your job with ${tech} is over`;
}

export function customerEnding(e: Ending, tech: string): string {
  const some = (e.payCount ?? 0) > 0;
  const nothingToDo = "Nothing was paid, and you don't need to do anything.";
  switch (e.result) {
    case 'declined':
      if (e.endedBy === 'tech') return `${tech} took this offer back. ${nothingToDo}`;
      if (e.endedBy === 'customer') return `You declined this offer. ${nothingToDo}`;
      return `This offer was closed before it was accepted. ${nothingToDo}`;
    case 'expired':
      if (!e.acceptedAt) return `This offer ran out before it was accepted. ${nothingToDo}`;
      return `This job reached its 12-hour limit before ${tech}'s arrival was confirmed. ${some ? `What had fallen due is paid to you; the rest went back to ${tech}.` : 'Nothing was paid to you.'}`;
    case 'on_time':
      return `${tech} arrived on time, so nothing was paid to you. You don't need to do anything.`;
    case 'late':
      return some ? `${tech} arrived late, so you are paid for the time you waited.` : `${tech} arrived late, but before the first payment was due, so nothing was paid to you.`;
    case 'no_show':
      return e.arrivedAt
        ? `${tech} arrived after every payment had fallen due, so the whole bond is paid to you.`
        : `${tech} did not arrive in time, so the whole bond is paid to you.`;
    case 'unconfirmed':
      return `${tech} said they had arrived and you did not answer in time. ${some ? `What had fallen due when they said it is paid to you; the rest went back to ${tech}.` : `Nothing was paid to you; the whole bond went back to ${tech}.`}`;
    case 'cancelled':
      return `You cancelled this job. ${some ? `What had fallen due by then is paid to you; the rest went back to ${tech}.` : `Nothing was paid to you; the whole bond went back to ${tech}.`}`;
    default:
      return 'This job is over.';
  }
}

export function techEnding(e: Ending, customer: string): string {
  const some = (e.payCount ?? 0) > 0;
  const allBack = 'Nothing was paid, and the whole bond is returned to you.';
  switch (e.result) {
    case 'declined':
      if (e.endedBy === 'tech') return `You took this offer back. ${allBack}`;
      if (e.endedBy === 'customer') return `${customer} declined your offer. ${allBack}`;
      return `This offer was closed before anyone accepted it. ${allBack}`;
    case 'expired':
      if (!e.offeredAt) return 'The bond could not be locked, so nothing was held and nothing was paid.';
      if (!e.acceptedAt) return `${customer} did not accept in time, so the offer expired. ${allBack}`;
      return `This job reached its 12-hour limit before your arrival was confirmed. ${some ? `What had fallen due is paid to ${customer}; the rest is returned to you.` : allBack}`;
    case 'on_time':
      return 'You arrived on time. The whole bond is returned to you.';
    case 'late':
      return some ? `You arrived late. ${customer} is paid for the time they waited, and the rest is returned to you.` : 'You arrived late, but before the first payment was due, so the whole bond is returned to you.';
    case 'no_show':
      return `${e.arrivedAt ? 'You arrived after every payment had fallen due' : 'You did not arrive before every payment had fallen due'}, so the whole bond is paid to ${customer}. Nothing is returned to you.`;
    case 'unconfirmed':
      return `${customer} did not answer in time after you tapped "I'm here". ${some ? `What had fallen due when you tapped is paid to them; the rest is returned to you.` : allBack}`;
    case 'cancelled':
      return `${customer} cancelled this job. ${some ? 'What had fallen due by then is paid to them; the rest is returned to you.' : allBack}`;
    default:
      return 'This job is over.';
  }
}
