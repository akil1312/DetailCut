/* 백그라운드 처리 코드. Web Worker로 실행되고, 워커를 쓸 수 없으면 index.html이 <script>로 불러와 메인 스레드에서 실행(호환 모드) */
(function(self){
"use strict";
const VERSION="2026-12-07b"; // index.html의 APP_VERSION과 같아야 함 (배포 때 둘 다 올릴 것)
const bmps=new Map();
const cur={};
let busy=0,pendingClose=[];
const post=(m,t)=>self.postMessage(m,t||[]);
const yieldNow=()=>new Promise(r=>setTimeout(r));
function mk(w,h){
  if(typeof OffscreenCanvas!=='undefined')return new OffscreenCanvas(w,h);
  const c=document.createElement('canvas');c.width=w;c.height=h;return c;
}
const AREA=16777216; // iOS Safari 캔버스 면적 상한(약 1,677만 px). 데스크톱은 이보다 훨씬 크지만 가장 좁은 기기에 맞춰 안내
const toBlob=async(c,t,q)=>{
  const b=await(c.convertToBlob?c.convertToBlob({type:t,quality:q}):new Promise(r=>c.toBlob(r,t,q)));
  if(!b||!b.size)throw new Error('BLOB_EMPTY'); // 캔버스가 너무 크면 일부 브라우저가 빈 결과를 돌려줌
  return b;
};
function sliceError(W,h,e){
  if(W*h>AREA||(e&&e.message==='BLOB_EMPTY'))
    return new Error(`이 기기에서는 ${W}×${h.toLocaleString('ko-KR')}px 조각을 저장할 수 없어요. 한 장 최대 높이를 ${Math.floor(AREA/W).toLocaleString('ko-KR')}px 이하로 줄이거나 자르는 선을 더 넣어 주세요.`);
  return e;
}
const snapshot=L=>new Map(L.map(s=>[s.id,bmps.get(s.id)]));
function flush(){if(busy===0){pendingClose.forEach(b=>{try{b.close()}catch(e){}});pendingClose=[];}}
function drawRange(ctx,snap,L,W,y0,y1){
  ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';
  for(const s of L){
    const bmp=snap.get(s.id);if(!bmp)continue;
    const a=Math.max(y0,s.off),b=Math.min(y1,s.off+s.oh);
    if(b<=a)continue;
    const k=bmp.height/s.oh;
    ctx.drawImage(bmp,0,(a-s.off)*k,bmp.width,(b-a)*k,0,a-y0,W,b-a);
  }
}
async function analyze(m){
  const {job,ch,W,L,total}=m;cur[ch]=job;
  const snap=snapshot(L);busy++;
  try{
    const std=new Float32Array(total),strip=400,c=mk(W,strip);
    const ctx=c.getContext('2d',{willReadFrequently:true});
    for(let y0=0;y0<total;y0+=strip){
      if(cur[ch]!==job){post({t:'aborted',job});return;}
      const y1=Math.min(total,y0+strip);
      ctx.fillStyle='#fff';ctx.fillRect(0,0,W,strip);
      drawRange(ctx,snap,L,W,y0,y1);
      const d=ctx.getImageData(0,0,W,y1-y0).data;
      for(let r=0;r<y1-y0;r++){
        let sum=0,sum2=0,n=0;const base=r*W*4;
        for(let x=0;x<W;x+=3){const i=base+x*4;const l=.299*d[i]+.587*d[i+1]+.114*d[i+2];sum+=l;sum2+=l*l;n++;}
        const mean=sum/n;std[y0+r]=Math.sqrt(Math.max(sum2/n-mean*mean,0));
      }
      post({t:'aprog',job,pct:Math.round(y1/total*100)});
      await yieldNow();
    }
    post({t:'adone',job,std},[std.buffer]);
  }finally{busy--;flush();}
}
async function encJpeg(c,target){
  let lo=.5,hi=.92,b=await toBlob(c,'image/jpeg',hi);
  if(b.size<=target)return{blob:b,q:hi};
  b=await toBlob(c,'image/jpeg',lo);
  if(b.size>target)return{blob:b,q:lo};
  let best={blob:b,q:lo};
  for(let i=0;i<6;i++){const mid=(lo+hi)/2;const t=await toBlob(c,'image/jpeg',mid);if(t.size<=target){best={blob:t,q:mid};lo=mid;}else hi=mid;}
  return best;
}
function lowColor(ctx,w,h){
  const d=ctx.getImageData(0,0,w,h).data,set=new Set();
  for(let y=0;y<h;y+=7)for(let x=0;x<w;x+=7){const i=(y*w+x)*4;set.add((d[i]>>4)<<8|(d[i+1]>>4)<<4|(d[i+2]>>4));if(set.size>300)return false;}
  return true;
}
async function exportSlices(m){
  const {job,W,L,pts,fmt,target}=m;
  const snap=snapshot(L);busy++;
  try{
    const n=pts.length-1;
    for(let i=0;i<n;i++){
      const h=pts[i+1]-pts[i];
      const cv=mk(W,h);
      let out=null,ext='jpg',note='';
      try{
        const ctx=cv.getContext('2d',{willReadFrequently:fmt==='auto'});
        ctx.fillStyle='#fff';ctx.fillRect(0,0,W,h);
        // 캔버스가 너무 크면 Safari는 오류 없이 그리기를 무시함 → 흰색 칠이 먹혔는지 마지막 줄로 확인
        if(W*h>AREA&&ctx.getImageData(0,h-1,1,1).data[3]!==255)throw new Error('BLOB_EMPTY');
        drawRange(ctx,snap,L,W,pts[i],pts[i+1]);
        const tryPng=fmt==='png'||(fmt==='auto'&&lowColor(ctx,W,h));
        if(tryPng){
          const pb=await toBlob(cv,'image/png');
          if(fmt==='png'||pb.size<=target){out={blob:pb};ext='png';}
          else note='PNG가 목표 용량 초과 → JPG';
        }
        if(!out){out=await encJpeg(cv,target);note=(note?note+' · ':'')+'품질 '+Math.round(out.q*100);}
      }catch(err){throw sliceError(W,h,err);}
      post({t:'slice',job,i,n,blob:out.blob,w:W,h,ext,note});
      cv.width=cv.height=0;
      await yieldNow();
    }
    post({t:'edone',job});
  }finally{busy--;flush();}
}
self.onmessage=async e=>{
  const m=e.data;
  try{
    if(m.t==='add'){bmps.set(m.id,m.bmp);post({t:'added',job:m.job});}
    else if(m.t==='remove'){
      const b=bmps.get(m.id);bmps.delete(m.id);
      if(b){if(busy)pendingClose.push(b);else{try{b.close()}catch(err){}}}
      post({t:'added',job:m.job});
    }
    else if(m.t==='ping')post({t:'added',job:m.job,ver:VERSION});
    else if(m.t==='analyze')await analyze(m);
    else if(m.t==='export')await exportSlices(m);
  }catch(err){post({t:'error',job:m.job,msg:String((err&&err.message)||err)});}
};
})(typeof WorkerGlobalScope!=="undefined"?self:window.__compatSelf);
