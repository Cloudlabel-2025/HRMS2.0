import './globals.js';
import { createMobileRuntime } from './runtime.js';
import { renderApp } from './app.jsx';
const SQL = await window.initSqlJs({ locateFile: file=>'/assets/'+file });
const runtime = await createMobileRuntime({ native: window.hrmsTestNative, SQL });
window.hrmsTestRuntime = runtime; // This entry is never included in the APK.
renderApp(runtime);
