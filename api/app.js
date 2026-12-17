// StoreMind AI — e-commerce intelligence from your own orders. Zero dependencies; local via server.js, Vercel serverless.
// State in-memory + data.json locally (cold start resets on Vercel). Connectors masked-only, no sync until real account.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const DATA_FILE=process.env.STOREMIND_DATA||path.join(__dirname,'..','data.json');
let S={users:[],stores:[],products:[],orders:[],sessions:{},seq:1};
try{if(fs.existsSync(DATA_FILE))S=Object.assign(S,JSON.parse(fs.readFileSync(DATA_FILE,'utf8')))}catch(e){}
const save=()=>{try{fs.writeFileSync(DATA_FILE,JSON.stringify(S))}catch(e){}};
const id=()=>'id'+(S.seq++);
const hash=p=>{const s=crypto.randomBytes(8).toString('hex');return s+':'+crypto.scryptSync(p,s,32).toString('hex')};
const verify=(p,h)=>{const[s,x]=h.split(':');return crypto.timingSafeEqual(Buffer.from(x,'hex'),crypto.scryptSync(p,s,32))};
const r2=n=>Math.round(n*100)/100;
const num=v=>{const n=Number(String(v??'').replace(/[,٬\s]/g,'').replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)));return isNaN(n)?0:n};

// ---------- CSV parsing (orders import) ----------
function parseCSV(text){
  text=String(text||'').replace(/^\uFEFF/,'');
  const first=text.split(/\r?\n/)[0]||'';
  const delim=first.includes('\t')?'\t':(first.split(';').length>first.split(',').length?';':',');
  const rows=[];let row=[],cell='',q=false;
  for(let i=0;i<text.length;i++){const c=text[i];
    if(q){if(c==='"'){if(text[i+1]==='"'){cell+='"';i++}else q=false}else cell+=c}
    else if(c==='"')q=true;
    else if(c===delim){row.push(cell);cell=''}
    else if(c==='\n'){row.push(cell);rows.push(row);row=[];cell=''}
    else if(c!=='\r')cell+=c;
  }
  if(cell!==''||row.length){row.push(cell);rows.push(row)}
  const clean=rows.filter(r=>r.some(c=>String(c).trim()!==''));
  if(!clean.length)return{headers:[],rows:[]};
  const headers=clean[0].map(h=>String(h).trim());
  return{headers,rows:clean.slice(1).map(r=>{const o={};headers.forEach((h,i)=>o[h]=(r[i]??'').toString().trim());return o})};
}
const COLS={date:['date','تاريخ','order_date','يوم'],product:['product','منتج','المنتج','item','صنف','product_name'],
  qty:['quantity','qty','كمية','الكمية','عدد'],price:['price','unit_price','سعر','السعر','سعر الوحدة'],
  total:['total','amount','إجمالي','الاجمالي','الإجمالي','قيمة','المبلغ'],customer:['customer','عميل','العميل']};
function pick(row,kind){const syns=COLS[kind];const k=Object.keys(row).find(h=>syns.some(s=>h.toLowerCase()===s||h.toLowerCase().includes(s)));return k?row[k]:''}
function ordersFromCSV(text,storeId,products){
  const{headers,rows}=parseCSV(text);const out=[];let skipped=0;
  for(const row of rows){
    const name=pick(row,'product');const qty=num(pick(row,'qty'))||1;
    let price=num(pick(row,'price'));let total=num(pick(row,'total'));
    if(!name||(!price&&!total)){skipped++;continue}
    if(!total)total=r2(price*qty);if(!price)price=r2(total/qty);
    const date=(pick(row,'date')||'').slice(0,10)||new Date().toISOString().slice(0,10);
    const prod=products.find(p=>p.storeId===storeId&&p.name.toLowerCase()===name.toLowerCase());
    out.push({id:id(),storeId,date,productId:prod?prod.id:null,productName:name,qty,unitPrice:price,total:r2(total),
      customer:pick(row,'customer')||'',source:'csv'});
  }
  return{orders:out,skipped,headers};
}

