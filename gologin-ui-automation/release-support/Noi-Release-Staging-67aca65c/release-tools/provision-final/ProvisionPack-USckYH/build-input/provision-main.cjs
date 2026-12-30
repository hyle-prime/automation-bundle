'use strict';
// Standalone package entry only. Deliberately inert in reviewed source.
const releaseSpki="MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEKYkGG1aRg6S3vrlE7NLTnFv1_k_gnTJSQ67LkeTfSJW8zHfvA-cq7v8kzKYxga99wy_Kv61igaEP8QUdG0g-gQ";
const vaultRoot="C:\\Users\\HuyHaySuy\\AppData\\Local\\NoiIdentityVault-01";
if(releaseSpki!==null && vaultRoot!==null){
  const fs=require('node:fs');
  const path=require('node:path');
  const {createHash,createPublicKey}=require('node:crypto');
  const {app,dialog}=require('electron');
  const {makeGuardedProvisioner}=require('./guarded-provision.cjs');
  const {verifyProvisionMetadata,provisionFileHash,provisionNoiNativeInstallation}=require('./provision.cjs');
  const readSidecar=file=>{
    if(fs.realpathSync.native(file).toLowerCase()!==file.toLowerCase() || fs.lstatSync(file).isSymbolicLink())throw Error('NOI_PROVISION_REFUSED');
    const fd=fs.openSync(file,'r');
    try {
      const status=fs.fstatSync(fd);
      if(!status.isFile() || status.nlink!==1 || status.size<1 || status.size>8192)throw Error('NOI_PROVISION_REFUSED');
      const buffer=Buffer.alloc(status.size+1);
      let count=0, chunk;
      while(count<buffer.length && (chunk=fs.readSync(fd,buffer,count,buffer.length-count,null))>0)count+=chunk;
      if(count!==status.size)throw Error('NOI_PROVISION_REFUSED');
      return buffer.subarray(0,count);
    }finally{fs.closeSync(fd);}
  };
  let reviewedMetadata;
  const run=makeGuardedProvisioner({app,platform:process.platform,processType:process.type,execPath:process.execPath,
    resourcesPath:process.resourcesPath,args:process.argv.slice(1),releaseSpki,vaultRoot,readSidecar,
    verifyMetadata:metadata=>{verifyProvisionMetadata(metadata);reviewedMetadata=metadata;},hashFile:file=>provisionFileHash(file,768*1024*1024),
    confirm:async ({windowsName,userData,approvalId,vaultRoot})=>(await dialog.showMessageBox({type:'warning',
      title:'Nối: xác nhận tạo danh tính',message:'Tạo một danh tính Nối mới cho đúng tài khoản này?',
      detail:`Tài khoản: ${windowsName}\nDữ liệu ứng dụng: ${userData}\nKho riêng: ${vaultRoot}\nMã duyệt: ${approvalId}\nChỉ tạo một tệp danh tính DPAPI mới, không ghi đè. Electron có thể cập nhật siêu dữ liệu Local State thông thường. Không đọc cấu hình GoLogin hay đổi proxy.`,
      buttons:['Hủy','Tạo danh tính'],defaultId:0,cancelId:0,noLink:true})).response===1,
    createInstallation:provisionNoiNativeInstallation});
  run().then(async ({publicSpki,fingerprintSha256})=>{
    try {
      if(typeof publicSpki!=='string'||!/^[A-Za-z0-9_-]{122}$/.test(publicSpki))throw Error();
      const der=Buffer.from(publicSpki,'base64url');
      const point=createPublicKey({key:der,type:'spki',format:'der'});
      if(point.asymmetricKeyType!=='ec'||point.asymmetricKeyDetails?.namedCurve!=='prime256v1'||
         point.export({type:'spki',format:'der'}).toString('base64url')!==publicSpki||
         createHash('sha256').update(der).digest('hex')!==fingerprintSha256)throw Error();
      const logs=path.win32.join(path.win32.dirname(process.execPath),'provision-runtime','logs');
      if(!reviewedMetadata||!reviewedMetadata.groups.some(row=>row.file===logs&&row.isFile===false))throw Error();
      verifyProvisionMetadata(reviewedMetadata);
      fs.writeFileSync(path.win32.join(logs,'noi-public-identity.json'),JSON.stringify({v:1,publicSpki,fingerprintSha256}),{flag:'wx',mode:0o600});
      await dialog.showMessageBox({type:'info',title:'Nối: đã tạo danh tính',message:'Đã lưu biên bản công khai trong thư mục thử có bảo vệ.',buttons:['Đóng'],noLink:true});
      app.exit(0);
    } catch {
      await dialog.showMessageBox({type:'warning',title:'Nối: đã tạo danh tính',message:'Không ghi được biên bản công khai. Không chạy lại hoặc xóa danh tính.',buttons:['Đóng'],noLink:true});
      app.exit(2);
    }
  },async(error)=>{
    if(error?.message==='NOI_IDENTITY_PUBLISHED_NEEDS_REVIEW'){
      if(app.isReady())await dialog.showMessageBox({type:'warning',title:'Nối',message:'Đã ghi danh tính. Cần kiểm tra kho riêng; không chạy lại hoặc xóa danh tính.',buttons:['Đóng']});
      app.exit(2);return;
    }
    if(app.isReady())await dialog.showMessageBox({type:'error',title:'Nối',message:'Không tạo danh tính. Kiểm tra lại điều kiện duyệt.',buttons:['Đóng']});
    app.exit(1);
  }).catch(()=>app.exit(1));
}else{
  // A copied or generically packed template has no provisioning behavior.
  if(process.type==='browser')require('electron').app.exit(1);
}
