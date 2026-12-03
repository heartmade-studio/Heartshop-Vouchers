"use strict";
// Offline regression tests: production scripts, synthetic DOM/storage, no network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const root = path.resolve(__dirname, '../..');
const source = name => fs.readFileSync(path.join(root, 'public/heartshop/assets', name), 'utf8');
function storage() {
  const data = new Map();
  return { data, getItem:k=>data.get(k)??null, setItem:(k,v)=>data.set(k,v), removeItem:k=>data.delete(k) };
}
function page(file, store = storage(), lang = 'pl', dataset = {}) {
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, {
      textContent:'', value:'', checked:false, hidden:false, disabled:false,
      dataset:{}, style:{}, classList:{toggle(){}}, handlers:{},
      addEventListener(type,fn) { this.handlers[type]=fn; }, setAttribute(){},
      querySelector(sel) { return sel.includes(':checked') ? {value:'kurier'} : element(id+sel); },
      querySelectorAll(){return [];}, append(){}, focus(){}, scrollIntoView(){},
    });
    return nodes.get(id);
  }
  const redirects=[];
  const context = {
    AbortController, URL, URLSearchParams, Date, JSON, crypto:webcrypto, Uint8Array, TextEncoder, CSS:{escape:x=>x},
    location:{search:'',pathname:'/heartshop/'+file,assign:u=>redirects.push(u)},
    document:{documentElement:{lang,dataset,style:{setProperty(){}}},getElementById:element,querySelectorAll:()=>[],createElement:()=>element('created'),head:{append(){}}},
    sessionStorage:store, fetch:()=>new Promise(()=>{}), setTimeout(){},
  };
  context.window=context;
  vm.createContext(context);
  vm.runInContext(source('i18n.js'),context);
  return {context,element,store,redirects,run:name=>vm.runInContext(source(name),context)};
}
const order={name:'TEST',number:'TEST-1001',total:6299,email:'t…@example.invalid'};
test('review is held, never promised paid, mailed or shipped',()=>{
  const p=page('dziekujemy.html');p.run('thanks.js');p.context.show('review',order);
  assert.match(p.element('text').textContent,/sprawdzenia/i);
  assert.doesNotMatch(p.element('text').textContent,/jest opłacone|wysłaliśmy|Paczkę nadamy/);
  assert.match(p.element('text').textContent,/Nie płać ponownie/);
});
test('paid does not claim email delivery or a hard-coded shipping deadline',()=>{
  const p=page('dziekujemy.html');p.run('thanks.js');p.context.show('paid',order);
  assert.match(p.element('text').textContent,/jest opłacone/);
  assert.doesNotMatch(p.element('text').textContent,/wysłaliśmy|1–2/);
});
test('canceled is not a guarantee that no money was charged',()=>{
  const p=page('dziekujemy.html');p.run('thanks.js');p.context.show('canceled',order);
  assert.doesNotMatch(p.element('text').textContent,/Nic nie zostało pobrane/);
});
test('one attempt token survives retry and reload; changed data fails closed', async()=>{
  const p=page('zamowienie.html');p.run('attempt.js');
  const payload={qty:1,email:'test@example.invalid'};
  const first=await p.context.HeartshopAttempt.begin(payload);
  assert.match(first,/^[a-f0-9]{32}$/);
  assert.equal(await p.context.HeartshopAttempt.begin(payload),first);
  const reload=page('zamowienie.html',p.store);reload.run('attempt.js');
  assert.equal(await reload.context.HeartshopAttempt.begin(payload),first);
  await assert.rejects(()=>reload.context.HeartshopAttempt.begin({...payload,qty:2}),/poprzedni/i);
});
test('concurrent first submissions share one token without an await inside storage claim',async()=>{
  const p=page('zamowienie.html');p.run('attempt.js');
  const keys=await Promise.all(Array.from({length:30},()=>p.context.HeartshopAttempt.begin({qty:1})));
  assert.equal(new Set(keys).size,1);
});
test('attempt storage contains a digest, not another copy of contact data',async()=>{
  const p=page('zamowienie.html');p.run('attempt.js');
  await p.context.HeartshopAttempt.begin({email:'private@example.invalid'});
  assert.doesNotMatch(p.store.getItem('heartshop-attempt:/heartshop/'),/private@example.invalid/);
});
test('broken or unavailable attempt storage cannot silently create another payment',async()=>{
  const p=page('zamowienie.html');p.run('attempt.js');
  p.store.setItem('heartshop-attempt:/heartshop/','bad json');
  await assert.rejects(()=>p.context.HeartshopAttempt.begin({qty:1}));
  const broken=page('zamowienie.html',{getItem(){throw Error('denied');},setItem(){throw Error('denied');},removeItem(){}});
  broken.run('attempt.js');await assert.rejects(()=>broken.context.HeartshopAttempt.begin({qty:1}));
});
async function checkout(store, file='zamowienie.html', lang='pl', dataset={}) {
  const p=page(file,store,lang,dataset);p.run('attempt.js');p.run('checkout.js');
  vm.runInContext(`cfg={product:{price:4900,max_qty:10},delivery:{kurier:{price:1699}},freeShippingFrom:null,geowidgetToken:''}`,p.context);
  for (const [k,v] of Object.entries({email:'test@example.invalid',phone:'500600700',name:'TEST Person',street:'Test 1',postal:'00-001',city:'Test'})) p.element(k).value=v;
  p.element('terms').checked=true;
  return p;
}
async function closedModal(status,event='onCancel') {
  const p=await checkout();let calls=0;
  p.context.setTimeout=fn=>fn();
  p.context.fetch=async u=>{
    if(String(u).startsWith('api/status.php')){calls++;return {ok:true,json:async()=>({status})};}
    return {ok:true,status:200,json:async()=>({orderId:'hs_'+'a'.repeat(24),redirectUrl:'https://checkout.example.invalid/x'})};
  };
  let callbacks;
  vm.runInContext('sdk=null',p.context);
  p.context.Paymove={openCheckout:(u,c)=>{callbacks=c;}};
  vm.runInContext('sdk=Promise.resolve(Paymove)',p.context);
  await p.element('order').handlers.submit({preventDefault(){}});
  await callbacks[event]();
  return {p,calls};
}
test('both PAY pricing URL formats open compact Checkout with the same provider token and no forced method',async()=>{
  for (const suffix of ['/product/pricing-id','/product?externalId=pricing-id']) {
    const p=await checkout();
    let opened;
    p.context.Paymove={openCheckout:(url,options)=>{opened={url,method:options.triggerPayment};}};
    vm.runInContext('sdk=Promise.resolve(Paymove)',p.context);
    p.context.fetch=async()=>({ok:true,status:200,json:async()=>({orderId:'hs_'+'a'.repeat(24),redirectUrl:'https://pay.sandbox.paymove.io'+suffix})});
    await p.element('order').handlers.submit({preventDefault(){}});
    assert.deepEqual(opened,{url:'https://checkout.sandbox.paymove.io/product?externalId=pricing-id',method:undefined});
  }
});
test('production PAY pricing URL opens production compact Checkout',async()=>{
  for (const suffix of ['/product/pricing-id','/product?externalId=pricing-id']) {
    const p=await checkout();
    let opened;
    p.context.Paymove={openCheckout:(url)=>{opened=url;}};
    vm.runInContext('sdk=Promise.resolve(Paymove)',p.context);
    p.context.fetch=async()=>({ok:true,status:200,json:async()=>({orderId:'hs_'+'a'.repeat(24),redirectUrl:'https://pay.paymove.io'+suffix})});
    await p.element('order').handlers.submit({preventDefault(){}});
    assert.equal(opened,'https://checkout.paymove.io/product?externalId=pricing-id');
  }
});
test('production PAY retains the complete hosted URL for an unsupported link',async()=>{
  const p=await checkout();
  const redirectUrl='https://pay.paymove.io/product/price?extra=1';
  p.context.fetch=async()=>({ok:true,status:200,json:async()=>({orderId:'hs_'+'a'.repeat(24),redirectUrl})});
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.deepEqual(p.redirects,[redirectUrl]);
});
test('PAY retains the complete hosted URL for an unsupported link',async()=>{
  const p=await checkout();
  const redirectUrl='https://pay.sandbox.paymove.io/product/price?extra=1';
  p.context.fetch=async()=>({ok:true,status:200,json:async()=>({orderId:'hs_'+'a'.repeat(24),redirectUrl})});
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.deepEqual(p.redirects,[redirectUrl]);
});
test('changed voucher details offer the previous order status without creating another payment',async()=>{
  const p=await checkout();
  vm.runInContext("cfg.product.type='voucher'",p.context);
  p.element('recipient').value='Ani';
  vm.runInContext('sdk=Promise.reject(new Error());sdk.catch(()=>{})',p.context);
  const id='hs_'+'b'.repeat(24);
  let posts=0;
  p.context.fetch=async(u,options)=>{
    if(options.method==='POST'){posts++;return {ok:true,status:200,json:async()=>({orderId:id,redirectUrl:'https://pay.sandbox.paymove.io/product/price'})};}
    return {ok:true,json:async()=>({status:'pending'})};
  };
  const submit=()=>p.element('order').handlers.submit({preventDefault(){}});
  await submit();
  p.element('recipient').value='New recipient';
  await submit();
  assert.equal(posts,1);
  assert.equal(p.element('attempt-status').hidden,false);
  assert.equal(p.element('attempt-status').href,'dziekujemy.html?o='+id);
});
test('modal closed without a success signal still reaches thanks once the webhook paid',async()=>{
  for (const event of ['onCancel','onError']) {
    const {p,calls}=await closedModal('paid',event);
    assert.equal(calls,1);
    assert.match(p.redirects[0],/^dziekujemy\.html\?o=hs_a/);
  }
});
test('modal closed without payment keeps the buyer on the form after the bounded check',async()=>{
  const {p,calls}=await closedModal('pending');
  assert.equal(calls,4);
  assert.deepEqual(p.redirects,[]);
  assert.equal(p.element('pay').disabled,false);
});
test('closing PENDING Paymove and resubmitting preserves one order and one successful payment', {timeout:15000}, async t=>{
  const {execFileSync}=require('node:child_process');
  const privateDir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'heartshop-pending-regression-'));
  t.after(()=>fs.rmSync(privateDir,{recursive:true,force:true}));
  fs.chmodSync(privateDir,0o700);
  const envFile=path.join(privateDir,'.env');
  fs.writeFileSync(envFile,'PAYMOVE_API_KEY=synthetic-only\nPAYMOVE_PRODUCT_ID=fixture\nPAYMOVE_WEBHOOK_SECRET=synthetic-signing-only\nMAIL_FROM=shop@example.invalid\nMERCHANT_EMAIL=merchant@example.invalid\nSHOP_ORIGIN=https://shop.example.com\n',{mode:0o600});
  // Only provider I/O is substituted. Browser scripts and PHP checkout/payment
  // functions run unchanged, sharing an isolated persistent SQLite database.
  const bridge=action=>JSON.parse(execFileSync('php',[
    '-d','disable_functions=curl_exec,mail',
    path.join(root,'tests/heartshop/fixtures/pending-checkout.php'),root,
  ],{input:JSON.stringify(action),encoding:'utf8',timeout:5000,
    env:{...process.env,HEARTSHOP_ENV_FILE:envFile}}));
  const p=await checkout(undefined,'zamowienie.html','pl',{offer:'magic-box'});
  p.context.setTimeout=fn=>fn(); // Exercise the bounded check without wall-clock sleeps.
  let callbacks,opens=0,statusReads=0;
  const requests=[],responses=[];
  p.context.Paymove={openCheckout:(url,options)=>{opens++;callbacks=options;}};
  vm.runInContext('sdk=Promise.resolve(Paymove)',p.context);
  p.context.fetch=async(url,options)=>{
    let result;
    if(String(url).startsWith('api/status.php')) {
      statusReads++;
      result=bridge({action:'status',id:new URL(url,'https://synthetic.invalid/').searchParams.get('o')});
    } else {
      assert.equal(url,'api/order.php');assert.equal(options.method,'POST');
      requests.push({key:options.headers['Idempotency-Key'],input:JSON.parse(options.body)});
      result=bridge({action:'checkout',...requests.at(-1)});
      responses.push(result.body);
    }
    assert.equal(result.http,200);
    return {ok:true,status:result.http,json:async()=>result.body};
  };
  const submit=()=>p.element('order').handlers.submit({preventDefault(){}});
  await submit();
  const id=responses[0].orderId,first=bridge({action:'stats',id}).body;
  assert.equal(requests[0].input.offer,'magic-box');
  assert.equal(opens,1);assert.equal(first.orders,1);assert.equal(first.provider_creates,1);
  assert.equal(first.total,6599);assert.equal(first.paid,0);
  assert.equal(first.payment_url,responses[0].redirectUrl);

  // The fixture holds the provider at PENDING until the explicit signed completion.
  await callbacks.onCancel();
  assert.equal(statusReads,4);assert.equal(p.element('pay').disabled,false);
  assert.deepEqual(p.redirects,[]);
  await submit();
  const pending=bridge({action:'stats',id}).body;
  assert.deepEqual(requests[1],requests[0],'retry preserves the key and complete payload');
  assert.deepEqual(responses[1],{orderId:id,status:'processing'});
  assert.equal(attemptOf(p).orderId,id);assert.equal(opens,1,'no second payable modal');
  assert.deepEqual(p.redirects,['dziekujemy.html?o='+id]);
  assert.equal(pending.orders,1);assert.equal(pending.provider_creates,1);
  assert.equal(pending.status_probes,1);assert.equal(pending.observation,'PENDING');
  assert.equal(pending.payment_url,first.payment_url);assert.equal(pending.paid,0);
  assert.equal(pending.successful_transactions,0);assert.equal(pending.outbox,0);

  const completed=bridge({action:'complete',id}).body;
  assert.deepEqual(completed.first,{status:'paid',changed:true});
  assert.deepEqual(completed.duplicate,{status:'paid',changed:false});
  const paidRetry=bridge({action:'checkout',...requests[0]}).body;
  assert.deepEqual(paidRetry,{orderId:id,status:'paid'});
  const final=bridge({action:'stats',id}).body;
  assert.equal(final.orders,1);assert.equal(final.paid,1);
  assert.equal(final.successful_transactions,1);assert.equal(final.provider_creates,1);
  assert.equal(final.status_probes,1,'paid retry never contacts the provider');
  assert.equal(final.payment_url,first.payment_url);assert.equal(final.outbox,2);
});
test('actual submit retries a network failure with the identical header and payload',async()=>{
  const p=await checkout(), requests=[];
  p.context.fetch=async(u,options)=>{requests.push(options);throw Error('network');};
  const submit=()=>p.element('order').handlers.submit({preventDefault(){}});
  await submit();await submit();
  assert.equal(requests.length,2);
  assert.match(requests[0].headers['Idempotency-Key'],/^[a-f0-9]{32}$/);
  assert.equal(requests[0].headers['Idempotency-Key'],requests[1].headers['Idempotency-Key']);
  assert.equal(requests[0].body,requests[1].body);
  p.element('email').value='changed@example.invalid';await submit();
  assert.equal(requests.length,2);
});
test('actual submit navigates a terminal retry to status, not another payment',async()=>{
  const p=await checkout();
  p.context.fetch=async()=>({ok:true,status:200,json:async()=>({orderId:'hs_'+'a'.repeat(24),status:'review'})});
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.deepEqual(p.redirects,['dziekujemy.html?o=hs_'+'a'.repeat(24)]);
});
test('validation failure permits correction; unknown failure retains attempt',async()=>{
  const p=await checkout(),requests=[];
  p.context.fetch=async(u,options)=>{requests.push(options);return {ok:false,status:422,json:async()=>({errors:{email:'invalid'}})};};
  const submit=()=>p.element('order').handlers.submit({preventDefault(){}});
  await submit();p.element('email').value='corrected@example.invalid';await submit();
  assert.equal(requests.length,2);assert.notEqual(requests[0].headers['Idempotency-Key'],requests[1].headers['Idempotency-Key']);
});
const orderA='hs_'+'a'.repeat(24), orderB='hs_'+'b'.repeat(24);
const attemptOf=p=>JSON.parse(p.store.getItem('heartshop-attempt:/heartshop/'));
async function bound(store,orderId) {
  const p=page('zamowienie.html',store);p.run('attempt.js');
  const key=await p.context.HeartshopAttempt.begin({qty:1});
  p.context.HeartshopAttempt.remember(key,orderId);
  return p;
}
test('confirmed payment ends only that order\'s own attempt',async()=>{
  for (const state of ['paid']) {
    const p=await bound(storage(),orderA);
    const own=page('dziekujemy.html',p.store);own.context.location.search='?o='+orderB;
    own.run('attempt.js');own.run('thanks.js');own.context.show(state,order);
    assert.equal(attemptOf(p).orderId,orderA,'another order never clears the attempt');
    const thanks=page('dziekujemy.html',p.store);thanks.context.location.search='?o='+orderA;
    thanks.run('attempt.js');thanks.run('thanks.js');thanks.context.show(state,order);
    assert.equal(p.store.getItem('heartshop-attempt:/heartshop/'),null,state);
  }
});
test('cancellation and review keep the attempt bound',async()=>{
  for (const state of ['review','canceled']) {
  const p=await bound(storage(),orderA);
  const thanks=page('dziekujemy.html',p.store);thanks.context.location.search='?o='+orderA;
  thanks.run('attempt.js');thanks.run('thanks.js');thanks.context.show(state,order);
  assert.equal(attemptOf(p).orderId,orderA);
  }
});
test('a second purchase after a paid order is a new attempt, not the old order',async()=>{
  const keys=[];
  const fetch=async(u,o)=>{keys.push(o.headers['Idempotency-Key']);return {ok:true,status:200,json:async()=>({orderId:keys.length===1?orderA:orderB,status:'paid'})};};
  const first=await checkout();first.context.fetch=fetch;
  await first.element('order').handlers.submit({preventDefault(){}});
  assert.equal(attemptOf(first).orderId,orderA);
  const thanks=page('dziekujemy.html',first.store);thanks.context.location.search='?o='+orderA;
  thanks.run('attempt.js');thanks.run('thanks.js');thanks.context.show('paid',order);
  const again=await checkout(first.store);again.context.fetch=fetch; // a fresh page load, same tab
  await again.element('order').handlers.submit({preventDefault(){}});
  assert.equal(keys.length,2);assert.notEqual(keys[0],keys[1]);
  assert.deepEqual(again.redirects,['dziekujemy.html?o='+orderB]);
});
test('closing and resuming a canceled payment keeps the same attempt key',async()=>{
  const p=await checkout(),keys=[];
  p.context.fetch=async(u,o)=>{keys.push(o.headers['Idempotency-Key']);
    return {ok:true,status:200,json:async()=>({orderId:orderA,status:'processing'})};};
  await p.element('order').handlers.submit({preventDefault(){}});
  const thanks=page('dziekujemy.html',p.store);thanks.context.location.search='?o='+orderA;
  thanks.run('attempt.js');thanks.run('thanks.js');thanks.context.show('canceled',order);
  const again=await checkout(p.store);again.context.fetch=p.context.fetch;
  await again.element('order').handlers.submit({preventDefault(){}});
  assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);
  assert.deepEqual(again.redirects,['dziekujemy.html?o='+orderA]);
});
test('an older server payment_closed response never rotates the key',async()=>{
  const p=await checkout();let calls=0;
  p.context.fetch=async()=>{calls++;return {ok:false,status:409,json:async()=>({code:'payment_closed',orderId:orderA,error:'closed'})};};
  await p.element('order').handlers.submit({preventDefault(){}});
  const key=attemptOf(p).key;
  vm.runInContext('setBusy(false)',p.context);
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.equal(calls,2);assert.equal(attemptOf(p).key,key);assert.deepEqual(p.redirects,[]);
});
test('changed data never silently creates a new attempt, including after cancellation',async()=>{
  for (const status of ['canceled','pending','review']) {
    const p=await checkout(),orders=[],statusChecks=[];
    p.context.fetch=async(u,o)=>{
      if (u.startsWith('api/status.php')) { statusChecks.push(u);return {ok:true,json:async()=>({status})}; }
      orders.push(o.headers['Idempotency-Key']);
      return {ok:false,status:503,json:async()=>({orderId:orderA,error:'uncertain'})};
    };
    const submit=()=>p.element('order').handlers.submit({preventDefault(){}});
    await submit();
    p.element('email').value='changed@example.invalid';await submit();
    assert.deepEqual(statusChecks,[],status);
    assert.equal(orders.length,1,status);
    assert.equal(attemptOf(p).key,orders[0]);
    assert.equal(p.element('attempt-status').hidden,false);
  }
});
test('an uncertain attempt is retried with its same key and order and reaches the payment',async()=>{
  const p=await checkout(),keys=[];let opened;
  p.context.Paymove={openCheckout:(url)=>{opened=url;}};
  vm.runInContext('sdk=Promise.resolve(Paymove)',p.context);
  p.context.fetch=async(u,o)=>{keys.push(o.headers['Idempotency-Key']);
    return keys.length===1
      ? {ok:false,status:409,json:async()=>({code:'payment_wait',orderId:orderA,error:'Odczekaj chwilę'})}
      : {ok:true,status:200,json:async()=>({orderId:orderA,redirectUrl:'https://checkout.sandbox.paymove.io/fixture?externalId=Ab12345678'})};};
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.equal(p.element('pay').disabled,false);assert.equal(attemptOf(p).orderId,orderA);
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.equal(keys[0],keys[1]);assert.match(opened,/Ab12345678$/);
});
test('a resumed canceled order keeps polling until the late paid webhook arrives',async()=>{
  const p=await bound(storage(),orderA),scheduled=[];
  const thanks=page('dziekujemy.html',p.store);thanks.context.location.search='?o='+orderA;
  thanks.context.setTimeout=(callback,delay)=>scheduled.push([callback,delay]);
  thanks.context.fetch=async()=>({ok:true,json:async()=>({...order,status:'canceled',resumeAvailable:true})});
  thanks.run('attempt.js');thanks.run('thanks.js');
  await new Promise(setImmediate);
  assert.equal(scheduled.length,1);assert.equal(scheduled[0][1],2000);
  assert.equal(attemptOf(p).orderId,orderA);
  thanks.context.fetch=async()=>({ok:true,json:async()=>({...order,status:'paid'})});
  await scheduled[0][0]();
  assert.match(thanks.element('text').textContent,/jest opłacone/);
  assert.equal(p.store.getItem('heartshop-attempt:/heartshop/'),null);
});
test('canceled polling uses the same backoff after 45 seconds',async()=>{
  const p=page('dziekujemy.html'),scheduled=[];let clock=0;
  p.context.Date=class extends Date {static now(){return clock;}};
  p.context.setTimeout=(fn,delay)=>scheduled.push([fn,delay]);
  p.context.fetch=async()=>({ok:true,json:async()=>({...order,status:'canceled',resumeAvailable:true})});
  p.run('attempt.js');p.run('thanks.js');await new Promise(setImmediate);
  assert.equal(scheduled[0][1],2000);
  clock=46000;await scheduled[0][0]();
  assert.equal(scheduled[1][1],10000);
  assert.match(p.element('text').textContent,/Nie rozpoczynaj nowej płatności/);
});
test('missing failure webhook offers a same-attempt status recheck without claiming cancellation',async()=>{
  const boundPage=await bound(storage(),orderA),p=page('dziekujemy.html',boundPage.store),scheduled=[];
  p.context.location.search='?o='+orderA;
  p.context.setTimeout=(fn,delay)=>scheduled.push([fn,delay]);
  p.context.fetch=async()=>({ok:true,json:async()=>({...order,status:'pending',resumeAvailable:true})});
  p.run('attempt.js');p.run('thanks.js');await new Promise(setImmediate);
  assert.match(p.element('text').textContent,/wznowić tę samą płatność/);
  assert.doesNotMatch(p.element('text').textContent,/anulowanie/);
  assert.equal(p.element('action').href,'zamowienie.html');
  assert.equal(attemptOf(boundPage).orderId,orderA);
  assert.equal(scheduled[0][1],10000);
});
test('confirming hides a previously visible resume action and polls until vouchers are ready',async()=>{
  for (const lang of ['pl','en']) {
    const owner=await bound(storage(),orderA), p=page('dziekujemy.html',owner.store,lang);
    p.context.location.search='?o='+orderA;
    const states=['pending','confirming','paid'], scheduled=[];
    p.context.setTimeout=fn=>scheduled.push(fn);
    p.context.fetch=async()=>({json:async()=>({...order,type:'voucher',status:states.shift(),resumeAvailable:true})});
    p.run('attempt.js');p.run('thanks.js');await new Promise(setImmediate);
    assert.equal(p.element('action').hidden,false);
    await scheduled.shift()();
    assert.equal(p.element('action').hidden,true);
    assert.equal(p.element('title').textContent,lang==='pl'?'Płatność przyjęta':'Payment received');
    assert.match(p.element('text').textContent,lang==='pl'?/voucher.*mailem/:/voucher.*email/);
    assert.equal(attemptOf(owner).orderId,orderA);
    await scheduled.shift()();
    assert.equal(p.element('action').hidden,false);
    assert.match(p.element('action').href,/twoj-voucher/);
    assert.equal(scheduled.length,0);
  }
});
test('detached status pages never offer a new checkout as resuming an existing purchase',async()=>{
  for (const state of ['resume','canceled']) {
    for (const other of [false,true]) {
      const store=storage();if(other) await bound(store,orderB);
      const p=page('dziekujemy.html',store);p.context.location.search='?o='+orderA;
      p.run('attempt.js');p.run('thanks.js');p.context.show(state,order);
      assert.equal(p.element('action').hidden,true);
      assert.match(p.element('text').textContent,/karty, w której rozpoczęto zakup/);
      assert.match(p.element('text').textContent,/Nie rozpoczynaj nowej płatności/);
    }
  }
});
test('English checkout uses the shared API, English pages and the shared attempt',async()=>{
  const store=storage(), p=await checkout(store,'en/order.html','en'), urls=[];
  p.context.fetch=async(u,options)=>{urls.push(u);return {ok:true,status:200,json:async()=>({orderId:'hs_'+'a'.repeat(24),status:'paid'})};};
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.deepEqual(urls,['../api/order.php']);
  assert.deepEqual(p.redirects,['thank-you.html?o=hs_'+'a'.repeat(24)]);
  assert.deepEqual([...store.data.keys()].filter(k=>k.startsWith('heartshop-attempt:')),['heartshop-attempt:/heartshop/']);
});
test('English checkout translates server errors and field errors',async()=>{
  const p=await checkout(undefined,'en/order.html','en');
  p.context.fetch=async()=>({ok:false,status:429,json:async()=>({error:'Zbyt wiele prób. Odczekaj kilka minut.',code:'rate_limited'})});
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.equal(p.element('form-alert').textContent,'Too many attempts. Please wait a few minutes.');
  const I=p.context.HeartshopI18n;
  assert.deepEqual({...I.fieldErrors({point:'Nie ma Paczkomatu o tym kodzie.',qty:'x'})},{point:'Choose a Paczkomat.',qty:'Choose a quantity within the limit.'});
  assert.equal(I.local('delivery.kurier','Kurier InPost'),'InPost courier');
});
test('English thanks page keeps the order id on the language switch',()=>{
  const p=page('en/thank-you.html',storage(),'en');p.context.location.search='?o=hs_'+'b'.repeat(24);
  p.run('attempt.js');p.run('thanks.js');p.context.show('review',order);
  assert.equal(p.element('title').textContent,'The payment needs checking');
  assert.equal(p.element('lang-alt').search,'?o=hs_'+'b'.repeat(24));
});
test('landing sandbox notice follows server configuration',async()=>{
  const p=page('index.html');
  p.context.addEventListener=()=>{};
  p.context.document.querySelector=()=>p.element('header');
  p.context.fetch=async()=>({ok:true,json:async()=>({sandbox:false,product:{price:4900},delivery:{},freeShippingFrom:null})});
  p.run('landing.js');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(p.element('demo-banner').hidden,true);
});

