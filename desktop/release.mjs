import {spawn} from 'node:child_process';
import {build,Platform} from 'electron-builder';

const certificateSha1=process.env.HRMS_WINDOWS_CERT_SHA1;
if(!process.env.WIN_CSC_LINK && !process.env.CSC_LINK && !certificateSha1) {
  throw new Error('A Windows publisher code-signing certificate is required. Configure WIN_CSC_LINK/CSC_LINK using your secure signing provider, or HRMS_WINDOWS_CERT_SHA1 for an installed certificate. No unsigned release will be produced.');
}
for(const script of ['node_modules/electron/install.js','desktop/build.mjs','desktop/prepare-interface.mjs']) {
  const child=spawn(process.execPath,['--use-system-ca',script],{stdio:'inherit',windowsHide:true});
  const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
  if(code!==0)process.exit(code || 1);
}
await build({targets:Platform.WINDOWS.createTarget('nsis'),config:{
  extends:'./electron-builder.yml',forceCodeSigning:true,
  win:{signAndEditExecutable:true,...(certificateSha1?{signtoolOptions:{certificateSha1}}:{})},
}});
