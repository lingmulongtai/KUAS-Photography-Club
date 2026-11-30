import sharp from 'sharp';
import {fileURLToPath} from 'node:url';

// Derivatives of the existing 3D preview; retain the source JPEG and all photography.
const brand=new URL('../public/brand/',import.meta.url);
const source=fileURLToPath(new URL('kyoto-thumbnail.jpg',brand));
for(const width of [640,960,1250]){
  const resized=sharp(source).resize({width,withoutEnlargement:true});
  await Promise.all([
    resized.clone().webp({quality:82,effort:5}).toFile(fileURLToPath(new URL(`kyoto-preview-${width}.webp`,brand))),
    resized.avif({quality:68,effort:6,chromaSubsampling:'4:2:0'}).toFile(fileURLToPath(new URL(`kyoto-preview-${width}.avif`,brand))),
  ]);
  console.log(`Built ${width}px WebP and AVIF previews`);
}