test('HTTPS rules redirect only to listed hosts and do not trust client forwarding headers',()=>{
  const rules=fs.readFileSync(path.join(root,'public/heartshop/.htaccess'),'utf8');
  assert.match(rules,/RewriteCond %\{HTTPS\} !=on/);
  assert.match(rules,/\^\(shop\\\.example\\\.com\|staging\\\.shop\\\.example\\\.com\)\$/);
  assert.doesNotMatch(rules,/https:\/\/%\{HTTP_HOST\}|X-Forwarded-Proto/);
  assert.match(rules,/Referrer-Policy "no-referrer"/);
});

test('shipped-product checkout sends exactly the pre-voucher payload, key order included',async()=>{
  const p=await checkout(),bodies=[];
  p.context.fetch=async(u,o)=>{bodies.push(JSON.parse(o.body));return {ok:true,status:200,json:async()=>({orderId:orderA,status:'paid'})};};
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.deepEqual(Object.keys(bodies[0]),['qty','email','phone','name','delivery','invoice','terms','street','postcode','city']);
});
async function voucherCheckout(store=storage()) {
  const p=page('voucher/zamowienie.html',store,'pl',{root:'../',offer:'masaz-60'});
  const removed=new Set(['invoice','invoice-toggle','reveal-invoice','company','nip','company_address']);
  p.context.document.getElementById=id=>removed.has(id)?null:p.element(id);
  p.run('attempt.js');p.run('checkout.js');
  vm.runInContext(`cfg={product:{id:'masaz-60',type:'voucher',price:25000,max_qty:5},delivery:{kurier:{price:1699}},freeShippingFrom:15000,geowidgetToken:''}`,p.context);
  for (const [k,v] of Object.entries({email:'gift@example.invalid',name:'TEST Giver',recipient:'Ania',dedication:'Na spokój'})) p.element(k).value=v;
  p.element('terms').checked=true;
  return p;
}
test('pricing links can change a bound voucher and an unchanged selection keeps its payment key',async()=>{
  const p=await voucherCheckout();
  const products={
    'masaz-60':{id:'masaz-60',price:25000},
    'masaz-120':{id:'masaz-120',price:40000},
    'other':{id:'other',price:50000,path:'another-store/'},
  };
  for(const [id,o] of Object.entries(products)) products[id]={type:'voucher',path:'voucher/',max_qty:5,name:id,demo:false,...o};
  p.context.fetch=async()=>({ok:true,json:async()=>({offers:products})});
  p.context.Option=class {};
  p.element('voucher-offer').add=()=>{};
  p.context.history={replaceState(_state,_title,url){p.context.location.href=url.href;}};
  const open=async id=>{
    p.context.location.href='https://example.invalid/heartshop/voucher/zamowienie.html?offer='+id;
    await p.context.init();
    return p.element('voucher-offer').value;
  };
  assert.equal(await open('other'),'masaz-60');
  assert.equal(await open('masaz-120'),'masaz-120');
  assert.equal(new URL(p.context.location.href).searchParams.has('offer'),false);
  const key=await p.context.HeartshopAttempt.begin(p.context.collect());
  p.context.HeartshopAttempt.remember(key,orderA);
  p.context.setBusy(false);
  assert.equal(p.element('voucher-offer').disabled,false);
  assert.equal(p.element('voucher-lock-note').hidden,true);
  assert.equal(await open('masaz-60'),'masaz-60');
  assert.equal(await open('masaz-120'),'masaz-120');
  assert.equal(await p.context.HeartshopAttempt.begin(p.context.collect()),key);
});

