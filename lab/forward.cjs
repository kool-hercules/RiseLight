// Inside the box: 127.0.0.1:<port> is the same port on the Mac.
const net = require('net')
for (const port of process.argv.slice(2)) net.createServer(a => { const b = net.connect(+port, 'host.docker.internal'); a.pipe(b); b.pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()) }).listen(+port, '127.0.0.1')
