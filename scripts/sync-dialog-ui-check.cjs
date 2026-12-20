// Shared real-browser regression check for the native topbar dialog.
const assert = require('node:assert/strict');
const fs = require('node:fs');
module.exports = async function checkSyncDialog({win, js, wait, screenshot}) {
  const originalSize = win.getSize();
  await js(`document.querySelector('[data-desktop-sync] button').focus();document.querySelector('[data-desktop-sync] button').click()`);
  await wait(() => js(`!!document.querySelector('[data-sync-overlay] [role="dialog"]')`), 'Sync status did not open');
  const checkBounds = async () => {
    const layout = await js(`(() => {
      const overlay=document.querySelector('[data-sync-overlay]'), panel=overlay.querySelector('[role="dialog"]');
      const rect=element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
      return {portal:overlay.parentElement===document.body,overlay:rect(overlay),panel:rect(panel),
        close:rect(panel.querySelector('[aria-label="Close"]')),footer:rect(panel.querySelector('.hrms-sync-footer')),
        width:innerWidth,height:innerHeight,scrollLocked:document.body.style.overflow==='hidden',focusInside:panel.contains(document.activeElement)};
    })()`);
    assert.equal(layout.portal,true,'Sync overlay must escape the topbar containing block');
    assert.equal(layout.overlay.x,0); assert.equal(layout.overlay.y,0);
    assert.ok(Math.abs(layout.overlay.width-layout.width)<=1); assert.ok(Math.abs(layout.overlay.height-layout.height)<=1);
    for (const name of ['panel','close','footer']) {
      const r=layout[name];assert.ok(r.x>=0 && r.y>=0 && r.right<=layout.width+1 && r.bottom<=layout.height+1,`${name} clipped at ${layout.width}x${layout.height}`);
    }
    assert.ok(layout.scrollLocked);assert.ok(layout.focusInside);
  };
  await checkBounds();
  if(screenshot) {
    win.webContents.invalidate();await new Promise(resolve=>setTimeout(resolve,250));
    fs.writeFileSync(screenshot,(await win.webContents.capturePage()).toPNG());
  }
  await js(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
  await wait(() => js(`!document.querySelector('[data-sync-overlay]')`),'Escape did not close sync status');
  assert.equal(await js(`document.activeElement===document.querySelector('[data-desktop-sync] button')`),true,'Closing must restore focus');
  for(const size of [[390,844],[844,390]]) {
    win.setSize(...size);await new Promise(resolve=>setTimeout(resolve,150));
    await js(`window.dispatchEvent(new CustomEvent('hrms-desktop-pending',{detail:{message:'Pending upload requires review. '.repeat(120)}}))`);
    await wait(() => js(`!!document.querySelector('[data-sync-overlay] .alert')`),'Pending sync feedback did not open');
    await checkBounds();
    assert.equal(await js(`(()=>{const body=document.querySelector('.hrms-sync-body');return body.scrollHeight>body.clientHeight&&getComputedStyle(body).overflowY==='auto'})()`),true,'Long feedback must scroll inside the dialog');
    await js(`(()=>{const buttons=document.querySelector('[role="dialog"]').querySelectorAll('button');buttons[buttons.length-1].focus();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true}));})()`);
    assert.equal(await js(`document.activeElement===document.querySelector('[role="dialog"] [aria-label="Close"]')`),true,'Tab must remain in the dialog');
    await js(`document.querySelector('[role="dialog"] [aria-label="Close"]').click()`);
    await wait(() => js(`!document.querySelector('[data-sync-overlay]')`),'Close button did not close dialog');
    assert.equal(await js(`document.body.style.overflow==='hidden'`),false,'Closing must restore page scrolling');
  }
  win.setSize(...originalSize);
};
