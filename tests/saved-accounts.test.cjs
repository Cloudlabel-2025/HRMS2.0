const {test}=require('node:test');
const assert=require('node:assert/strict');
const {LocalStore}=require('../desktop/store.cjs');
const {DesktopService}=require('../desktop/service.cjs');

function fixture(t) {
  const store=new LocalStore(':memory:');t.after(()=>store.close());
  const users=[{_id:'alice',name:'Alice',email:'alice@example.invalid',role:'employee',joinDate:'2020-01-01'},{_id:'bob',name:'Bob',email:'bob@example.invalid',role:'employee',joinDate:'2020-01-01'}];
  const passwords=new Map(users.map(user=>[user.email,user.name+'-hrms-password']));
  let current=null,offline=false,denied=0,substitute=null,now=new Date('2026-12-19T04:30:00Z'),resets=0;
  const calls=[];
  const transport=async(url,{method,body})=>{
    calls.push({url,method,body});if(offline)throw new Error('Network unavailable');
    const reply=(data,status=200)=>({status,json:status<400?{success:true,data}:{success:false,error:data}});
    if(url.endsWith('/api/auth/login')){
      if(denied)return reply('Account is restricted',denied);
      current=users.find(user=>user.email===body.email);
      if(!current||passwords.get(current.email)!==body.password)return reply('Invalid email or password',401);
      return reply({user:substitute||current,isFirstLogin:false});
    }
    if(url.endsWith('/api/desktop/snapshot'))return reply({user:current,previousServerOrigins:['https://hrms-2-0-one.vercel.app'],settings:{timezone:'Asia/Kolkata'},schedules:{'2026-12-19':{startTime:'10:00',endTime:'18:00',earlyLoginWindow:120}},attendance:[],requests:[],leaves:[]});
    if(url.endsWith('/api/auth/me'))return reply(current);
    throw new Error('Unexpected request');
  };
  let service;
  const restart=()=>{service=new DesktopService({store,transport,clock:()=>now,resetSession:async()=>{current=null;resets++;}});return service;};restart();
  const login=async index=>{const user=users[index];return service.login({email:user.email,password:passwords.get(user.email)});};
  return {store,users,passwords,calls,login,restart,get service(){return service;},get resets(){return resets;},offline:value=>{offline=value;},deny:status=>{denied=status;},substitute:user=>{substitute=user;},time:value=>{now=new Date(value);}};
}

test('first online sign-in saves a password verifier without a PIN or readable password',async t=>{
  const f=fixture(t);await f.login(0);const owner=f.service.owner;
  const account=f.store.get(owner,'account');assert.equal(account.credential.type,'password');assert.equal(account.pin,undefined);
  assert.ok(!JSON.stringify(account).includes('Alice-hrms-password'));
  f.service.lock();const metadata=f.service.state().accounts;
  assert.equal(metadata[0].name,'Alice');assert.equal(metadata[0].email,'alice@example.invalid');
  assert.equal(metadata[0].credential,undefined);assert.equal(metadata[0].salt,undefined);assert.equal(metadata[0].hash,undefined);
  assert.ok(!JSON.stringify(metadata).includes(account.credential.hash));
});

test('choosing another saved user unlocks only that users local work and clears other sessions',async t=>{
  const f=fixture(t);await f.login(0);const alice=f.service.owner;f.service.clockIn();
  f.service.lock();await f.login(1);const bob=f.service.owner;f.service.clockIn();f.service.lock();
  const before=f.calls.length,resets=f.resets;
  await assert.rejects(f.service.loginSaved({accountId:alice,password:'Bob-hrms-password',offline:true}),/Incorrect HRMS/);
  await f.service.loginSaved({accountId:alice,password:'Alice-hrms-password',offline:true});
  assert.equal(f.service.owner,alice);assert.equal(f.service.state().user.name,'Alice');assert.equal(f.calls.length,before);
  assert.equal(f.resets,resets+1);assert.equal(f.store.get('device','remoteAccount'),null);
  f.service.lock();f.restart();
  assert.equal(f.service.state().accounts.length,2);
  await f.service.loginSaved({accountId:bob,password:'Bob-hrms-password',offline:true});
  assert.equal(f.service.owner,bob);assert.equal(f.service.state().user.name,'Bob');
  assert.ok(f.store.get(alice,'day:2026-12-19'));assert.ok(f.store.get(bob,'day:2026-12-19'));
});

