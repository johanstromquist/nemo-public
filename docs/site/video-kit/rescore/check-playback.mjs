import { launchChromium } from "../playwright.mjs";
const browser=await launchChromium({headless:true,args:["--disable-features=MacAppCodeSignClone"]});
try {
 const page=await browser.newPage();
 await page.goto(process.argv[2]);
 const videos=page.locator("video");
 if(await videos.count()!==13) throw Error("Expected 13 players");
 for(const v of await videos.all()){
  const result=await v.evaluate(async v=>{
   if(!v.src.endsWith("?mix=2")) throw Error("Outdated score URL");
   v.muted=true;
   v.textTracks[0].mode="hidden";
   await v.play();
   const deadline=performance.now()+4000;
   while(v.currentTime===0 || !v.textTracks[0].cues?.length){
    if(performance.now()>deadline) throw Error("Playback or captions unavailable: "+v.src);
    await new Promise(resolve=>setTimeout(resolve,80));
   }
   v.pause();
   return [v.getAttribute("aria-label"),v.duration,v.textTracks[0].cues.length];
  });
  console.log(result.join(" | "));
 }
} finally { await browser.close(); }