async function openVoucherCheckout(offers,search='',store=storage()) {
  const p=await voucherCheckout(store);
  for(const [id,o] of Object.entries(offers)) offers[id]={id,type:'voucher',path:'voucher/',max_qty:5,name:id,...o};
  const posts=[];
  p.context.fetch=async(url,o)=>{if(o?.method==='POST')posts.push(url);return {ok:true,json:async()=>({offers})};};
  p.context.Option=class {};
  p.element('voucher-offer').add=()=>{};
  p.context.history={replaceState(_state,_title,url){p.context.location.href=url.href;}};
  p.context.location.href='https://example.invalid/heartshop/voucher/zamowienie.html'+search;
  await p.context.init();
  return {p,posts};
}
test('closing the voucher modal allows edits; a changed cart checks the first payment before starting another',async()=>{
  for (const status of ['editable','processing','paid','review','unknown']) {
    const {p}=await openVoucherCheckout({'masaz-60':{price:25000},'masaz-120':{price:40000}});
    const requests=[];
    let callbacks;
    p.context.setTimeout=fn=>fn();
    p.context.Paymove={openCheckout:(_url,c)=>{callbacks=c;}};
    vm.runInContext('sdk=Promise.resolve(Paymove)',p.context);
    p.context.fetch=async(url,options)=>{
      if (url.includes('status.php')) return {ok:true,json:async()=>({status:'pending'})};
      const body=JSON.parse(options.body);
      const key=options.headers['Idempotency-Key'];
      requests.push({key,body});
      const result=body.checkVoucherOrder ? {orderId:orderA,status}
        : {orderId:requests.length===1?orderA:orderB,redirectUrl:'https://checkout.example.invalid/test'};
      return {ok:true,status:200,json:async()=>result};
    };
    const submit=()=>p.element('order').handlers.submit({preventDefault(){}});
    await submit();
    const checking=callbacks.onCancel();
    assert.equal(p.element('voucher-offer').disabled,false);
    assert.equal(p.element('qty-plus').disabled,false);
    p.element('voucher-offer').value='masaz-120';
    p.element('voucher-offer').handlers.change();
    p.element('qty-plus').handlers.click();
    assert.equal(p.element('t-total').textContent,p.context.HeartshopI18n.money(80000));
    await checking;
    await submit();
    assert.deepEqual(requests[1],{key:requests[0].key,body:{checkVoucherOrder:orderA}});
    if (status==='editable') {
      assert.equal(requests.length,3);
      assert.notEqual(requests[2].key,requests[0].key);
      assert.equal(requests[2].body.offer,'masaz-120');
      assert.equal(requests[2].body.qty,2);
      assert.equal(requests[2].body.recipient,'Ania');
    } else {
      assert.equal(requests.length,2);
      assert.equal(p.context.HeartshopAttempt.orderId(),orderA);
      assert.deepEqual(p.redirects,status==='unknown'?[]:['dziekujemy.html?o='+orderA]);
    }
  }
});
test('a generic "buy" link opens on the first voucher on sale when the page voucher is not',async()=>{
  const {p}=await openVoucherCheckout({'masaz-60':{price:25000,sellable:false},'masaz-120':{price:40000,sellable:true}});
  assert.equal(p.element('voucher-offer').value,'masaz-120');
  assert.equal(vm.runInContext('cfg.product.id',p.context),'masaz-120');
  assert.equal(p.element('pay').disabled,false);
  assert.equal(p.element('form-alert').textContent,'');
});
test('a started payment keeps its withdrawn voucher and resumes with the same key',async()=>{
  const store=storage();
  const first=await openVoucherCheckout({'masaz-60':{price:25000,sellable:true},'masaz-120':{price:40000,sellable:true}},'?offer=masaz-120',store);
  assert.equal(first.p.element('voucher-offer').value,'masaz-120');
  const key=await first.p.context.HeartshopAttempt.begin(first.p.context.collect());
  first.p.context.HeartshopAttempt.remember(key,orderA);
  // The shop withdraws the 400 zł voucher, then the buyer reopens checkout.
  const {p}=await openVoucherCheckout({'masaz-60':{price:25000,sellable:true},'masaz-120':{price:40000,sellable:false}},'',store);
  assert.equal(p.element('voucher-offer').value,'masaz-120');
  assert.equal(p.element('voucher-offer').disabled,false);
  assert.equal(p.element('pay').disabled,false);
  assert.equal(JSON.parse(store.getItem('heartshop-draft:/heartshop/voucher/')).offer,'masaz-120');
  assert.equal(await p.context.HeartshopAttempt.begin(p.context.collect()),key);
});
test('a started payment can be resumed even when nothing else is on sale',async()=>{
  const store=storage();
  const first=await openVoucherCheckout({'masaz-60':{price:25000,sellable:true}},'',store);
  const key=await first.p.context.HeartshopAttempt.begin(first.p.context.collect());
  first.p.context.HeartshopAttempt.remember(key,orderA);
  const {p}=await openVoucherCheckout({'masaz-60':{price:25000,sellable:false}},'',store);
  assert.equal(p.element('pay').disabled,false);
  assert.equal(p.element('form-alert').textContent,'');
  assert.equal(await p.context.HeartshopAttempt.begin(p.context.collect()),key);
});
test('checkout says sales are closed before the form is filled and never submits',async()=>{
  const {p,posts}=await openVoucherCheckout({'masaz-60':{price:25000,sellable:false},'masaz-120':{price:40000,sellable:false}});
  assert.equal(p.element('voucher-offer').value,'masaz-60');
  assert.equal(p.element('voucher-offer').disabled,true);
  assert.equal(p.element('pay').disabled,true);
  assert.match(p.element('form-alert').textContent,/nie są teraz w sprzedaży/);
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.equal(posts.length,0);
});
async function landingList(sellable) {
  const p=page('index.html',storage(),'pl',{offer:'masaz-60'});
  p.context.addEventListener=()=>{};
  const make=()=>({children:[],dataset:{},append(...c){this.children.push(...c);}});
  const body={rows:null,replaceChildren(...rows){this.rows=rows;}};
  const list={hidden:false,querySelector:()=>body};
  p.context.document.querySelector=sel=>sel==='.voucher-pricing'?list:p.element('header');
  p.context.document.createElement=make;
  const buys=['A','DIV','A'].map(tagName=>({tagName,replaceWith(n){this.replacedBy=n;},replaceChildren(...c){this.children=c;}}));
  p.context.document.querySelectorAll=sel=>sel==='[data-buy]'?buys:[];
  const offers={};
  for(const [i,[id,price]] of [['masaz-60',25000],['masaz-120',40000],['masaz-czekolada',60000]].entries())
    offers[id]={id,price,sellable:sellable[i],type:'voucher',path:'',name:id};
  p.context.fetch=async()=>({ok:true,json:async()=>({sandbox:false,offers,product:offers['masaz-60'],delivery:{},freeShippingFrom:null})});
  p.run('landing.js');
  await new Promise(resolve=>setImmediate(resolve));
  return {list,rows:body.rows,buys};
}
test('landing price list shows exactly the vouchers on sale, adding ones the build left out',async()=>{
  const {list,rows}=await landingList([true,true,false]);
  assert.equal(list.hidden,false);
  assert.deepEqual(rows.map(r=>r.children[0].children[0].href),['zamowienie.html?offer=masaz-60','zamowienie.html?offer=masaz-120']);
  assert.deepEqual(rows.map(r=>r.children[1].dataset.offerPrice),['masaz-60','masaz-120']);
});
test('landing hides the price list when nothing is on sale',async()=>{
  const {list,buys}=await landingList([false,false,false]);
  assert.equal(list.hidden,true);
  // Every buy link and "from" price becomes a notice; the hero container keeps its layout.
  assert.deepEqual(buys.map(b=>b.replacedBy?.textContent),['Sprzedaż voucherów jest chwilowo wstrzymana',undefined,'Sprzedaż voucherów jest chwilowo wstrzymana']);
  assert.equal(buys[1].children[0].textContent,'Sprzedaż voucherów jest chwilowo wstrzymana');
});
test('every order link on the real landing page is covered by the sales-closed notice',()=>{
  // The price list is hidden as a whole; the hero purchase block is replaced as a container.
  const html=fs.readFileSync(path.join(root,'public/heartshop/index.html'),'utf8')
    .replace(/<!-- BEGIN VOUCHER PRICES -->[\s\S]*?<!-- END VOUCHER PRICES -->/,'')
    .replace(/<div class="gift-purchase" data-buy>[\s\S]*?<\/div>/,'');
  const links=html.match(/<a\b[^>]*href="(?:zamowienie|order)\.html[^"]*"[^>]*>/g)||[];
  assert.ok(links.length>0);
  assert.deepEqual(links.filter(a=>!/\sdata-buy[\s>]/.test(a)),[]);
});
test('landing keeps buy links while a voucher is on sale',async()=>{
  const {buys}=await landingList([false,true,false]);
  assert.ok(buys.every(b=>!b.replacedBy && !b.children));
});