// ---------- Analytics: computed server-side from actual orders only ----------
function analytics(orders){
  const revenue=r2(orders.reduce((a,o)=>a+o.total,0));
  const units=orders.reduce((a,o)=>a+o.qty,0);
  const byProduct={},byDay={},byMonth={};
  for(const o of orders){
    const p=byProduct[o.productName]||(byProduct[o.productName]={name:o.productName,revenue:0,qty:0,orders:0});
    p.revenue=r2(p.revenue+o.total);p.qty+=o.qty;p.orders++;
    byDay[o.date]=r2((byDay[o.date]||0)+o.total);
    const m=o.date.slice(0,7);byMonth[m]=r2((byMonth[m]||0)+o.total);
  }
  const topProducts=Object.values(byProduct).sort((a,b)=>b.revenue-a.revenue);
  return{revenue,ordersCount:orders.length,units,aov:orders.length?r2(revenue/orders.length):0,
    topProducts,byDay:Object.entries(byDay).sort().map(([date,value])=>({date,value})),
    byMonth:Object.entries(byMonth).sort().map(([month,value])=>({month,value}))};
}
function lowStock(store,products){
  return products.filter(p=>p.storeId===store.id&&p.stock<=(p.threshold??store.lowStockThreshold??5))
    .map(p=>({id:p.id,name:p.name,stock:p.stock,threshold:p.threshold??store.lowStockThreshold??5}))
    .sort((a,b)=>a.stock-b.stock);
}
// Simple demand forecast: average daily quantity over the observed order span (moving-average style).
// Always an estimate derived from this store's own history — never a guarantee.
function forecast(orders,products){
  if(!orders.length)return{ok:false,note:'لا توجد طلبات بعد، فلا يمكن حساب توقع. أضف طلبات أولًا.',products:[]};
  const dates=orders.map(o=>o.date).sort();
  const spanDays=Math.max(1,Math.round((new Date(dates[dates.length-1])-new Date(dates[0]))/86400000)+1);
  const qtyBy={},revByDay={};
  for(const o of orders){qtyBy[o.productName]=(qtyBy[o.productName]||0)+o.qty;revByDay[o.date]=(revByDay[o.date]||0)+o.total}
  const items=Object.entries(qtyBy).map(([name,qty])=>{
    const avgDaily=qty/spanDays;const prod=products.find(p=>p.name===name);
    return{name,totalQty:qty,avgDailyQty:r2(avgDaily),forecast7d:Math.round(avgDaily*7),forecast30d:Math.round(avgDaily*30),
      stock:prod?prod.stock:null,daysOfStockLeft:prod&&avgDaily>0?Math.floor(prod.stock/avgDaily):null};
  }).sort((a,b)=>b.avgDailyQty-a.avgDailyQty);
  const dayVals=Object.entries(revByDay).sort().map(e=>e[1]);
  const recent=dayVals.slice(-7);const ma=recent.reduce((a,b)=>a+b,0)/(recent.length||1);
  return{ok:true,estimate:true,method:`متوسط متحرك: إجمالي الكمية ÷ ${spanDays} يوم (مدى الطلبات المسجلة)، وإيراد آخر ${recent.length} يوم بيع`,
    spanDays,products:items,revenuePerDayEstimate:r2(ma),revenueNext7dEstimate:r2(ma*7),
    note:'تقدير إحصائي من تاريخ طلبات متجرك فقط، وليس ضمانًا للمبيعات القادمة.'};
}
// Rule-based insights derived from the data (not an external AI model).
function insights(store,products,orders){
  const out=[];const a=analytics(orders);const low=lowStock(store,products);const fc=forecast(orders,products);
  if(!orders.length){out.push({type:'empty',text:'لا توجد طلبات مسجلة بعد — أضف طلبات يدويًا أو استورد CSV لتظهر التحليلات.'});return out}
  const top=a.topProducts[0];
  if(top&&a.revenue>0)out.push({type:'top_share',text:`«${top.name}» يمثل ${Math.round(top.revenue/a.revenue*100)}% من الإيراد (${top.revenue.toLocaleString('ar-EG')} من ${a.revenue.toLocaleString('ar-EG')}).`});
  const topNames=new Set(a.topProducts.slice(0,3).map(p=>p.name));
  for(const l of low)if(topNames.has(l.name))out.push({type:'restock_urgent',text:`⚠️ «${l.name}» من الأكثر مبيعًا ومخزونه منخفض (${l.stock} فقط) — فكّر في إعادة الطلب قريبًا.`});
  for(const l of low)if(!topNames.has(l.name))out.push({type:'low_stock',text:`مخزون منخفض: «${l.name}» (${l.stock}، الحد ${l.threshold}).`});
  if(fc.ok)for(const f of fc.products)if(f.daysOfStockLeft!==null&&f.daysOfStockLeft<=7)
    out.push({type:'stockout_risk',text:`«${f.name}» قد ينفد خلال ~${f.daysOfStockLeft} يوم بالمعدل الحالي (تقدير).`});
  const sold=new Set(orders.map(o=>o.productName));
  for(const p of products)if(p.storeId===store.id&&!sold.has(p.name))
    out.push({type:'no_sales',text:`«${p.name}» بلا أي مبيعات مسجلة حتى الآن — راجع سعره أو عرضه.`});
  if(a.byMonth.length>1){const prev=a.byMonth[a.byMonth.length-2],cur=a.byMonth[a.byMonth.length-1];
    if(prev.value)out.push({type:'trend',text:`إيراد ${cur.month} مقابل ${prev.month}: ${cur.value>=prev.value?'+':''}${Math.round((cur.value-prev.value)/prev.value*1000)/10}%.`})}
  out.push({type:'aov',text:`متوسط قيمة الطلب ${a.aov.toLocaleString('ar-EG')} على ${a.ordersCount} طلب.`});
  return out;
}
// Product assistant: answers simple Arabic questions from this store's data only.
function assistant(store,products,orders,question){
  const q=String(question||'').toLowerCase();const a=analytics(orders);const cur=store.currency||'';
  const missing=what=>({ok:false,answer:`لا أستطيع الإجابة: لا توجد بيانات عن ${what} في هذا المتجر. أجيب فقط من المنتجات والطلبات المسجلة هنا.`});
  if(/رضا|تقييم العملاء|satisfaction/.test(q))return missing('رضا العملاء');
  if(/ربح|أرباح|هامش|تكلفة|profit|cost/.test(q))return missing('الربح أو التكلفة (لا نسجل تكلفة المنتج)');
  if(/زوار|زيارات|traffic|تحويل/.test(q))return missing('زوار المتجر أو معدل التحويل');
  if(!orders.length&&!/مخزون|منتج/.test(q))return{ok:false,answer:'لا توجد طلبات مسجلة بعد في هذا المتجر، فلا أملك أرقام مبيعات للإجابة. أضف طلبات أو استورد CSV أولًا.'};
  if(/أعلى منتج|اكثر منتج|الأكثر مبيع|top product|best/.test(q)){const t=a.topProducts[0];
    return t?{ok:true,value:t.revenue,answer:`أعلى منتج مبيعًا: «${t.name}» بإيراد ${t.revenue.toLocaleString('ar-EG')} ${cur} من ${t.qty} وحدة في ${t.orders} طلب.`,source:'orders'}:missing('المبيعات')}
  if(/أقل منتج|الأقل مبيع/.test(q)){const t=a.topProducts[a.topProducts.length-1];
    return t?{ok:true,value:t.revenue,answer:`أقل منتج مبيعًا: «${t.name}» بإيراد ${t.revenue.toLocaleString('ar-EG')} ${cur}.`,source:'orders'}:missing('المبيعات')}
  if(/عدد الطلبات|كم طلب/.test(q))return{ok:true,value:a.ordersCount,answer:`عدد الطلبات المسجلة ${a.ordersCount} طلب، بإجمالي ${a.units} وحدة.`,source:'orders'};
  if(/متوسط.*طلب|aov/.test(q))return{ok:true,value:a.aov,answer:`متوسط قيمة الطلب ${a.aov.toLocaleString('ar-EG')} ${cur}.`,source:'orders'};
  if(/إجمالي المبيعات|اجمالي المبيعات|الإيراد|الايراد|revenue/.test(q))return{ok:true,value:a.revenue,answer:`إجمالي الإيراد المسجل ${a.revenue.toLocaleString('ar-EG')} ${cur} من ${a.ordersCount} طلب.`,source:'orders'};
  if(/مخزون منخفض|قرب يخلص|هيخلص|low stock/.test(q)){const low=lowStock(store,products);
    return{ok:true,answer:low.length?'منتجات بمخزون منخفض: '+low.map(l=>`«${l.name}» (${l.stock})`).join('، ')+'.':'لا توجد منتجات تحت حد المخزون المنخفض حاليًا.',source:'products'}}
  if(/توقع|تنبؤ|forecast|الشهر الجاي|الأسبوع الجاي/.test(q)){const fc=forecast(orders,products);
    return fc.ok?{ok:true,estimate:true,answer:`تقدير (متوسط متحرك من طلباتك): إيراد متوقع ~${fc.revenueNext7dEstimate.toLocaleString('ar-EG')} ${cur} في ٧ أيام. ${fc.note}`,source:'orders'}:{ok:false,answer:fc.note}}
  const named=products.find(p=>p.storeId===store.id&&q.includes(p.name.toLowerCase()));
  if(named&&/مخزون|stock/.test(q))return{ok:true,value:named.stock,answer:`مخزون «${named.name}» الحالي ${named.stock} وحدة، وسعره ${named.price.toLocaleString('ar-EG')} ${cur}.`,source:'products'};
  if(named){const t=a.topProducts.find(p=>p.name===named.name);
    return t?{ok:true,value:t.revenue,answer:`«${named.name}»: إيراد ${t.revenue.toLocaleString('ar-EG')} ${cur}، ${t.qty} وحدة، مخزون حالي ${named.stock}.`,source:'orders+products'}
      :{ok:true,answer:`«${named.name}» مسجل بسعر ${named.price.toLocaleString('ar-EG')} ${cur} ومخزون ${named.stock}، لكن بلا مبيعات مسجلة بعد.`,source:'products'}}
  return{ok:false,answer:'لا أملك إجابة لهذا السؤال من بيانات المتجر. جرّب: «ما أعلى منتج مبيعًا؟»، «إجمالي المبيعات؟»، «عدد الطلبات؟»، «ما المنتجات ذات المخزون المنخفض؟»، «ما توقع الأسبوع الجاي؟».'};
}

