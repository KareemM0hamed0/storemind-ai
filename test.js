process.env.STOREMIND_DATA='/tmp/storemind-test-'+Date.now()+'.json';
const assert=require('assert');const app=require('./api/app');const T=app._test;let n=0;const ok=(c,m)=>{assert(c,m);n++;console.log('✓',m)};
// Hand-computed fixture: Ultra 1199x(1+2+3)=7194, Eagle 899x(1+2+1)=3596, Pro 1150x2=2300
// revenue=13090, orders=8, units=12, AOV=1636.25, Nov=1199+899+2398+1150+1798=7444, Dec=3597+1150+899=5646
const store={id:'s1',currency:'SAR',lowStockThreshold:5};
const products=[{id:'p1',storeId:'s1',name:'Dash Cam Ultra',price:1199,stock:14,threshold:null},
 {id:'p2',storeId:'s1',name:'Birdie Eagle',price:899,stock:4,threshold:null},
 {id:'p3',storeId:'s1',name:'Dash Cam Pro',price:1150,stock:9,threshold:null}];
const csv=['date,product,quantity,price','2026-11-03,Dash Cam Ultra,1,1199','2026-11-05,Birdie Eagle,1,899',
 '2026-11-09,Dash Cam Ultra,2,1199','2026-11-14,Dash Cam Pro,1,1150','2026-11-20,Birdie Eagle,2,899',
 '2026-12-02,Dash Cam Ultra,3,1199','2026-12-06,Dash Cam Pro,1,1150','2026-12-10,Birdie Eagle,1,899',
 '2026-12-11,,1,100'].join('\n');
const imp=T.ordersFromCSV(csv,'s1',products);
ok(imp.orders.length===8&&imp.skipped===1,'CSV import 8 orders, 1 invalid skipped');
ok(imp.orders[0].productId==='p1'&&imp.orders[0].total===1199,'CSV links existing product, total=price*qty');
const a=T.analytics(imp.orders);
ok(a.revenue===13090&&a.ordersCount===8&&a.units===12,'analytics revenue 13090 / 8 orders / 12 units (hand totals)');
ok(a.aov===1636.25,'AOV 1636.25 (13090/8)');
ok(a.topProducts[0].name==='Dash Cam Ultra'&&a.topProducts[0].revenue===7194&&a.topProducts[0].qty===6,'top product Ultra 7194, 6 units');
ok(a.byMonth[0].month==='2026-11'&&a.byMonth[0].value===7444&&a.byMonth[1].value===5646,'by month Nov 7444 Dec 5646 (hand totals)');
ok(a.byDay.length===8,'by day 8 selling days');
const low=T.lowStock(store,products);
ok(low.length===1&&low[0].name==='Birdie Eagle'&&low[0].stock===4,'low-stock alert: Eagle 4 <= threshold 5 only');
const fc=T.forecast(imp.orders,products); // span 2026-11-03..2026-12-10 = 38 days; Ultra 6/38*7=1.1 -> 1
ok(fc.ok&&fc.estimate&&fc.spanDays===38,'forecast labelled estimate, span 38 days');
const fu=fc.products.find(p=>p.name==='Dash Cam Ultra');
ok(fu.forecast7d===1&&fu.forecast30d===5&&fu.daysOfStockLeft===88,'Ultra forecast 7d=1 30d=5, stock lasts 88d (hand math)');
ok(!T.forecast([],products).ok,'forecast with no orders refuses honestly');
const ins=T.insights(store,products,imp.orders);
ok(ins.some(i=>i.type==='top_share'&&/55%/.test(i.text)),'rule insight: Ultra = 55% of revenue');
ok(ins.some(i=>i.type==='restock_urgent'&&/Birdie Eagle/.test(i.text)),'rule insight: top-seller + low stock = restock urgent');
let r=T.assistant(store,products,imp.orders,'ما أعلى منتج مبيعًا؟');
ok(r.ok&&r.value===7194&&/Dash Cam Ultra/.test(r.answer),'assistant top product from data');
r=T.assistant(store,products,imp.orders,'ما نسبة رضا العملاء؟');
ok(!r.ok&&/لا توجد بيانات/.test(r.answer),'assistant honest: no satisfaction data');
r=T.assistant(store,products,imp.orders,'كم الربح؟');
ok(!r.ok&&/التكلفة/.test(r.answer),'assistant honest: no profit/cost data');
r=T.assistant(store,products,[],'إجمالي المبيعات؟');
ok(!r.ok&&/لا توجد طلبات/.test(r.answer),'assistant honest: empty store, no invented figures');
ok(T.mask('sk_live_12345678')==='••••5678','connector key masked to last 4');
// HTTP: auth, isolation, CRUD, stock decrement, sample separation
async function call(method,path,body,token){let status,data;const req={method,url:path,headers:token?{authorization:'Bearer '+token}:{},async*[Symbol.asyncIterator](){if(body)yield Buffer.from(JSON.stringify(body))}};
 const res={writeHead(s){status=s},end(d){try{data=JSON.parse(d)}catch(e){data=d}}};await app(req,res);return{status,data}}