test('vouchers follow the server sellable flag, including the page voucher',()=>{
  const p=page('zamowienie.html');
  const offers={
    'masaz-60':{id:'masaz-60',type:'voucher',path:'',sellable:false},
    'masaz-120':{id:'masaz-120',type:'voucher',path:'',sellable:true},
    'legacy':{id:'legacy',type:'voucher',path:''},
    'elsewhere':{id:'elsewhere',type:'voucher',path:'x/',sellable:true},
  };
  assert.equal(p.context.HeartshopI18n.voucherChoices(offers,offers['masaz-60']).map(o=>o.id).join(),'masaz-120,legacy');
});

test('voucher checkout ignores invoice data in an older draft without invoice controls',async()=>{
  const store=storage();
  store.setItem('heartshop-draft:/heartshop/voucher/',JSON.stringify({invoice:true,company:'Old company',nip:'1234567890'}));
  const p=await voucherCheckout(store);
  vm.runInContext('loadDraft();updateReveals();saveDraft()',p.context);
  assert.equal(p.context.collect().invoice,false);
  assert.equal(JSON.parse(store.getItem('heartshop-draft:/heartshop/voucher/')).invoice,false);
  assert.equal(p.context.collect().company,undefined);
});
test('voucher requires a recipient and previews the printed wording while typing',async()=>{
  const p=await voucherCheckout();
  const recipient=p.element('recipient'), dedication=p.element('dedication');
  recipient.value='   ';
  recipient.handlers.input();
  assert.ok(p.context.check(p.context.collect()).recipient);
  assert.equal(p.element('preview-for').textContent,'…');
  for (const wording of ['Ola', 'Dla Oli', 'Dla Was obojga w dniu rocznicy']) {
    recipient.value=wording;
    recipient.handlers.input();
    assert.equal(p.context.check(p.context.collect()).recipient,undefined);
    assert.equal(p.element('preview-for').textContent,wording);
    assert.equal(voucherCard({recipient:wording,recipientVerbatim:true})('.gift-for').textContent,wording);
  }
  dedication.value='Dla ukochanej\nOlgi';
  dedication.handlers.input();
  assert.equal(p.element('preview-message').textContent,'Dla ukochanej Olgi');
  dedication.value='';
  dedication.handlers.input();
  assert.equal(p.element('preview-message').textContent,'');
});

