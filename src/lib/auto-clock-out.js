// Convert a schedule's wall-clock deadline into an instant, independently of
// the computer's timezone. The grace period is measured in schedule minutes.
export function autoClockOutDeadline(date, shift, timezone = 'Asia/Kolkata') {
  const valid = value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value || '');
  if (!valid(shift?.startTime) || !valid(shift?.endTime)) return null;
  const minutes = value => Number(value.slice(0,2))*60+Number(value.slice(3));
  let end = minutes(shift.endTime);
  if (end < minutes(shift.startTime)) end += 1440;
  const buffer = Number(shift.autoLogoutAfterShiftEnd ?? 360);
  if (!Number.isFinite(buffer) || buffer < 0) return null;
  const target = Date.parse(date+'T00:00:00Z')+(end+buffer)*60000;
  if (!Number.isFinite(target)) return null;
  let instant = target;
  const format = new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  for(let i=0;i<4;i++) {
    const fields=format.formatToParts(new Date(instant)),get=key=>fields.find(item=>item.type===key).value;
    const wall=Date.parse(`${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:00Z`);
    if(wall===target)return new Date(instant).toISOString();
    instant+=target-wall;
  }
  return null; // A nonexistent wall time must be reviewed, never guessed.
}
