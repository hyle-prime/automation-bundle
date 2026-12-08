let opening;
function database() {
  opening ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('student-workspace-pdfs', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('pdfs', {keyPath:'id'});
      store.createIndex('ownerId', 'ownerId');
      store.createIndex('ownerRecord', ['ownerId','recordId']);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opening = null; reject(new Error('PDF_STORAGE_ERROR')); };
  });
  return opening;
}
async function transact(mode, operation) {
  const db = await database();
  return new Promise((resolve,reject) => {
    const tx = db.transaction('pdfs', mode);
    const result = operation(tx.objectStore('pdfs'));
    tx.oncomplete = () => resolve(result.result);
    tx.onerror = tx.onabort = () => reject(new Error('PDF_STORAGE_ERROR'));
  });
}
export async function savePdf(recordId, result, ownerId) {
  if(!ownerId) throw new Error('PDF_STORAGE_ERROR');
  const pdf = {id:crypto.randomUUID(), recordId, ownerId, ...result};
  await transact('readwrite', store => store.add(pdf));
  return pdf.id;
}
export async function savePdfPair(recordId,result,ownerId){
  if(!ownerId || !recordId || !result?.request_id || !Array.isArray(result.files) || result.files.length!==2)throw new Error('PDF_PAIR_REQUIRED');
  const kinds=['transcript','enrollment_verification'];
  const rows=kinds.map((kind,index)=>{
    const file=result.files[index];
    if(file?.kind!==kind || file.file_index!==index || file.request_id!==result.request_id || !(file.blob instanceof Blob) ||
       file.byte_count!==file.blob.size || !/^[a-f0-9]{64}$/.test(file.sha256) || file.pages!==[4,1][index] || !file.filename)throw new Error('PDF_PAIR_INVALID');
    // Persist opaque Blob and whitelisted transport metadata only, never bytes
    // plus Blob twice, host payloads, student fields, or input copies.
    return {id:`${result.request_id}:${kind}`,recordId,ownerId,request_id:result.request_id,file_index:index,
      kind,fileName:file.filename,contentType:file.contentType,pages:file.pages,sha256:file.sha256,
      byte_count:file.byte_count,blob:file.blob,createdAt:result.createdAt};
  });
  const db=await database();
  await new Promise((resolve,reject)=>{
    const tx=db.transaction('pdfs','readwrite');
    tx.oncomplete=()=>resolve();tx.onerror=tx.onabort=()=>reject(new Error('PDF_STORAGE_ERROR'));
    const store=tx.objectStore('pdfs');
    for(const row of rows)store.add(row);
  });
  return rows.map(row=>row.id);
}
export async function listPdfs(ownerId) {
  if(!ownerId) return [];
  const rows = await transact('readonly', store => store.index('ownerId').getAll(ownerId));
  return rows.sort((a,b) => b.createdAt.localeCompare(a.createdAt) || (b.request_id || b.id).localeCompare(a.request_id || a.id) || (a.file_index ?? 0)-(b.file_index ?? 0));
}
export function countPdfs(recordId,ownerId) { return transact('readonly', store => store.index('ownerRecord').count([ownerId,recordId])); }
export async function getOwnedPdf(id,ownerId) {
  const pdf=await transact('readonly',store=>store.get(id));
  if(!pdf || pdf.ownerId!==ownerId)throw new Error('PDF_NOT_FOUND');
  return pdf;
}