test('voucher checkout needs no phone or address and names its offer',async()=>{
  const store=storage(),p=await voucherCheckout(store),calls=[];
  p.context.fetch=async(u,o)=>{calls.push([u,JSON.parse(o.body)]);return {ok:true,status:200,json:async()=>({orderId:orderA,status:'paid'})};};
  await p.element('order').handlers.submit({preventDefault(){}});
  assert.equal(calls.length,1,'no phone, delivery or address blocks the voucher');
  const [url,body]=calls[0];
  assert.equal(url,'../api/order.php');
  assert.deepEqual({...body},{offer:'masaz-60',qty:1,email:'gift@example.invalid',name:'TEST Giver',recipient:'Ania',dedication:'Na spokój',invoice:false,terms:true});
  assert.deepEqual(p.redirects,['dziekujemy.html?o='+orderA]);
  assert.ok([...store.data.keys()].includes('heartshop-attempt:/heartshop/voucher/'),'voucher attempts never collide with the candle\'s');
});
test('voucher total has no delivery line and no free-shipping nudge',async()=>{
  const p=await voucherCheckout();
  vm.runInContext('qty=2;render()',p.context);
  assert.equal(p.element('t-total').textContent,p.context.HeartshopI18n.money(50000));
  assert.equal(p.element('nudge').textContent,'','free-shipping nudge never written');
  assert.equal(p.element('t-ship').textContent,'','delivery line never written');
});
test('paid voucher thanks page leads to the printable voucher',()=>{
  const p=page('voucher/dziekujemy.html',storage(),'pl',{root:'../'});p.context.location.search='?o='+orderA;
  p.run('attempt.js');p.run('thanks.js');p.context.show('paid',{...order,type:'voucher'});
  assert.equal(p.element('action').href,'twoj-voucher.html?o='+orderA);
  assert.match(p.element('text').textContent,/wydrukować/);
  assert.doesNotMatch(p.element('text').textContent,/wysył|paczk/i);
});
test('pages in an offer folder reach the shared API',()=>{
  const p=page('voucher/index.html',storage(),'pl',{root:'../',offer:'masaz-60'});
  assert.equal(p.context.HeartshopI18n.api,'../api/');
  assert.equal(p.context.HeartshopI18n.offer,'masaz-60');
  const candle=page('index.html');
  assert.equal(candle.context.HeartshopI18n.api,'api/');
  assert.equal(candle.context.HeartshopI18n.offer,null);
});

