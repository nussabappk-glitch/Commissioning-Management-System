<script id="s19-netlify">
/* S19 on Netlify: provides claude.use('user'|'db'|'assets'|'downloads') backed by /api (Netlify Functions + Blobs).
   The app code is unchanged; it talks to this layer exactly as before. Changes from other people show up within a few seconds (polling). */
(function(){
  if(location.protocol==='file:')return; // opened as a plain file: keep the old browser-only mode
  const API='/api',POLL=4000;
  let KEY='';try{KEY=localStorage.getItem('s19_key')||''}catch(e){}
  async function call(path,opt){opt=opt||{};const h=Object.assign({},opt.headers||{});if(KEY)h['x-s19-key']=KEY;
    let r=await fetch(API+path,Object.assign({},opt,{headers:h}));
    if(r.status===401){const k=prompt('รหัสเข้าใช้งานระบบ (Access key)');if(k){KEY=k.trim();try{localStorage.setItem('s19_key',KEY)}catch(e){}return call(path,opt)}}
    if(!r.ok)throw Object.assign(new Error('HTTP '+r.status),{code:r.status});return r.json()}
  const enc=encodeURIComponent;

  /* ---------- device id (the app needs a user id to allow writing) ---------- */
  let MY='';try{MY=localStorage.getItem('s19_uid')||''}catch(e){}
  if(!MY){MY='u'+Date.now().toString(36)+Math.random().toString(36).slice(2,8);try{localStorage.setItem('s19_uid',MY)}catch(e){}}

  /* ---------- assets ---------- */
  const assets={
    async upload(blob){const r=await call('/asset',{method:'POST',body:blob,headers:{'content-type':blob.type||'application/octet-stream','x-name':enc(blob.name||'')}});return r},
    async delete(id){try{await call('/asset/'+enc(id),{method:'DELETE'})}catch(e){}}};
  // move big inline pictures/files out of documents so each save stays small
  const d2b=u=>{const m=/^data:([^;,]+)?(;base64)?,(.*)$/s.exec(u);const t=m[1]||'application/octet-stream';if(!m[2])return new Blob([decodeURIComponent(m[3])],{type:t});const s=atob(m[3]),a=new Uint8Array(s.length);for(let i=0;i<s.length;i++)a[i]=s.charCodeAt(i);return new Blob([a],{type:t})};
  const UPC={};
  async function slim(o){if(!o||typeof o!=='object')return;for(const k in o){const v=o[k];
      if(typeof v==='string'&&v.length>150000&&v.startsWith('data:')){const key=v.length+':'+v.slice(-64);try{UPC[key]=UPC[key]||(await assets.upload(d2b(v))).url;o[k]=UPC[key]}catch(e){}}
      else if(v&&typeof v==='object')await slim(v)}}

  /* ---------- db (Firestore-style API used by the app) ---------- */
  const SRV={},PEND={},VER={},Q=new Set();let seq=0;
  const snap=docs=>({docs:docs.map(d=>({id:d.id,data:()=>d.data,exists:true})),size:docs.length,empty:!docs.length,forEach(f){this.docs.forEach(f)}});
  function view(q){const base=SRV[q.key]||[],pm=PEND[q.col]||{},seen=new Set();let docs=[];
    for(const d of base){seen.add(d.id);if(d.id in pm){if(pm[d.id].data!=null)docs.push({id:d.id,data:pm[d.id].data})}else docs.push(d)}
    for(const id in pm)if(!seen.has(id)&&pm[id].data!=null&&(!q.wf||String(pm[id].data[q.wf])===String(q.wv)))docs.push({id,data:pm[id].data});
    if(q.order){const s=q.dir==='desc'?-1:1,o=q.order;docs.sort((a,b)=>((a.data[o]??0)>(b.data[o]??0)?1:(a.data[o]??0)<(b.data[o]??0)?-1:0)*s)}
    if(q.limit)docs=docs.slice(0,q.limit);return docs}
  const qs=q=>{const p=[];if(q.order)p.push('order='+enc(q.order),'dir='+q.dir);if(q.limit)p.push('limit='+q.limit);if(q.wf)p.push('wf='+enc(q.wf),'wv='+enc(q.wv));return p.length?'?'+p.join('&'):''};
  async function load(q){const r=await call('/col/'+enc(q.col)+qs(q));SRV[q.key]=r.docs||[]}
  function emit(col){for(const L of Q)if(L.q.col===col&&SRV[L.q.key])try{L.cb(snap(view(L.q)))}catch(e){console.warn(e)}}
  function mkQ(col,o){o=Object.assign({col,order:'',dir:'asc',limit:0,wf:'',wv:''},o||{});o.key=col+qs(o);
    return{
      orderBy:(f,d)=>mkQ(col,Object.assign({},o,{order:f,dir:d||'asc'})),
      limit:n=>mkQ(col,Object.assign({},o,{limit:n})),
      where:(f,op,v)=>mkQ(col,Object.assign({},o,{wf:f,wv:v})),
      async get(){await load(o);return snap(view(o))},
      onSnapshot(cb,err){const L={q:o,cb,err};Q.add(L);load(o).then(()=>{if(Q.has(L))cb(snap(view(o)))},e=>{err&&err(e)});return()=>Q.delete(L)},
      async add(data){const r=await call('/col/'+enc(col),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});refresh(col);return{id:r.id}},
      doc:id=>docRef(col,id)}}
  let ACT=0;const WQ=[];const slot=()=>ACT<6?(ACT++,Promise.resolve()):new Promise(r=>WQ.push(r));const free=()=>{const r=WQ.shift();if(r)r();else ACT--};
  function write(col,id,data){const n=++seq;(PEND[col]=PEND[col]||{})[id]={data,n};emit(col);
    const go=slot().then(()=>(data==null?call('/doc/'+enc(col)+'/'+enc(id),{method:'DELETE'})
      :(async()=>{const body=JSON.parse(JSON.stringify(data));await slim(body);return call('/doc/'+enc(col)+'/'+enc(id),{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(body)})})())).finally(free);
    return go.then(async()=>{await refresh(col);if(PEND[col]&&PEND[col][id]&&PEND[col][id].n===n){delete PEND[col][id];emit(col)}},
      e=>{if(PEND[col]&&PEND[col][id]&&PEND[col][id].n===n){delete PEND[col][id];emit(col)}throw e})}
  function docRef(col,id){return{id,set:d=>write(col,id,d),update:d=>write(col,id,Object.assign({},(view({col,key:col}).find(x=>x.id===id)||{}).data,d)),delete:()=>write(col,id,null),
      async get(){try{const r=await call('/doc/'+enc(col)+'/'+enc(id));return{id,exists:true,data:()=>r.data}}catch(e){return{id,exists:false,data:()=>undefined}}}}}
  const RF={};
  function refresh(col){if(!RF[col])RF[col]=new Promise(r=>setTimeout(r,250)).then(()=>{delete RF[col];return refreshNow(col)});return RF[col]}
  async function refreshNow(col){const ls=[...Q].filter(L=>L.q.col===col);const keys=[...new Set(ls.map(L=>L.q.key))];
    await Promise.all(keys.map(k=>load(ls.find(L=>L.q.key===k).q).catch(e=>console.warn(e))));emit(col)}
  const db={collection:c=>mkQ(c),doc(path){const i=path.indexOf('/');return docRef(path.slice(0,i),path.slice(i+1))}};
  async function poll(){if(document.hidden)return;try{const v=await call('/ver');const cols=new Set([...Q].map(L=>L.q.col));
      for(const c of cols)if(v[c]!==VER[c]){VER[c]=v[c];await refresh(c)}}catch(e){}}
  setInterval(poll,POLL);document.addEventListener('visibilitychange',()=>{if(!document.hidden)poll()});

  /* ---------- user + downloads ---------- */
  const user={id:async()=>MY,can:()=>true,name:'',profiles:async()=>({})};
  const downloads={async save({filename,data}){
      if(/\.html?$/i.test(filename)&&typeof data==='string'){const w=window.open('','_blank');if(w){w.document.open();w.document.write(data);w.document.close();setTimeout(()=>{try{w.focus();w.print()}catch(e){}},600);return}}
      const b=data instanceof Blob?data:(typeof data==='string'&&data.startsWith('data:'))?d2b(data):new Blob([data],{type:/\.csv$/i.test(filename)?'text/csv;charset=utf-8':/\.json$/i.test(filename)?'application/json':'application/octet-stream'});
      const a=document.createElement('a');a.href=URL.createObjectURL(b);a.download=filename;document.body.appendChild(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},1000)}};

  window.claude={use:async n=>({user,db,assets,downloads})[n]||null};
})();
</script>
