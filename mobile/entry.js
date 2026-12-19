import './globals.js';
import { registerPlugin } from '@capacitor/core';
import { createMobileRuntime } from './runtime.js';
import { renderApp } from './app.jsx';
try {
  const SQL = await window.initSqlJs({ locateFile: file => '/assets/' + file });
  const native = registerPlugin('HrmsDevice');
  const runtime = await createMobileRuntime({ native, SQL });
  renderApp(runtime);
} catch (error) {
  document.getElementById('root').textContent = 'HRMS could not open local storage. ' + error.message + ' Your existing saved files have not been cleared.';
}
