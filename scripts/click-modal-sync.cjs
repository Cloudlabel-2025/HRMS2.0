// Exercise the modal's button through Chromium hit testing, rather than the
// separate topbar Sync Now handler or a programmatic element.click().
module.exports = async ({win,js,wait}) => {
  await js(`document.querySelector('[data-desktop-sync] button').click()`);
  await wait(()=>js(`!!document.querySelector('.hrms-sync-footer .btn-primary')`),'Sync modal did not open');
  const point=await js(`(()=>{const e=document.querySelector('.hrms-sync-footer .btn-primary'),r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,reachable:e.contains(document.elementFromPoint(x,y)),disabled:e.disabled}})()`);
  if(!point.reachable || point.disabled)throw new Error('Modal Sync Now button is not reachable');
  const zoom=win.webContents.getZoomFactor(),mouse={x:Math.round(point.x*zoom),y:Math.round(point.y*zoom),button:'left',clickCount:1};
  win.webContents.sendInputEvent({type:'mouseDown',...mouse});win.webContents.sendInputEvent({type:'mouseUp',...mouse});
};
