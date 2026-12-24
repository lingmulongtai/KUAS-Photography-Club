import * as THREE from 'three';
import type {LineFeature} from './lines-data.ts';
import type {Box} from './geo.ts';

export const KAMO_BOX:Box=[450,-3600,1650,1500];
type Polygon={outer:Float32Array;holes:Float32Array[];box:Box};
/** A horizontal ray can only cross edges in the same north-south band. */
function indexRing(ring:Float32Array) {
  const bandSize=48;
  const bands=new Map<number,number[]>();
  for(let i=0,j=ring.length-2;i<ring.length;j=i,i+=2) {
    const z=ring[i+1],otherZ=ring[j+1];
    if(z===otherZ)continue;
    const first=Math.floor(Math.max(KAMO_BOX[1],Math.min(z,otherZ))/bandSize);
    const last=Math.floor(Math.min(KAMO_BOX[3],Math.max(z,otherZ))/bandSize);
    for(let band=first;band<=last;band++) {
      const edges=bands.get(band);
      if(edges)edges.push(i,j);
      else bands.set(band,[i,j]);
    }
  }
  return (x:number,z:number)=>{
    const edges=bands.get(Math.floor(z/bandSize));
    if(!edges)return false;
    let hit=false;
    for(let k=0;k<edges.length;k+=2) {
      const i=edges[k],j=edges[k+1];
      if((ring[i+1]>z)!==(ring[j+1]>z)&&x<(ring[j]-ring[i])*(z-ring[i+1])/(ring[j+1]-ring[i+1])+ring[i])hit=!hit;
    }
    return hit;
  };
}

/** One gently descending water level across each cross-section. Shore DEM
 * samples include embankments and bridges, so they cannot define the water surface.
 */
export function createKamoChannel(lines:LineFeature[],ground:(x:number,z:number)=>number) {
  const box=KAMO_BOX,polygons:Polygon[]=[];
  const inBounds=(x:number,z:number)=>x>=box[0]&&x<=box[2]&&z>=box[1]&&z<=box[3];
  for(let i=0;i<lines.length;i++) {
    const f=lines[i];
    if(f.kind!==2||f.attr!==2)continue;
    const holes:Float32Array[]=[];
    while(i+1<lines.length&&lines[i+1].kind===3)holes.push(lines[++i].pts);
    let x0=Infinity,z0=Infinity,x1=-Infinity,z1=-Infinity;
    for(let k=0;k<f.pts.length;k+=2) {
      x0=Math.min(x0,f.pts[k]);x1=Math.max(x1,f.pts[k]);
      z0=Math.min(z0,f.pts[k+1]);z1=Math.max(z1,f.pts[k+1]);
    }
    if(x1>=box[0]&&x0<=box[2]&&z1>=box[1]&&z0<=box[3])polygons.push({outer:f.pts,holes,box:[x0,z0,x1,z1]});
  }
  // The connected main river includes both delta branches. Independent canals
  // and garden ponds have their own levels and retain their original surfaces.
  const area=(p:Polygon)=>{
    let a=0;const r=p.outer;
    for(let i=0,j=r.length-2;i<r.length;j=i,i+=2)a+=r[j]*r[i+1]-r[i]*r[j+1];
    return Math.abs(a);
  };
  if(polygons.length) {
    const main=polygons.reduce((a,b)=>area(a)>area(b)?a:b);
    polygons.splice(0,polygons.length,main);
  }
  const owns=(ring:Float32Array)=>polygons.some(p=>p.outer===ring);
  const main=polygons[0];
  const outer=main && indexRing(main.outer);
  const holes=main?.holes.map(indexRing) ?? [];
  const contains=(x:number,z:number)=>!!outer&&inBounds(x,z)&&
    x>=main.box[0]&&x<=main.box[2]&&z>=main.box[1]&&z<=main.box[3]&&outer(x,z)&&!holes.some(inside=>inside(x,z));
  const step=25,count=Math.round((box[3]-box[1])/step)+1,raw:number[]=[];
  for(let i=0;i<count;i++) {
    const z=box[1]+i*step,heights:number[]=[];
    for(let x=box[0];x<=box[2];x+=5)if(contains(x,z))heights.push(ground(x,z));
    heights.sort((a,b)=>a-b);
    raw.push(heights.length?heights[Math.floor((heights.length-1)*.2)]+.35:NaN);
  }
  // Fill occasional no-water slices from their neighbours, not from a raised road.
  for(let i=0;i<count;i++)if(!Number.isFinite(raw[i])) {
    let j=i-1,k=i+1;
    while(j>=0&&!Number.isFinite(raw[j]))j--;
    while(k<count&&!Number.isFinite(raw[k]))k++;
    raw[i]=j>=0&&k<count?raw[j]+(raw[k]-raw[j])*(i-j)/(k-j):j>=0?raw[j]:k<count?raw[k]:ground(1100,box[1]+i*step);
  }
  const levels=raw.map((_,i)=>{
    let sum=0,n=0;
    for(let j=Math.max(0,i-2);j<=Math.min(count-1,i+2);j++){sum+=raw[j];n++;}
    return sum/n;
  });
  for(let i=1;i<count;i++)levels[i]=Math.min(levels[i],levels[i-1]);
  const level=(z:number)=>{
    const f=Math.max(0,Math.min(count-1,(z-box[1])/step)),i=Math.min(count-2,Math.floor(f));
    return levels[i]+(levels[i+1]-levels[i])*(f-i);
  };
  const smooth=(v:number)=>{const t=Math.max(0,Math.min(1,v));return t*t*(3-2*t);};
  const stability=(x:number,z:number)=>smooth(Math.min(z-box[1],box[3]-z)/200)*smooth(Math.min(x-box[0],box[2]-x)/40);
  const surface=(x:number,z:number,h:number)=>h+.4+(level(z)-h-.4)*stability(x,z);
  // The DEM can jump several metres across the precise water mask. Give the
  // terrain and the two ledges one continuous grade on both sides of the shore.
  const fringe=8, bucket=32;
  type Segment={x:number;z:number;dx:number;dz:number;inverse:number};
  const bins=new Map<number,Segment[]>();
  const key=(cx:number,cz:number)=>cx*4096+cz;
  for(const p of polygons)for(const ring of [p.outer,...p.holes]){
    for(let i=0,j=ring.length-2;i<ring.length;j=i,i+=2){
      const x=ring[j],z=ring[j+1],endX=ring[i],endZ=ring[i+1],dx=endX-x,dz=endZ-z;
      if(!dx&&!dz)continue;
      const segment={x,z,dx,dz,inverse:1/(dx*dx+dz*dz)};
      const west=Math.max(box[0],Math.min(x,endX)-fringe),east=Math.min(box[2],Math.max(x,endX)+fringe);
      const north=Math.max(box[1],Math.min(z,endZ)-fringe),south=Math.min(box[3],Math.max(z,endZ)+fringe);
      for(let cx=Math.floor(west/bucket);cx<=Math.floor(east/bucket);cx++){
        for(let cz=Math.floor(north/bucket);cz<=Math.floor(south/bucket);cz++){
          const k=key(cx,cz);
          if(!bins.has(k))bins.set(k,[]);
          bins.get(k)!.push(segment);
        }
      }
    }
  }
  const bed=(x:number,z:number,h:number)=>{
    if(!inBounds(x,z))return h;
    const nearby=bins.get(key(Math.floor(x/bucket),Math.floor(z/bucket)));
    const wet=contains(x,z);
    if(!wet && !nearby)return h;
    const water=surface(x,z,h);
    const original=wet?Math.min(h,water-.6):h;
    if(!nearby)return original;
    let d2=fringe*fringe;
    for(const s of nearby){
      const px=x-s.x,pz=z-s.z,t=Math.max(0,Math.min(1,(px*s.dx+pz*s.dz)*s.inverse));
      d2=Math.min(d2,(px-t*s.dx)**2+(pz-t*s.dz)**2);
    }
    const blend=(1-smooth(Math.sqrt(d2)/fringe))*stability(x,z);
    return original+(water-.08-original)*blend;
  };
  return {box,polygons,owns,inBounds,contains,level,stability,surface,bed};
}