test('saved online sign-in revalidates changed passwords; invalid login is never retried with refresh',async t=>{
  const f=fixture(t);await f.login(0);const owner=f.service.owner;f.service.lock();
  f.passwords.set(f.users[0].email,'Alice-new-password');
  const before=f.calls.length;
  await assert.rejects(f.service.loginSaved({accountId:owner,password:'Alice-hrms-password'}),/Invalid email/);
  assert.equal(f.calls.length,before+1);assert.ok(!f.service.owner);
  await assert.rejects(f.service.loginSaved({accountId:owner,password:'Alice-hrms-password',offline:true}),/sign in online/);
  await f.service.loginSaved({accountId:owner,password:'Alice-new-password'});f.service.lock();
  await f.service.loginSaved({accountId:owner,password:'Alice-new-password',offline:true});assert.equal(f.service.owner,owner);
});

test('a reachable server restriction cannot fall back to the offline password cache',async t=>{
  const f=fixture(t);await f.login(0);const owner=f.service.owner;f.service.lock();f.deny(403);
  await assert.rejects(f.service.loginSaved({accountId:owner,password:'Alice-hrms-password'}),/restricted/);
  await assert.rejects(f.service.loginSaved({accountId:owner,password:'Alice-hrms-password',offline:true}),/sign in online/);
  assert.ok(!f.service.owner);
});

test('network failures allow saved password sign-in while expiry preserves pending data',async t=>{
  const f=fixture(t);await f.login(0);const owner=f.service.owner;f.service.clockIn();f.service.lock();f.offline(true);
  await f.service.loginSaved({accountId:owner,password:'Alice-hrms-password'});f.service.lock();
  f.time('2027-01-01T00:00:00Z');
  await assert.rejects(f.service.loginSaved({accountId:owner,password:'Alice-hrms-password',offline:true}),/renew offline/);
  assert.ok(f.store.get(owner,'day:2026-12-19'));assert.ok(f.service.savedAccounts()[0].requiresOnline);
});

test('offline password attempt limits survive restarting the app',async t=>{
  const f=fixture(t);await f.login(0);const owner=f.service.owner;f.service.lock();
  for(let i=0;i<5;i++)await assert.rejects(f.service.loginSaved({accountId:owner,password:'wrong-password',offline:true}),/Incorrect/);
  f.restart();await assert.rejects(f.service.loginSaved({accountId:owner,password:'Alice-hrms-password',offline:true}),/Wait one minute/);
  f.time('2026-12-19T04:31:01Z');await f.service.loginSaved({accountId:owner,password:'Alice-hrms-password',offline:true});
  assert.equal(f.service.owner,owner);
});

test('legacy PIN profiles upgrade online using the normal password without losing queued work',async t=>{
  const f=fixture(t),user=f.users[0];await f.service.login({email:user.email,password:'Alice-hrms-password',pin:'123456'});
  const owner=f.service.owner;f.service.clockIn();f.service.lock();
  await assert.rejects(f.service.loginSaved({accountId:owner,password:'Alice-hrms-password',offline:true}),/upgrade this saved account/);
  await f.service.loginSaved({accountId:owner,password:'Alice-hrms-password'});
  assert.equal(f.store.get(owner,'account').pin,undefined);assert.equal(f.store.get(owner,'account').credential.type,'password');
  assert.ok(f.store.get(owner,'day:2026-12-19'));
});

test('saved selection never accepts a different identity returned by online login',async t=>{
  const f=fixture(t);await f.login(0);const owner=f.service.owner;f.service.lock();f.substitute(f.users[1]);
  await assert.rejects(f.service.loginSaved({accountId:owner,password:'Alice-hrms-password'}),/different account/);
  assert.ok(!f.service.owner);assert.equal(f.service.savedAccounts().length,1);
});

test('selecting an older-server profile migrates that selected users work to the current backend',async t=>{
  const f=fixture(t);f.service.server='https://hrms-2-0-one.vercel.app';await f.login(0);
  const old=f.service.owner;f.service.clockIn();f.service.lock();
  await f.login(1);f.service.lock();
  await f.service.loginSaved({accountId:old,password:'Alice-hrms-password'});
  assert.notEqual(f.service.owner,old);assert.equal(f.service.server,'https://hrms-2-0-gamma.vercel.app');
  assert.equal(f.service.state().user.name,'Alice');assert.ok(f.store.get(f.service.owner,'day:2026-12-19'));
  assert.equal(f.store.get(old,'account').migratedTo,'https://hrms-2-0-gamma.vercel.app');
});