const SAMPLE_PRODUCTS=[['Dash Cam Ultra',1199,14],['Birdie Eagle',899,4],['Dash Cam Pro',1150,9]];
const SAMPLE_ORDERS=[['2026-11-03','Dash Cam Ultra',1],['2026-11-05','Birdie Eagle',1],['2026-11-09','Dash Cam Ultra',2],
 ['2026-11-14','Dash Cam Pro',1],['2026-11-20','Birdie Eagle',2],['2026-12-02','Dash Cam Ultra',3],
 ['2026-12-06','Dash Cam Pro',1],['2026-12-10','Birdie Eagle',1]];

// ---------- HTTP API ----------
function json(res,code,obj){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(obj))}
const pubUser=u=>({id:u.id,name:u.name,email:u.email,role:u.role});
const memberOf=(st,userId)=>st.members.find(m=>m.userId===userId);
const mask=v=>{v=String(v||'');return v.length<=4?'••••':'••••'+v.slice(-4)};
async function handler(req,res){
  const url=new URL(req.url,'http://x');const p=url.pathname;
  let body='';for await(const c of req)body+=c;let b={};try{b=body?JSON.parse(body):{}}catch(e){return json(res,400,{error:'JSON غير صالح'})}
  const token=(req.headers.authorization||'').replace('Bearer ','');const me=S.users.find(u=>u.id===S.sessions[token]);
  const need=()=>{if(!me){json(res,401,{error:'سجّل الدخول أولًا'});return false}return true};
  const storeFor=(storeId,write)=>{const st=S.stores.find(s=>s.id===storeId);if(!st)return null;
    const m=memberOf(st,me.id);if(!m)return null;if(write&&m.role==='viewer')return null;return st};
  try{
  if(p==='/api/register'&&req.method==='POST'){if(!b.email||!b.password)return json(res,400,{error:'الإيميل وكلمة المرور مطلوبان'});
    if(S.users.some(u=>u.email===b.email))return json(res,409,{error:'الإيميل مسجل'});
    const u={id:id(),name:b.name||'مستخدم',email:b.email,pass:hash(b.password),role:S.users.length===0?'superadmin':'user'};S.users.push(u);
    const st={id:id(),name:b.store||'متجري',ownerId:u.id,currency:b.currency||'SAR',platform:b.platform||'',lowStockThreshold:5,
      sample:false,members:[{userId:u.id,role:'owner'}],connectors:{}};S.stores.push(st);
    const t=crypto.randomBytes(16).toString('hex');S.sessions[t]=u.id;save();return json(res,200,{token:t,user:pubUser(u),store:st})}
  if(p==='/api/login'&&req.method==='POST'){const u=S.users.find(x=>x.email===b.email);if(!u||!verify(b.password||'',u.pass))return json(res,401,{error:'بيانات دخول غير صحيحة'});
    const t=crypto.randomBytes(16).toString('hex');S.sessions[t]=u.id;save();return json(res,200,{token:t,user:pubUser(u)})}
  if(!need())return;
  if(p==='/api/bootstrap'){const stores=S.stores.filter(s=>memberOf(s,me.id));const ids=new Set(stores.map(s=>s.id));
    return json(res,200,{user:pubUser(me),stores,products:S.products.filter(x=>ids.has(x.storeId)),
      orders:S.orders.filter(x=>ids.has(x.storeId)),
      paymentsNote:'الدفع في وضع تجريبي (test mode) فقط — لا بطاقات حقيقية.',
      connectorsNote:'إعدادات الربط تُحفظ مقنّعة فقط، ولا تتم أي مزامنة حتى توصيل حساب حقيقي.'})}
  if(p==='/api/stores'&&req.method==='POST'){const st={id:id(),name:b.name||'متجر جديد',ownerId:me.id,currency:b.currency||'SAR',
      platform:b.platform||'',lowStockThreshold:num(b.lowStockThreshold)||5,sample:false,
      members:[{userId:me.id,role:'owner'}],connectors:{}};S.stores.push(st);save();return json(res,200,{store:st})}
  if(p==='/api/stores/sample'&&req.method==='POST'){const st={id:id(),name:'🧪 متجر تجريبي (بيانات اختبار — قابل للحذف)',ownerId:me.id,
      currency:'SAR',platform:'sample',lowStockThreshold:5,sample:true,members:[{userId:me.id,role:'owner'}],connectors:{}};
    S.stores.push(st);const priceOf={};
    for(const[name,price,stock]of SAMPLE_PRODUCTS){priceOf[name]=price;S.products.push({id:id(),storeId:st.id,name,price,stock,threshold:null})}
    for(const[date,name,qty]of SAMPLE_ORDERS){const prod=S.products.find(x=>x.storeId===st.id&&x.name===name);
      S.orders.push({id:id(),storeId:st.id,date,productId:prod.id,productName:name,qty,unitPrice:priceOf[name],total:r2(priceOf[name]*qty),customer:'',source:'sample'})}
    save();return json(res,200,{store:st,note:'بيانات تجريبية موسومة، منفصلة عن متجرك الحقيقي وقابلة للحذف.'})}
  if(p==='/api/stores/delete'&&req.method==='POST'){const st=S.stores.find(s=>s.id===b.storeId);
    if(!st||st.ownerId!==me.id)return json(res,403,{error:'المالك فقط يحذف المتجر'});
    S.stores=S.stores.filter(s=>s.id!==st.id);S.products=S.products.filter(x=>x.storeId!==st.id);
    S.orders=S.orders.filter(x=>x.storeId!==st.id);save();return json(res,200,{ok:true})}
  if(p==='/api/stores/invite'&&req.method==='POST'){const st=storeFor(b.storeId,true);if(!st)return json(res,403,{error:'غير مصرح'});
    const u=S.users.find(x=>x.email===b.email);if(!u)return json(res,404,{error:'لا يوجد مستخدم بهذا الإيميل'});
    if(!memberOf(st,u.id))st.members.push({userId:u.id,role:['editor','viewer'].includes(b.role)?b.role:'viewer'});
    save();return json(res,200,{store:st})}
  if(p==='/api/stores/settings'&&req.method==='POST'){const st=storeFor(b.storeId,true);if(!st)return json(res,403,{error:'غير مصرح'});
    if(b.lowStockThreshold!==undefined)st.lowStockThreshold=num(b.lowStockThreshold);
    if(b.currency)st.currency=b.currency;if(b.platform!==undefined)st.platform=b.platform;
    save();return json(res,200,{store:st})}
  if(p==='/api/connectors'&&req.method==='POST'){const st=storeFor(b.storeId,true);if(!st)return json(res,403,{error:'غير مصرح'});
    const name=String(b.connector||'custom').slice(0,40);
    st.connectors[name]={storeUrl:String(b.storeUrl||'').slice(0,200),apiKeyMasked:b.apiKey?mask(b.apiKey):'',
      savedAt:new Date().toISOString(),status:'settings-only'};
    save();return json(res,200,{connectors:st.connectors,
      note:'حُفظت الإعدادات مقنّعة فقط. لا تتم أي مزامنة حتى توصيل حساب حقيقي بمفاتيح صالحة من مزوّد الخدمة.'})}
  if(p==='/api/products'&&req.method==='POST'){const st=storeFor(b.storeId,true);if(!st)return json(res,403,{error:'غير مصرح'});
    if(!b.name)return json(res,400,{error:'اسم المنتج مطلوب'});
    const prod={id:id(),storeId:st.id,name:String(b.name),price:num(b.price),stock:Math.round(num(b.stock)),
      threshold:b.threshold===undefined||b.threshold===null?null:num(b.threshold)};
    S.products.push(prod);save();return json(res,200,{product:prod})}
  if(p==='/api/products/update'&&req.method==='POST'){const prod=S.products.find(x=>x.id===b.productId);
    if(!prod||!storeFor(prod.storeId,true))return json(res,403,{error:'غير مصرح'});
    if(b.name)prod.name=String(b.name);if(b.price!==undefined)prod.price=num(b.price);
    if(b.stock!==undefined)prod.stock=Math.round(num(b.stock));
    if(b.threshold!==undefined)prod.threshold=b.threshold===null?null:num(b.threshold);
    save();return json(res,200,{product:prod})}
  if(p==='/api/products/delete'&&req.method==='POST'){const prod=S.products.find(x=>x.id===b.productId);
    if(!prod||!storeFor(prod.storeId,true))return json(res,403,{error:'غير مصرح'});
    S.products=S.products.filter(x=>x.id!==prod.id);save();return json(res,200,{ok:true})}
  if(p==='/api/orders'&&req.method==='POST'){const st=storeFor(b.storeId,true);if(!st)return json(res,403,{error:'غير مصرح'});
    const prod=b.productId?S.products.find(x=>x.id===b.productId&&x.storeId===st.id):null;
    const name=prod?prod.name:String(b.productName||'');if(!name)return json(res,400,{error:'اختر منتجًا أو اكتب اسمه'});
    const qty=Math.max(1,Math.round(num(b.qty)||1));
    const unitPrice=b.unitPrice!==undefined?num(b.unitPrice):(prod?prod.price:0);
    if(!unitPrice)return json(res,400,{error:'سعر الوحدة مطلوب'});
    const o={id:id(),storeId:st.id,date:(b.date||new Date().toISOString()).slice(0,10),productId:prod?prod.id:null,
      productName:name,qty,unitPrice,total:r2(unitPrice*qty),customer:String(b.customer||''),source:'manual'};
    S.orders.push(o);if(prod)prod.stock-=qty;save();return json(res,200,{order:o,product:prod})}
  if(p==='/api/orders/import'&&req.method==='POST'){const st=storeFor(b.storeId,true);if(!st)return json(res,403,{error:'غير مصرح'});
    const{orders,skipped}=ordersFromCSV(b.text||'',st.id,S.products);
    if(!orders.length)return json(res,400,{error:'لم نجد طلبات صالحة. الأعمدة المتوقعة: date,product,quantity,price (أو بالعربي: تاريخ،منتج،كمية،سعر)'});
    S.orders.push(...orders);save();return json(res,200,{imported:orders.length,skipped})}
  if(p==='/api/orders/delete'&&req.method==='POST'){const o=S.orders.find(x=>x.id===b.orderId);
    if(!o||!storeFor(o.storeId,true))return json(res,403,{error:'غير مصرح'});
    S.orders=S.orders.filter(x=>x.id!==o.id);save();return json(res,200,{ok:true})}
  const stId=b.storeId||url.searchParams.get('storeId');
  if(['/api/analytics','/api/insights','/api/forecast','/api/assistant'].includes(p)){
    const st=storeFor(stId,false);if(!st)return json(res,403,{error:'غير مصرح'});
    const prods=S.products.filter(x=>x.storeId===st.id),ords=S.orders.filter(x=>x.storeId===st.id);
    if(p==='/api/analytics')return json(res,200,{analytics:analytics(ords),lowStock:lowStock(st,prods),sample:!!st.sample});
    if(p==='/api/insights')return json(res,200,{insights:insights(st,prods,ords),note:'رؤى بقواعد محددة من بيانات متجرك، ليست نموذج ذكاء اصطناعي خارجي.'});
    if(p==='/api/forecast')return json(res,200,{forecast:forecast(ords,prods)});
    return json(res,200,{result:assistant(st,prods,ords,b.question)});
  }
  return json(res,404,{error:'غير موجود'});
  }catch(e){return json(res,500,{error:String(e.message||e)})}
}
module.exports=handler;module.exports._test={parseCSV,ordersFromCSV,analytics,lowStock,forecast,insights,assistant,mask,getState:()=>S};