export type KamoChannel=ReturnType<typeof createKamoChannel>;

/** R=precise water mask, G=soft bank fringe. Rasterize once, never per frame. */
export function kamoMask(channel:KamoChannel) {
  const width=256,height=1088,[x0,z0,x1,z1]=channel.box;
  const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext('2d',{willReadFrequently:true})!;
  ctx.fillStyle='#000';ctx.fillRect(0,0,width,height);ctx.fillStyle='#fff';
  for(const p of channel.polygons) {
    ctx.beginPath();
    for(const ring of [p.outer,...p.holes]) {
      for(let i=0;i<ring.length;i+=2) {
        const x=(ring[i]-x0)/(x1-x0)*width,y=(ring[i+1]-z0)/(z1-z0)*height;
        if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      }
      ctx.closePath();
    }
    ctx.fill('evenodd');
  }
  const water=ctx.getImageData(0,0,width,height).data;
  // Fast 2-pass separable box blur (radius 2, zero-padded borders) directly on Uint8Array
  // avoids allocating a second canvas, slow ctx.filter='blur(3px)', and a second getImageData readback.
  const radius=2,windowSize=radius*2+1;
  const horiz=new Uint8Array(width*height);
  for(let y=0;y<height;y++) {
    const rowOff=y*width;
    let sum=0;
    for(let k=0;k<=radius&&k<width;k++)sum+=water[(rowOff+k)*4];
    for(let x=0;x<width;x++) {
      horiz[rowOff+x]=((sum+radius)/windowSize)|0;
      const leave=x-radius;
      if(leave>=0)sum-=water[(rowOff+leave)*4];
      const enter=x+radius+1;
      if(enter<width)sum+=water[(rowOff+enter)*4];
    }
  }
  const data=new Uint8Array(width*height*2);
  const colSum=new Int32Array(width);
  for(let k=0;k<=radius&&k<height;k++) {
    const off=k*width;
    for(let x=0;x<width;x++)colSum[x]+=horiz[off+x];
  }
  for(let y=0;y<height;y++) {
    const rowOff=y*width;
    const leaveRow=y-radius,enterRow=y+radius+1;
    const leaveOff=leaveRow*width,enterOff=enterRow*width;
    for(let x=0;x<width;x++) {
      const idx=rowOff+x;
      data[idx*2]=water[idx*4];
      data[idx*2+1]=((colSum[x]+radius)/windowSize)|0;
      if(leaveRow>=0)colSum[x]-=horiz[leaveOff+x];
      if(enterRow<height)colSum[x]+=horiz[enterOff+x];
    }
  }
  const texture=new THREE.DataTexture(data,width,height,THREE.RGFormat);
  texture.magFilter=THREE.LinearFilter;
  texture.minFilter=THREE.LinearMipmapLinearFilter;texture.generateMipmaps=true;texture.needsUpdate=true;
  return texture;
}
