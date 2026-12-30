export type NativeReleaseTrust = Readonly<{
  spki:string;
  releaseId:string;
  extensionId:string;
  fixedPaths:Readonly<{browserPath:string;appPath:string;helperPath:string;asarPath:string}>;
  installedHelperSha256:string;
  installationSpki:string;
  systemPowerShellSha256:string;
  vaultRoot:string;
}>;
export function prepareNoiInstalledRelease(options:{
  trust:NativeReleaseTrust|null; resourcesPath:string; packaged:boolean; expectedExtensionId:string;
}): Promise<Readonly<{helperPath:string;installationSpki:string;systemRoot:string;browserImages:readonly string[];cipher:Buffer}>|null>;
export function prepareNoiDesktopRelease(options:Parameters<typeof prepareNoiInstalledRelease>[0]):
  Promise<Readonly<{helperPath:string;installationSpki:string;systemRoot:string;browserImages:readonly string[]}>|null>;
export function prepareNoiSignerRelease(options:Parameters<typeof prepareNoiInstalledRelease>[0]):
  Promise<Readonly<{helperPath:string;installationSpki:string;systemRoot:string;
    readVerifiedCipher():Promise<Buffer|null>}>|null>;
export function verifyNoiReleaseEntry(options:Parameters<typeof prepareNoiInstalledRelease>[0] & {
  platform:string; execPath:string; inspect:(files:string[], readReceipt:boolean)=>Promise<unknown[]>;
}):ReturnType<typeof prepareNoiDesktopRelease>;
