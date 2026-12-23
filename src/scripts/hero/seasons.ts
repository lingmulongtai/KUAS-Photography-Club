export type Season='auto'|'spring'|'summer'|'autumn'|'winter';

/** Seasonal scenery only, never a live-weather or flowering forecast. */
export function seasonWeights(season:Season,month:number){
  if(season==='spring')return {spring:1,summer:0,autumn:0,snow:0};
  if(season==='autumn')return {spring:0,summer:0,autumn:1,snow:0};
  if(season==='winter')return {spring:0,summer:0,autumn:0,snow:1};
  if(season==='summer')return {spring:0,summer:1,autumn:0,snow:0};
  return {
    spring:month===3||month===4?1:0,
    summer:month===7||month===8?1:month===6||month===9?.65:0,
    autumn:month===10?.45:month===11?1:month===12?.3:0,
    snow:month===1||month===2?.8:month===12?.4:0,
  };
}

export type Climate='spring'|'summer'|'autumn'|'winter';

/** Which season's skies to draw: the chosen preset, or the Kyoto month. */
export function climateOf(season:Season,month:number):Climate{
  if(season!=='auto')return season;
  return month>=3&&month<=5?'spring':month>=6&&month<=9?'summer':month>=10&&month<=11?'autumn':'winter';
}

function normalizeMonth(month:number):number{
  if(!Number.isFinite(month))return 5;
  return ((((Math.floor(month)-1)%12)+12)%12)+1;
}

/**
 * Month-aware alpine snowline elevation (metres ASL) for Mt. Fuji & the Japan Alps.
 * Explicitly resolves transitional months like May (2,600 m) where visual foliage weights are all 0
 * so the alpine snowline NEVER collapses to 0 m.
 */
export function alpineSnowlineM(season:Season,month:number):number{
  if(season==='winter')return 1800;
  if(season==='spring')return 2150;
  if(season==='summer')return 3200;
  if(season==='autumn')return 2650;
  const m=normalizeMonth(month);
  switch(m){
    case 1:
    case 2:
      return 1800;
    case 3:
    case 4:
      return 2150;
    case 5:
      return 2600;
    case 6:
      return 2950;
    case 7:
    case 8:
      return 3200;
    case 9:
      return 3050;
    case 10:
      return 2850;
    case 11:
      return 2550;
    case 12:
      return 1950;
    default:
      return 2600;
  }
}

export interface AudioSeasonProfile{
  spring:number;
  summer:number;
  autumn:number;
  winter:number;
  freshGreen:number;
}

/**
 * Month-aware seasonal weights for spatial audio so transitional fresh-green May (`month === 5`)
 * gets natural late-spring mountain birdsong and gentle breeze instead of all-zero fallback ambiguity,
 * while keeping visual cherry-blossom weights (`seasonWeights`) strictly off in May.
 */
export function audioSeasonProfile(season:Season,month:number):AudioSeasonProfile{
  if(season==='spring')return {spring:1,summer:0,autumn:0,winter:0,freshGreen:0};
  if(season==='summer')return {spring:0,summer:1,autumn:0,winter:0,freshGreen:0};
  if(season==='autumn')return {spring:0,summer:0,autumn:1,winter:0,freshGreen:0};
  if(season==='winter')return {spring:0,summer:0,autumn:0,winter:1,freshGreen:0};
  const m=normalizeMonth(month);
  if(m===5){
    return {spring:0.65,summer:0.20,autumn:0,winter:0,freshGreen:1.0};
  }
  const w=seasonWeights('auto',m);
  return {
    spring:w.spring,
    summer:w.summer,
    autumn:w.autumn,
    winter:w.snow,
    freshGreen:0,
  };
}
