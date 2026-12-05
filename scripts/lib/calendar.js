// サービス日（YYYYMMDD）に走る service_id の集合を calendar / calendar_dates から求める。
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export function weekdayOf(yyyymmdd) {
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function addDays(yyyymmdd, n) {
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10).replaceAll('-', '');
}

export function activeServices(date, calendar, calendarDates) {
  const set = new Set();
  const wd = WEEKDAYS[weekdayOf(date)];
  for (const c of calendar) {
    if (c.start_date <= date && date <= c.end_date && c[wd] === '1') set.add(c.service_id);
  }
  for (const cd of calendarDates) {
    if (cd.date !== date) continue;
    if (cd.exception_type === '1') set.add(cd.service_id);
    else if (cd.exception_type === '2') set.delete(cd.service_id);
  }
  return set;
}

// 日本時間の今日（YYYYMMDD）
export function todayJst(now = Date.now()) {
  return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10).replaceAll('-', '');
}
