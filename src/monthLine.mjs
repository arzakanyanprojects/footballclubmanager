// The ՀԴՄ month line's share and price (pure: also used by tests).
// A monthly fee's ՀԴՄ line, the club's rule (2026-12): line 1 is always the monthly fee (30000 / 35000) × the share
// of the month charged — holidays, an absence application, joining late, a contract mid-month (2 trainings = 0.200);
// line 2 is the discount, if any («Զեղչ միավորի վրա 50.00 %»).
//   charged: what the month is billed at (before a discount typed at the till); fee: the student's own whole-month
//   fee (a discount category's fee is already lower); part: a part chosen by hand; groupFee: the group's full fee.
// holiday: a holiday month (the club's closure in the settings) — only those go under the holiday code (85.60).
// {} for individual students and other payments (their own line, quantity 1).
export function monthLine({ charged, fee, paid, groupFee, part, holiday, individual }) {
  const price = Math.max(Number(groupFee) || 0, Number(fee) || 0);
  if (individual || !(price > 0) || !(Number(paid) > 0)) return {};
  // The share is what was paid ÷ the student's own fee: 3000 paid for the last trainings of a 30000 month is
  // 30000 × 0.100, never 30000 × 1 with a 90% discount (owner, 2026-12-01). Only a discount category (a lower own fee
  // than the group's) gives a discount line, counted after the share.
  const base = Number(paid) > 0 ? Number(paid) : Number(charged);
  const share = Number(part) > 0 ? Number(part) : Number(fee) > 0 && base > 0 ? base / Number(fee) : 1;
  return { part: Math.min(1, Math.round(share * 100000) / 100000), monthPrice: price, ...(holiday ? { holiday: true } : {}) };
}