test('new box and old order share attempt storage so an unresolved old payment cannot be bypassed', async()=>{
  const store=storage(), old=page('zamowienie.html',store);old.run('attempt.js');
  await old.context.HeartshopAttempt.begin({qty:1});
  const box=page('zamowienie.html',store,'pl',{offer:'magic-box'});box.run('attempt.js');
  await assert.rejects(()=>box.context.HeartshopAttempt.begin({offer:'magic-box',qty:1}),/poprzedni/i);
});

test('pending historical candle stays identified after a slow response',()=>{
  const p=page('dziekujemy.html'); const nodes={'.brand':{},'.thanks-photo':{},'.demo-context':{}};
  p.context.document.querySelector=sel=>nodes[sel]||null;
  p.context.document.title='Order'; p.run('thanks.js');
  p.context.identify({type:'shipping',offer:'1',demo:false}); p.context.show('slow');
  assert.equal(nodes['.brand'].textContent,'Magiczna świeca');
  assert.equal(nodes['.thanks-photo'].src,'assets/magic-box.webp');
  assert.equal(nodes['.demo-context'].hidden,true);
});

function voucherCard(o, v = {code:'K7PM-4QXT', status:'active', expires:'31.12.2027'}) {
  const p = page('twoj-voucher.html');
  const parts = new Map();
  const face = {cloneNode:() => face, querySelector:sel => {
    if (!parts.has(sel)) parts.set(sel, {textContent:sel === '.voucher-demo' ? 'Płatność testowa — voucher nie uprawnia do usługi' : '', hidden:false});
    return parts.get(sel);
  }};
  p.element('voucher-template').content = {firstElementChild:face};
  p.run('voucher.js');
  p.context.card(o, v);
  return sel => parts.get(sel);
}
test('printed voucher books by buyer email and shows its own number',()=>{
  const part=voucherCard({product:'Masaż',recipient:'Ani',dedication:'',demo:false,buyerEmail:'giver@example.invalid'});
  assert.equal(part('.booking-email').textContent,'giver@example.invalid');
  assert.equal(part('.booking-code').textContent,'K7PM-4QXT');
  assert.equal(part('.gift-for').textContent,'Dla Ani');
  assert.equal(part('.gift-message').textContent,'');
  assert.equal(part('.gift-message').hidden,true);
});
test('demo voucher prints no demo label (owner decision)',()=>{
  assert.equal(voucherCard({product:'Masaż',recipient:'Ani',demo:true,testPayment:true})('.voucher-demo').hidden,true);
  assert.equal(voucherCard({product:'Masaż',recipient:'Ani',demo:false})('.voucher-demo').hidden,true);
});
test('older voucher without a recipient prints no invented name',()=>{
  const forLine=voucherCard({product:'Masaż',recipient:'',demo:false})('.gift-for');
  assert.equal(forLine.textContent,'');
  assert.equal(forLine.hidden,true);
});
test('real offer paid in the sandbox is labelled as a test payment on the printed face',()=>{
  const label=voucherCard({product:'Masaż',recipient:'Ani',demo:false,testPayment:true})('.voucher-demo');
  assert.equal(label.hidden,false);
  assert.match(label.textContent,/Płatność testowa/);
  assert.equal(voucherCard({product:'Masaż',recipient:'Ani',demo:false,testPayment:false})('.voucher-demo').hidden,true);
});
