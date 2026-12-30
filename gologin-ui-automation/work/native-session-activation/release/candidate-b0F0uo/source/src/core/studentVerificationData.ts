import { createHash } from 'node:crypto';

export interface StudentRecord {
  schoolName: string;
  firstName: string;
  lastName: string;
  birthMonth: number;
  birthDay: number;
  birthYear: number;
  email: string;
}

function parseBlock(lines: string[], index: number): StudentRecord {
  if (lines.length !== 7 || lines.some((line) => !line.trim())) {
    throw new Error(`Student record ${index + 1} must contain exactly seven nonempty field lines.`);
  }
  const [schoolName, firstName, lastName, month, day, year, email] = lines.map((line) => line.trim());
  if (![month, day, year].every((value) => /^\d+$/.test(value))) throw new Error(`Student record ${index + 1}: birth date must be numeric.`);
  const birthMonth = Number(month), birthDay = Number(day), birthYear = Number(year);
  const date = new Date(Date.UTC(birthYear, birthMonth - 1, birthDay));
  if (birthYear < 1900 || birthYear > new Date().getUTCFullYear() || date.getUTCFullYear() !== birthYear || date.getUTCMonth() !== birthMonth - 1 || date.getUTCDate() !== birthDay || date.getTime() > Date.now()) {
    throw new Error(`Student record ${index + 1}: invalid birth date.`);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`Student record ${index + 1}: invalid email.`);
  return { schoolName, firstName, lastName, birthMonth, birthDay, birthYear, email };
}

export function parseStudentRecords(text: string): StudentRecord[] {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];
  // Permit a final line terminator, but require exactly one blank separator.
  const body = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return body.split('\n\n').map((block, index) => parseBlock(block.split('\n'), index));
}

export function serializeStudentRecords(records: StudentRecord[]): string {
  const text = records.map((record) => [record.schoolName, record.firstName, record.lastName, record.birthMonth, record.birthDay, record.birthYear, record.email].join('\n')).join('\n\n');
  parseStudentRecords(text);
  return text ? `${text}\n` : '';
}

export function recordFingerprint(record: StudentRecord): string {
  return createHash('sha256').update(serializeStudentRecords([record])).digest('hex');
}
