const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');

async function startLocalInterface(utilityProcess, directory) {
  if (!fs.existsSync(path.join(directory, 'server.js'))) throw new Error('The HRMS interface is missing. Run npm run desktop:interface before opening the EXE.');
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const env = Object.fromEntries(['SystemRoot','WINDIR','PATH','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA','SystemDrive'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  Object.assign(env, { NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: String(port), HRMS_INTERFACE_DIR: directory, HRMS_DESKTOP_RUNTIME: '1', NEXT_TELEMETRY_DISABLED: '1' });
  const processHandle = utilityProcess.fork(path.join(__dirname, 'local-next.cjs'), [], { env, stdio: 'pipe', serviceName: 'HRMS local interface' });
  let error = '';
  processHandle.stderr.on('data', data => { error = String(data).slice(-1000); });
  for (let attempt = 0; attempt < 150; attempt++) {
    const ready = await new Promise(resolve => {
      const request = http.get(`http://127.0.0.1:${port}/login`, reply => { reply.resume(); resolve(reply.statusCode === 200); });
      request.setTimeout(1000, () => { request.destroy(); resolve(false); }); request.on('error', () => resolve(false));
    });
    if (ready) return { port, process: processHandle };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  processHandle.kill(); throw new Error('The local HRMS interface could not start. ' + error);
}
module.exports = { startLocalInterface };
