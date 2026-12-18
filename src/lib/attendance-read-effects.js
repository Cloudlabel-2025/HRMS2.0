const fields = ['status', 'lateFlag', 'shortHours', 'shortfallMins', 'breakExcessMins'];
function values(record) {
  return { status: record.status, lateFlag: !!record.lateFlag, shortHours: !!record.shortHours, shortfallMins: record.shortfallMins ?? 0, breakExcessMins: record.breakExcessMins ?? 0 };
}
export function captureAttendanceStatus(records) {
  return new Map(records.map(record => [String(record._id), { ...values(record), updatedAt: record.updatedAt }]));
}
export function changedAttendanceStatus(records, before, today) {
  return records.flatMap(record => {
    const original = before.get(String(record._id));
    if (!record.clockIn || record.date !== today || !original) return [];
    const next = values(record);
    if (fields.every(field => original[field] === next[field])) return [];
    return [{ updateOne: { filter: { _id: record._id, ...(original.updatedAt ? { updatedAt: original.updatedAt } : {}) }, update: { $set: next } } }];
  });
}

export async function notifyConsecutiveLate({ Notification, managerId, employeeId, name, date, days }) {
  const dedupeKey = `consecutive-late:${managerId}:${employeeId}:${date}`;
  const createdAt = new Date();
  try {
    await Notification.updateOne({ dedupeKey }, { $setOnInsert: {
      dedupeKey, createdAt, updatedAt: createdAt, userId: managerId, title: 'Consecutive Late Days',
      message: `${name} has been late for ${days} consecutive days.`, type: 'attendance', refId: employeeId,
    } }, { upsert: true, timestamps: false });
  } catch (error) { if (error.code !== 11000) throw error; }
}
