const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {listenLoopback}=require('../desktop/loopback.cjs');

test('Windows denied and occupied ports retry on loopback without unhandled errors',async()=>{
  const server=new EventEmitter(),calls=[];
  server.listen=(port,host)=>{calls.push({port,host});queueMicrotask(()=>{
    if(calls.length<3)server.emit('error',Object.assign(new Error('Denied'),{code:calls.length===1?'EACCES':'EADDRINUSE'}));
    else server.emit('listening');
  });};
  server.address=()=>({port:calls.at(-1).port});
  assert.equal(await listenLoopback(server),calls.at(-1).port);
  assert.equal(calls.length,3);assert.equal(calls[0].port,0);
  assert.ok(calls.every(call=>call.host==='127.0.0.1'));
  assert.ok(calls.slice(1).every(call=>call.port>=1024 && call.port<49152));
  assert.equal(server.listenerCount('error'),0);assert.equal(server.listenerCount('listening'),0);
});
test('a device denying all local ports stops with a clear error after bounded retries',async()=>{
  const server=new EventEmitter();let calls=0;
  server.listen=()=>{calls++;queueMicrotask(()=>server.emit('error',Object.assign(new Error('Denied'),{code:'EACCES'})));};
  await assert.rejects(listenLoopback(server),/saved work is preserved/);assert.equal(calls,6);
});
test('unexpected startup failures are reported without repeated port probing',async()=>{
  const server=new EventEmitter();let calls=0;
  server.listen=()=>{calls++;throw Object.assign(new Error('Bad arguments'),{code:'EINVAL'});};
  await assert.rejects(listenLoopback(server),/Bad arguments/);assert.equal(calls,1);assert.equal(server.listenerCount('error'),0);
});
