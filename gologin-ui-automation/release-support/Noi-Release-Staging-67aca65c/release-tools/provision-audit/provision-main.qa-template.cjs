'use strict';
// Standalone package entry only. Deliberately inert in reviewed source.
const releaseSpki=null;
if(releaseSpki!==null){
  const fs=require('node:fs');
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
  const run=makeGuardedProvisioner({app,platform:process.platform,processType:process.type,execPath:process.execPath,
    resourcesPath:process.resourcesPath,args:process.argv.slice(1),releaseSpki,readSidecar,
    verifyMetadata:verifyProvisionMetadata,hashFile:file=>provisionFileHash(file,768*1024*1024),
    confirm:async ({windowsName,userData,approvalId})=>(await dialog.showMessageBox({type:'warning',
      title:'Nối: xác nhận tạo danh tính',message:'Tạo một danh tính Nối mới cho đúng tài khoản này?',
      detail:`Tài khoản: ${windowsName}\nDữ liệu ứng dụng: ${userData}\nMã duyệt: ${approvalId}\nChỉ tạo một tệp danh tính DPAPI mới. Không ghi đè, mở GoLogin hoặc đổi proxy.`,
      buttons:['Hủy','Tạo danh tính'],defaultId:0,cancelId:0,noLink:true})).response===1,
    createInstallation:provisionNoiNativeInstallation});
  run().then(async ({publicSpki,fingerprintSha256})=>{
    await dialog.showMessageBox({type:'info',title:'Nối: đã tạo danh tính',message:'Chỉ có thông tin công khai bên dưới.',
      detail:`Public SPKI:\n${publicSpki}\nSHA-256:\n${fingerprintSha256}`,buttons:['Đóng'],noLink:true});
    app.exit(0);
  },async()=>{
    if(app.isReady())await dialog.showMessageBox({type:'error',title:'Nối',message:'Không tạo danh tính. Kiểm tra lại điều kiện duyệt.',buttons:['Đóng']});
    app.exit(1);
  }).catch(()=>app.exit(1));
}else{
  // A copied or generically packed template has no provisioning behavior.
  if(process.type==='browser')require('electron').app.exit(1);
}
