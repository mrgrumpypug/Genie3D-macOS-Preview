export const reportKinds = ['Bug report', 'Feature request', 'Print result'] as const;
export type ReportKind = typeof reportKinds[number];
export type Question = { label: string; options?: string[]; optional?: boolean; hint?: string };

const area: Question = {
  label: 'Where in Genie?',
  options: ['Setup', 'Generation', 'Editing', 'Projects', 'Cookie cutter', 'Export', 'Printing', 'Remote workspace', 'Other'],
};

export const questions: Record<ReportKind, Question[]> = {
  'Bug report': [
    area,
    { label: 'What happened?', hint: 'Describe the steps and what went wrong.' },
    { label: 'What did you expect?', optional: true },
    { label: 'How often?', options: ['Every time', 'Sometimes', 'Once', 'Unsure'], optional: true },
  ],
  'Feature request': [
    area,
    { label: 'What would you like to do?', hint: 'Describe the result you want and what gets in the way.' },
    { label: 'How do you do it today?', optional: true },
  ],
  'Print result': [
    { label: 'Last successful step', options: ['None yet', 'Model exported', 'Opened in slicer', 'Sliced', 'Printer received job', 'Print started', 'Print finished'] },
    { label: 'Outcome', options: ['As expected', 'Still testing', 'Slicer would not open', 'Wrong size', 'Wrong orientation', 'Missing supports', 'Excessive supports', 'Transfer failed', 'Printer rejected job', 'Adhesion problem', 'Other issue'] },
    { label: 'Slicer', options: ['Bambu Studio', 'Creality Print', 'PrusaSlicer', 'OrcaSlicer', 'Other'], optional: true },
    { label: 'Printer family', options: ['Bambu Lab', 'Creality', 'Prusa', 'Other'], optional: true },
    { label: 'Connection', options: ['Wi-Fi', 'Ethernet', 'USB', 'Memory card', 'Other'], optional: true },
    { label: 'Supports', options: ['None', 'Automatic', 'Manual', 'Mixed'], optional: true },
    { label: 'File format', options: ['STL', '3MF', 'G-code', 'Other'], optional: true },
    { label: 'Material', options: ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'Resin', 'Other'], optional: true },
    { label: 'More details', optional: true, hint: 'For example, the slicer version or expected and actual size.' },
  ],
};

// Only the fields visible on the selected form may enter the reviewed text.
export function buildReport(kind: ReportKind, answers: Record<string, string>, appVersion?: string) {
  const lines = [`Genie3D · ${kind}`];
  if (appVersion) lines.push(`App version — ${appVersion}`);
  for (const { label, options, optional } of questions[kind]) {
    const value = answers[label]?.trim();
    if (!value) {
      if (!optional) return '';
      continue;
    }
    if (options && !options.includes(value)) return '';
    lines.push(`${label}\n${value}`);
  }
  return lines.join('\n\n');
}
