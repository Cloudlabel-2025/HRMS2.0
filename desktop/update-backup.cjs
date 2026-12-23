const fs=require('node:fs/promises');
const path=require('node:path');
const {backup,DatabaseSync}=require('node:sqlite');
const {randomUUID}=require('node:crypto');

async function backupBeforeUpdate({store,userData,fromVersion,toVersion}) {
  // SQLite's backup API includes committed WAL data; copying only hrms.sqlite
  // while it is open would miss pending writes. Preserve every account/outbox.
  const directory=path.join(userData,'update-backups',Date.now()+'-'+randomUUID());
  await fs.mkdir(directory,{recursive:true});
  const database=path.join(directory,'hrms.sqlite');
  await backup(store.db,database);
  let checked;
  try {
    checked=new DatabaseSync(database,{readOnly:true});
    const result=checked.prepare('PRAGMA integrity_check').get();
    if(Object.values(result)[0]!=='ok')throw Error('The update backup did not pass SQLite integrity checks.');
  } finally {checked?.close();}
  await fs.copyFile(path.join(userData,'storage.key'),path.join(directory,'storage.key'));
  await fs.writeFile(path.join(directory,'backup.json'),JSON.stringify({completedAt:new Date().toISOString(),fromVersion,toVersion,database:'hrms.sqlite',key:'storage.key'}),{flag:'wx',flush:true});
  return directory;
}
module.exports={backupBeforeUpdate};
