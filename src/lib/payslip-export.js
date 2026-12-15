const money = value => `INR ${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const filenamePart = value => String(value || 'employee').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80);

// A real PDF download, without a popup or a browser print dialog.
export async function buildPayslipPdf(slip, employee = {}, settings = {}) {
  const [{ jsPDF }, { autoTable }] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);
  const doc = new jsPDF();
  const name = employee?.name || slip.userId?.name || 'Employee';
  doc.setFontSize(18);
  doc.text(String(settings.companyName || 'HRMS Pro'), 14, 20);
  doc.setFontSize(12);
  doc.text(`PAYSLIP - ${slip.month}`, 14, 29);
  const table = (head, body, startY) => {
    autoTable(doc, {
      startY, head: [head], body, margin: { left: 14, right: 14 },
      styles: { fontSize: 10, cellPadding: 3, overflow: 'linebreak' },
      headStyles: { fillColor: [30, 41, 59] },
      columnStyles: { 0: { cellWidth: 105 } },
    });
    return doc.lastAutoTable.finalY + 7;
  };
  let y = table(['Employee details', 'Value'], [
    ['Employee', name], ['Department', employee?.department || slip.userId?.department || '-'],
    ['Designation', employee?.designation || slip.userId?.designation || '-'],
    ['Pay period', slip.cycleLabel || slip.month], ['Status', slip.status || '-'],
    ['Days worked', String(slip.daysWorked ?? slip.presentDays ?? '-')],
    ['Paid leave days', String(slip.paidLeaveDays ?? 0)],
    ['Absent days', String(slip.absentDays ?? 0)],
    ['LOP days', String(slip.effectiveLopDays ?? slip.lopDays ?? 0)],
    ['Late LOP days', String(slip.lateLopDays ?? 0)],
    ['Retrospective LOP days', String(slip.retroLopDays ?? 0)],
    ['Payable days', String(slip.payableDays ?? '-')],
  ], 35);
  const earnings = slip.earningsArray?.length ? slip.earningsArray : [
    { label: 'Basic Pay', amount: slip.basicPay }, { label: 'HRA', amount: slip.hra },
    { label: 'Dearness Allowance', amount: slip.dearnessAllowance },
    { label: 'Conveyance Allowance', amount: slip.conveyanceAllowance },
    { label: 'Medical Allowance', amount: slip.medicalAllowance },
  ];
  y = table(['Earnings', 'Amount'], [
    ...earnings.map(row => [row.label || row.code, money(row.amount)]),
    ['Total earnings', money(slip.totalEarnings ?? slip.monthlyGross)],
  ], y);
  const deductions = slip.deductionsArray?.length ? slip.deductionsArray : [
    { label: 'Provident Fund', amount: slip.pf }, { label: 'ESI', amount: slip.esi },
    { label: 'Loss of Pay', amount: slip.lossOfPay },
    ...(slip.retroLopDays > 0 ? [{ label: 'Retrospective LOP', amount: (slip.salaryPerDay || 0) * slip.retroLopDays }] : []),
  ];
  y = table(['Deductions', 'Amount'], [
    ...deductions.map(row => [row.label || row.code, money(row.amount)]),
    ['Total deductions', money(slip.totalDeductions)],
  ], y);
  if (slip.bonuses?.length) y = table(['Bonuses', 'Amount'], slip.bonuses.map(row => [row.label || row.code, money(row.amount)]), y);
  table(['Net pay', money(slip.netPay)], [], y);
  return { doc, filename: `payslip_${filenamePart(name)}_${filenamePart(slip.month)}.pdf` };
}
