// An SSH server that accepts anyone and carries `direct-tcpip` channels to a loopback: what the
// desktop application needs from the machine its remote engine runs on.
//
// That machine is this one, and a request that never went through SSH would reach the engine all the
// same. So its ports have other numbers over there: port 60000 here is port 5536 of "that machine".
import net from 'node:net';
import ssh2 from 'ssh2';
import { ed25519Pair } from './ssh2-keys.js';

/** @param {number} port - Here, or over there: the same arithmetic both ways */
export const across = port => 65536 - port;

/** @param {string} link - As the engine prints it, not knowing it is said to be elsewhere */
export function linkAcross(link) {
  return link.replace(/:(\d+)/, (_, port) => `:${across(Number(port))}`);
}

/** @returns {Promise<{port: number, clients: Set<any>, destinations: string[], close: () => void}>} */
export async function startForwardingSshd() {
  const clients = new Set();
  const destinations = [];
  const sshd = new ssh2.Server({ hostKeys: [ed25519Pair().private] }, client => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', ctx => ctx.accept());
    client.on('ready', () => client.on('tcpip', (accept, reject, info) => {
      destinations.push(info.destIP);
      const socket = net.connect(across(info.destPort), '127.0.0.1');
      socket.once('error', () => reject());
      socket.once('connect', () => {
        const channel = accept();
        socket.pipe(channel).pipe(socket);
        channel.on('close', () => socket.destroy());
        channel.on('error', () => socket.destroy());
        socket.on('error', () => channel.close());
      });
    }));
  });
  await new Promise(resolve => sshd.listen(0, '127.0.0.1', resolve));
  return {
    port: sshd.address().port,
    clients,
    destinations,
    close: () => { for (const client of clients) client.end(); sshd.close(); },
  };
}

/** Wait for a condition, or say what never came. */
export async function until(condition, label, ms = 8000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
