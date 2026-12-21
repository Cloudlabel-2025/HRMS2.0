const assert = require('node:assert/strict');
const fs = require('node:fs');
module.exports = async function checkMobileSafeArea({win,js,wait,screenshot}) {
  const originalSize=win.getSize();
  const cases=[{size:[320,700],top:48,bottom:24,left:0,right:0},
    {size:[390,844],top:54,bottom:34,left:0,right:0},
    {size:[844,390],top:24,bottom:24,left:44,right:44},
    {size:[360,800],top:0,bottom:0,left:0,right:0}];
  for(const sample of cases) {
    win.setSize(...sample.size);
    await js(`for(const [edge,value] of Object.entries(${JSON.stringify({top:sample.top,bottom:sample.bottom,left:sample.left,right:sample.right})}))document.documentElement.style.setProperty('--safe-area-inset-'+edge,value+'px');window.scrollTo(0,0);`);
    await new Promise(resolve=>setTimeout(resolve,200));
    const layout=await js(`(()=>{
      const rect=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
      const buttons=[...document.querySelectorAll('[data-desktop-sync] button')];
      const nav=document.querySelector('.mobile-bottom-nav');
      return {width:innerWidth,height:innerHeight,header:rect(document.querySelector('.topbar')),main:rect(document.querySelector('.main-content')),
        nav:nav?rect(nav):null,buttons:buttons.map(e=>({...rect(e),touchable:e.contains(document.elementFromPoint(e.getBoundingClientRect().x+e.getBoundingClientRect().width/2,e.getBoundingClientRect().y+e.getBoundingClientRect().height/2))}))};
    })()`);
    for(const button of layout.buttons) {
      assert.ok(button.y>=sample.top+55,'Sync must be below the notch and header controls');
      assert.ok(button.x>=sample.left && button.right<=layout.width-sample.right+1,'Sync must avoid landscape cutouts');
      assert.ok(button.width>=44 && button.height>=44,'Sync targets must be at least 44 pixels');
      assert.ok(button.bottom<=layout.height-sample.bottom,'Sync must stay on screen');
      assert.ok(button.touchable,'Another control overlaps the sync button');
    }
    assert.ok(layout.main.y>=layout.header.bottom-1,'Content must clear the taller header');
    if(layout.nav)assert.ok(layout.nav.bottom<=layout.height-sample.bottom+1,'Bottom navigation overlaps the system gestures');
    // Open through an actual hit-tested mouse event, not element.click().
    const button=layout.buttons[0],zoom=win.webContents.getZoomFactor();
    const point={x:Math.round((button.x+button.width/2)*zoom),y:Math.round((button.y+button.height/2)*zoom),button:'left',clickCount:1};
    win.webContents.sendInputEvent({type:'mouseDown',...point});win.webContents.sendInputEvent({type:'mouseUp',...point});
    await wait(()=>js(`!!document.querySelector('[data-sync-overlay]')`),'The local status button could not be tapped');
    if(screenshot && sample.size[0]===390){win.webContents.invalidate();await new Promise(resolve=>setTimeout(resolve,200));fs.writeFileSync(screenshot,(await win.webContents.capturePage()).toPNG());}
    await js(`document.querySelector('[data-sync-overlay] [aria-label="Close"]').click()`);
    await wait(()=>js(`!document.querySelector('[data-sync-overlay]')`),'Sync status did not close');
  }
  await js(`for(const edge of ['top','bottom','left','right'])document.documentElement.style.removeProperty('--safe-area-inset-'+edge)`);
  win.setSize(...originalSize);
};
