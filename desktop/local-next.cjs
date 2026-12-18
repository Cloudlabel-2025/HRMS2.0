// Run by Electron's utilityProcess using its bundled Node runtime. The parent
// supplies a minimal environment and serves all APIs itself through the gateway.
const path = require('node:path');
process.chdir(process.env.HRMS_INTERFACE_DIR);
require(path.join(process.env.HRMS_INTERFACE_DIR, 'server.js'));
