import * as THREE from 'three';
import { nextAnimationFrame } from './task-yield.ts';

const CHUNK_THRESHOLD_PIXELS = 512 * 512;
const SLICE_PIXELS = 256 * 1024;

/** Keep the original bitmap for context restoration. Publish the texture after its full mip chain exists. */
export async function uploadPhoto(renderer:THREE.WebGLRenderer,texture:THREE.Texture,needed:()=>boolean){
  const image=texture.image as { width?: number; height?: number } | undefined;
  const width=image?.width??0, height=image?.height??0;
  if(typeof ImageBitmap==='undefined'||!(image instanceof ImageBitmap)||texture.flipY||width*height<=CHUNK_THRESHOLD_PIXELS){
    if(!needed())return;
    renderer.initTexture(texture);
    return;
  }
  // Allocate all levels but defer the pixels. A single 2048–4096 px photo can otherwise stall a 120 Hz frame.
  texture.source.dataReady=false;
  try{renderer.initTexture(texture);}finally{texture.source.dataReady=true;}
  const generate=texture.generateMipmaps,rows=Math.max(1,Math.floor(SLICE_PIXELS/width));
  const offset=new THREE.Vector2(),region=new THREE.Box2();
  const source=new THREE.Texture(image);
  try{
    for(let y=0;y<height;y+=rows){
      await nextAnimationFrame();
      if(!needed())return;
      const sliceHeight=Math.min(rows,height-y);
      // Both textures use the already flipped bitmap, so row zero is the southern edge.
      region.min.set(0,y);region.max.set(width,y+sliceHeight);
      texture.generateMipmaps=generate && y+sliceHeight===height;
      renderer.copyTextureToTexture(source,texture,region,offset.set(0,y));
    }
  }catch{
    if(!needed())return;
    // Fall back to a complete upload if the driver cannot copy subregions.
    texture.generateMipmaps=generate;
    texture.needsUpdate=true;
    renderer.initTexture(texture);
  }finally{texture.generateMipmaps=generate;source.dispose();}
}

/** Pre-upload every unique texture referenced by an offscreen model across animation frames. */
export async function uploadObjectTextures(renderer:THREE.WebGLRenderer,root:THREE.Object3D,needed:()=>boolean){
  const textures=new Set<THREE.Texture>();
  root.traverse(obj=>{
    if(!(obj instanceof THREE.Mesh))return;
    const materials=Array.isArray(obj.material)?obj.material:[obj.material];
    for(const material of materials){
      if(!material)continue;
      for(const value of Object.values(material)){
        if(value instanceof THREE.Texture)textures.add(value);
      }
      if(material instanceof THREE.ShaderMaterial){
        for(const uniform of Object.values(material.uniforms)){
          if(uniform?.value instanceof THREE.Texture)textures.add(uniform.value);
        }
      }
    }
  });
  for(const texture of textures){
    if(!needed())return;
    await nextAnimationFrame();
    if(!needed())return;
    await uploadPhoto(renderer,texture,needed);
  }
}
