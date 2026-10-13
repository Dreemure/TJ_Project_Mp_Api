// 一次性探针：验证 Node 25 上多个**独立进程**能否用 SO_REUSEPORT 共享同一端口。
// 结论将决定 cluster 的实现方式，所以先单独验证再写进主代码。
import net from 'node:net';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MODE = process.env.PROBE_MODE;
const PORT = 23111;

if (MODE) {
  // 子进程：按模式启动 server
  const opts = { port: PORT, host: '127.0.0.1' };
  if (MODE === 'exclusive-false') opts.exclusive = false;
  if (MODE === 'reusePort') opts.reusePort = true;
  if (MODE === 'both') { opts.exclusive = false; opts.reusePort = true; }

  const srv = net.createServer((sock) => sock.end(`ok ${process.pid}\n`));
  srv.on('error', (e) => {
    console.log(`CHILD ${process.pid} ERROR ${e.code}`);
    process.exit(2);
  });
  srv.listen(opts, () => {
    console.log(`CHILD ${process.pid} LISTENING mode=${MODE}`);
    // 保持存活，等主进程来打
    setTimeout(() => process.exit(0), 4000);
  });
} else {
  const self = fileURLToPath(import.meta.url);
  const modes = process.argv.slice(2);
  const results = {};
  for (const mode of modes) {
    const kids = [];
    for (let i = 0; i < 4; i++) {
      kids.push(fork(self, [], { env: { ...process.env, PROBE_MODE: mode }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }));
    }
    const lines = await Promise.all(
      kids.map(
        (k) =>
          new Promise((resolve) => {
            let buf = '';
            k.stdout.on('data', (d) => (buf += d));
            k.stderr.on('data', (d) => (buf += d));
            k.on('exit', () => resolve(buf.trim()));
          })
      )
    );
    const listening = lines.filter((l) => l.includes('LISTENING')).length;
    results[mode] = { listening, total: 4, lines };
  }
  console.log(JSON.stringify(results, null, 2));
}
