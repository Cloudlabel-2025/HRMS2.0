const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const {listenLoopback}=require('./loopback.cjs');

async function startLocalInterface(utilityProcess, directory) {
  for(let attempt=0;attempt<3;attempt++) {
    try{return await startAttempt(utilityProcess,directory);}
    catch(error){if(!['EACCES','EADDRINUSE'].includes(error.code))throw error;}
  }
  throw new Error('Windows blocked the local HRMS interface. Your saved work is preserved. Ask your IT administrator to review the application’s loopback permissions.');
}
async function startAttempt(utilityProcess, directory) {
  if (!fs.existsSync(path.join(directory, 'server.js'))) throw new Error('The HRMS interface is missing. Run npm run desktop:interface before opening the EXE.');
  const probe = net.createServer();
  const port = await listenLoopback(probe); await new Promise(resolve => probe.close(resolve));
  const env = Object.fromEntries(['SystemRoot','WINDIR','PATH','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA','SystemDrive'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  Object.assign(env, { NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: String(port), HRMS_INTERFACE_DIR: directory, HRMS_DESKTOP_RUNTIME: '1', NEXT_TELEMETRY_DISABLED: '1' });
  const processHandle = utilityProcess.fork(path.join(__dirname, 'local-next.cjs'), [], { env, stdio: 'pipe', serviceName: 'HRMS local interface' });
  let error = '';
  let exited=false;
  processHandle.on('exit',()=>{exited=true;});
  processHandle.on('error',failure=>{error=failure.message;exited=true;});
  processHandle.stderr.on('data', data => { error = String(data).slice(-1000); });
  for (let attempt = 0; attempt < 150; attempt++) {
    if(exited)break;
    const ready = await new Promise(resolve => {
      const request = http.get(`http://127.0.0.1:${port}/login`, reply => { reply.resume(); resolve(reply.statusCode === 200); });
      request.setTimeout(1000, () => { request.destroy(); resolve(false); }); request.on('error', () => resolve(false));
    });
    if (ready) return { port, process: processHandle };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  processHandle.kill();
  const failure=new Error('The local HRMS interface could not start. ' + error);
  failure.code=error.match(/EACCES|EADDRINUSE/)?.[0];throw failure;
}
module.exports = { startLocalInterface };