(async()=>{
 let u1=await call('POST','/api/register',{name:'Kareem',email:'k@test',password:'secret1',store:'Birdie'});
 ok(u1.data.user.role==='superadmin','first user Super Admin');
 let u2=await call('POST','/api/register',{name:'Other',email:'o@test',password:'secret1'});
 ok(u2.data.user.role==='user','second user normal');
 let bad=await call('POST','/api/login',{email:'k@test',password:'wrong'});ok(bad.status===401,'wrong password rejected');
 const st=u1.data.store.id;
 let pr=await call('POST','/api/products',{storeId:st,name:'Dash Cam Ultra',price:1199,stock:10},u1.data.token);
 ok(pr.status===200&&pr.data.product.stock===10,'product created with stock');
 let or=await call('POST','/api/orders',{storeId:st,productId:pr.data.product.id,qty:2,date:'2026-12-01'},u1.data.token);
 ok(or.data.order.total===2398&&or.data.product.stock===8,'manual order total 2398, stock decremented 10->8');
 let iso=await call('POST','/api/analytics',{storeId:st},u2.data.token);ok(iso.status===403,'tenant isolation: outsider denied analytics');
 let iso2=await call('POST','/api/products',{storeId:st,name:'Hack',price:1,stock:1},u2.data.token);ok(iso2.status===403,'tenant isolation: outsider cannot add product');
 let noauth=await call('GET','/api/bootstrap',null,null);ok(noauth.status===401,'unauthenticated denied');
 let ci=await call('POST','/api/orders/import',{storeId:st,text:csv},u1.data.token);
 ok(ci.data.imported===8,'HTTP CSV import 8 orders');
 let an=await call('POST','/api/analytics',{storeId:st},u1.data.token);
 ok(an.data.analytics.revenue===13090+2398&&an.data.analytics.ordersCount===9,'HTTP analytics = imported + manual (15488, 9 orders)');
 let cn=await call('POST','/api/connectors',{storeId:st,connector:'Salla',storeUrl:'https://example.test',apiKey:'sk_live_12345678'},u1.data.token);
 ok(cn.data.connectors.Salla.apiKeyMasked==='••••5678'&&/لا تتم أي مزامنة/.test(cn.data.note),'connector stored masked + no-sync note');
 ok(!JSON.stringify(T.getState()).includes('sk_live_12345678'),'raw API key never stored');
 let smp=await call('POST','/api/stores/sample',{},u1.data.token);
 ok(smp.status===200&&smp.data.store.sample&&/تجريبي/.test(smp.data.store.name),'labelled sample store, separate from real store');
 let boot=await call('GET','/api/bootstrap',null,u1.data.token);
 ok(boot.data.stores.length===2&&/تجريبي/.test(boot.data.paymentsNote),'bootstrap: 2 stores, payments test-mode note');
 let del=await call('POST','/api/stores/delete',{storeId:smp.data.store.id},u1.data.token);
 ok(del.status===200,'sample store deletable');
 console.log('LOGIC OK',n,'checks');
})().catch(e=>{console.error(e);process.exit(1)});
