const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
globalThis.AsyncLocalStorage=require('node:async_hooks').AsyncLocalStorage;
const {transformSync}=require('next/dist/build/swc');
const {NextRequest}=require('next/server');
const source=transformSync(fs.readFileSync('src/proxy.js','utf8'),{filename:'src/proxy.js',jsc:{parser:{syntax:'ecmascript'},target:'es2022'},module:{type:'commonjs'}});
const scope={exports:{}};vm.runInNewContext(source.code,{require,module:scope,exports:scope.exports,process});
const {proxy}=scope.exports;
test('retired mobile clients cannot log in, refresh, read or sync through the backend',async()=>{
  for(const agent of ['Dalvik/2.1.0 (Linux; U; Android 14)','Mozilla/5.0 (Linux; Android 15; wv) Chrome/135 Mobile','Mozilla/5.0 (iPhone; CPU iPhone OS 18)','HRMS-Mobile']) {
    for(const path of ['/api/auth/login','/api/auth/refresh','/api/desktop/snapshot','/api/desktop/sync','/api/attendance']) {
      const result=proxy(new NextRequest('https://hrms.example'+path,{method:'POST',headers:{'user-agent':agent}}));
      assert.equal(result.status,403);assert.equal((await result.json()).code,'MOBILE_APP_DISABLED');assert.equal(result.headers.get('cache-control'),'no-store, max-age=0');
    }
  }
  assert.equal(proxy(new NextRequest('https://hrms.example/login',{headers:{'user-agent':'Android'}})).status,403);
  assert.equal(proxy(new NextRequest('https://hrms.example/api/auth/login',{headers:{origin:'https://localhost'}})).status,403);
});
test('the Windows EXE, desktop browser and scheduled jobs remain permitted',()=>{
  const previous=process.env.MAINTENANCE_MODE;delete process.env.MAINTENANCE_MODE;
  try {for(const agent of ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/45.8.2 Chrome/','Mozilla/5.0 (Windows NT 10.0) Chrome/135','vercel-cron/1.0']) {
    const result=proxy(new NextRequest('https://hrms.example/api/desktop/sync',{method:'POST',headers:{'user-agent':agent}}));
    assert.equal(result.headers.get('x-middleware-next'),'1');
  }}finally{if(previous===undefined)delete process.env.MAINTENANCE_MODE;else process.env.MAINTENANCE_MODE=previous;}
});
