/* Map the workflow record to the public document-bridge adapter without changing values. */
(() => {
  const request = async (method, record, onRequestId = async () => {}, signal) => {
    if (!record || ![record.schoolName, record.firstName, record.lastName].every(value => typeof value === 'string' && value.trim()) ||
      ![record.birthMonth, record.birthDay, record.birthYear].every(Number.isInteger)) throw new Error('Invalid student document request.');
    return DocumentPdfBridge[method]({
      school: record.schoolName, first_name: record.firstName, last_name: record.lastName,
      birth_month: record.birthMonth, birth_day: record.birthDay, birth_year: record.birthYear
    }, { onRequestId, signal, timeoutMs: 180_000 });
  };
  const requestPdf = (record,onRequestId,signal) => request('requestPdf',record,onRequestId,signal);
  const requestPdfs = (record,onRequestId,signal) => request('requestPdfs',record,onRequestId,signal);
  const requestTranscript = (record,onRequestId,signal) => request('requestTranscript',record,onRequestId,signal);
  globalThis.StudentPdfNativeAdapter = Object.freeze({ requestPdf, requestPdfs, requestTranscript });
})();
