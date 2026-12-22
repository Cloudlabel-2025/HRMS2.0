const {randomInt}=require('node:crypto');

// Some Windows devices reserve blocks of dynamic ports. Retry a bounded set
// of allowed ports, always on loopback, without changing firewall policy.
async function listenLoopback(server,{firstPort=0,attempts=6}={}) {
  let last;
  for(let i=0;i<attempts;i++) {
    const port=i===0?firstPort:randomInt(1024,49152);
    try {
      await new Promise((resolve,reject)=>{
        const failed=error=>{server.removeListener('listening',ready);reject(error);};
        const ready=()=>{server.removeListener('error',failed);resolve();};
        server.once('error',failed);server.once('listening',ready);
        try {server.listen(port,'127.0.0.1');}catch(error){server.removeListener('error',failed);server.removeListener('listening',ready);reject(error);}
      });
      return server.address().port;
    }catch(error){last=error;if(!['EACCES','EADDRINUSE'].includes(error.code))throw error;}
  }
  const error=new Error('Windows could not open a local HRMS connection. Your saved work is preserved. Ask your IT administrator to review the application’s loopback permissions.');
  error.code=last?.code;throw error;
}
module.exports={listenLoopback};
